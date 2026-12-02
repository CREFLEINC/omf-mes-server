import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { ApprovalService } from '../../core/approval';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LotRegistryService, nextMesLotNos } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { siteToday } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CheckedRegistration,
  POSTED,
  REGISTERED,
  STOCK_DIRECT_REGISTRATION,
  StockDirectRegistrationCreate,
  checkRegistration,
  registrationColumns,
} from './stock-direct-registration-rules';
import { StockDirectRegistrationQueryService, StockDirectRegistrationView } from './stock-direct-registration-query.service';

/** 채번이 부딪히면 다시 뽑는다(재생재 등록 · 재고조정과 같은 판정). */
const NUMBER_RETRY = 3;
const OWNED = 'OWNED';
const AVAILABLE = 'AVAILABLE';
const NORMAL = 'NORMAL';

/** 계약 `PostRequest` — 재고가 움직이는 순간이라 영업일과 발생 시각을 받는다(C-8). */
export interface PostRegistrationRequest {
  businessDate: string;
  occurredAt: string;
}

type Tx = Prisma.TransactionClient;
interface LockedRow {
  status_code: string;
  version_no: number;
}

/**
 * 재고 직접 등록(omf-all-around#376). [등록 · 결재 상신] 한 번에 등록 기록과 결재 요청을 같이 만들고, 승인되면
 * [반영]이 LOT(정상 · 원천 STOCK_DIRECT_REGISTRATION)을 만든다. 자재 · 생산은 원장으로 재고를 늘리고, 반제품은
 * 창고 재고 없이 LOT 만 만든다(남은 수량은 `wipQuantitySqlText` 가 등록 수량부터 센다).
 * 결재 승인은 반영을 하지 않는다 — 재고조정과 같은 구조다(`ApprovalService.decide`).
 */
@Injectable()
export class StockDirectRegistrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly approvals: ApprovalService,
    private readonly lots: LotRegistryService,
    private readonly posting: InventoryPostingService,
    private readonly queries: StockDirectRegistrationQueryService,
  ) {}

  /** 등록 + 결재 상신. 결재선이 없으면 등록도 남기지 않는다(한 트랜잭션). */
  async create(input: StockDirectRegistrationCreate, appUserId: number): Promise<StockDirectRegistrationView> {
    const checked = await checkRegistration(this.prisma, input, siteToday());
    const today = new Date().toISOString().slice(0, 10);
    for (let attempt = 0; ; attempt += 1) {
      // ⛔ 채번은 트랜잭션을 열기 «전»에 — 채번이 자기 트랜잭션을 연다(커넥션 둘 쥐기 방지).
      const registrationNo = await this.numbering.next(STOCK_DIRECT_REGISTRATION, null, today);
      const approvalRequestNo = await this.numbering.next('APPROVAL_REQUEST', null, today);
      try {
        const id = await this.prisma.$transaction(async (tx) => {
          const row = await tx.stock_direct_registration.create({
            data: {
              registration_no: registrationNo,
              ...registrationColumns(checked),
              status_code: REGISTERED,
              created_by: BigInt(appUserId),
              updated_by: BigInt(appUserId),
            },
            select: { stock_direct_registration_id: true },
          });
          await this.requestApproval(tx, row.stock_direct_registration_id, checked, approvalRequestNo, appUserId);
          return row.stock_direct_registration_id;
        });
        return await this.queries.get(id);
      } catch (error) {
        if (!isDuplicateNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) throw new ConflictException('user', '등록 번호를 매기지 못했습니다. 다시 시도해 주세요.');
      }
    }
  }

  /** 반려된 등록을 고쳐 다시 상신한다. 결재 중 · 승인 · 반영된 등록은 고칠 수 없다. */
  async resubmit(
    id: number,
    version: number,
    input: StockDirectRegistrationCreate,
    appUserId: number,
  ): Promise<StockDirectRegistrationView> {
    await this.findOrThrow(id);
    const checked = await checkRegistration(this.prisma, input, siteToday());
    const approvalRequestNo = await this.numbering.next('APPROVAL_REQUEST', null, new Date().toISOString().slice(0, 10));
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockRow(tx, id, version);
      assertRegistered(locked.status_code, '고칠');
      const last = await lastApproval(tx, BigInt(id));
      if (last !== 'REJECTED') {
        throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, '반려된 등록만 고쳐 다시 상신할 수 있습니다.'));
      }
      await tx.stock_direct_registration.update({
        where: { stock_direct_registration_id: id },
        data: {
          ...registrationColumns(checked),
          updated_by: BigInt(appUserId), updated_at: new Date(), version_no: { increment: 1 },
        },
      });
      await this.requestApproval(tx, BigInt(id), checked, approvalRequestNo, appUserId);
    });
    return this.queries.get(BigInt(id));
  }

  /**
   * 반영 — 승인된 등록만. 결재 중 기준정보(Routing · 위치)가 바뀌었을 수 있어 저장된 값으로 검사를 다시 돈다.
   * 투입할 공정이 없어졌거나 위치를 못 쓰게 됐으면 반영하지 않고 이유를 돌려준다.
   */
  async post(
    id: number,
    version: number,
    body: PostRegistrationRequest,
    appUserId: number,
  ): Promise<StockDirectRegistrationView> {
    const row = await this.findOrThrow(id);
    assertRegistered(row.status_code, '반영할');
    const checked = await checkRegistration(this.prisma, storedInput(row), siteToday());
    for (let attempt = 0; ; attempt += 1) {
      const [lotNo] = await nextMesLotNos(this.prisma, Number(checked.plantId), body.businessDate, 1);
      try {
        await this.prisma.$transaction(async (tx) => {
          const locked = await lockRow(tx, id, version);
          assertRegistered(locked.status_code, '반영할');
          const last = await lastApproval(tx, BigInt(id));
          if (last === 'PENDING') throw badRequest(ERROR_CODE.APPROVAL_IN_PROGRESS, '결재가 끝나지 않았습니다.');
          if (last !== 'APPROVED') throw badRequest(ERROR_CODE.APPROVAL_REQUIRED, '승인이 필요합니다. 고쳐서 다시 상신하세요.');
          await this.postWithin(tx, BigInt(id), row.registration_no, checked, lotNo, body, appUserId);
        });
        return await this.queries.get(BigInt(id));
      } catch (error) {
        if (!isDuplicateNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) throw new ConflictException('user', 'LOT 번호를 매기지 못했습니다. 다시 시도해 주세요.');
      }
    }
  }

  private async postWithin(
    tx: Tx,
    id: bigint,
    registrationNo: string,
    checked: CheckedRegistration,
    lotNo: string,
    body: PostRegistrationRequest,
    appUserId: number,
  ): Promise<void> {
    const occurredAt = new Date(body.occurredAt);
    const lot = await this.lots.createWithin(tx, {
      lotNo,
      itemId: Number(checked.itemId),
      lotTypeCode: checked.lotTypeCode,
      plantId: Number(checked.plantId),
      initialQty: checked.qty.toNumber(),
      uomId: Number(checked.uomId),
      manufacturedAt: checked.manufacturedOn?.toISOString() ?? null,
      sourceTypeCode: STOCK_DIRECT_REGISTRATION,
      sourceId: Number(id),
    }, appUserId);
    // 포장 칸은 자재 LOT 라벨의 포장 줄, 완료 시각은 생산 LOT 라벨 발행 규칙(「마감된 LOT」)이 본다.
    // 생산 · 반제품은 「실적 반영(ACTIVE)」으로 태어난다 — 생산 LOT 분리의 자식은 완료 시각 없이 이 값만 물려받아
    // 라벨 발행 규칙을 통과한다(입하 받기도 ACTIVE 로 바로 만든다).
    const produced = checked.lotTypeCode !== 'MATERIAL';
    await tx.lot.update({
      where: { lot_id: lot.lot_id },
      data: {
        package_uom_id: checked.packageUomId,
        package_count: checked.packageCount,
        qty_per_package: checked.qtyPerPackage,
        completed_at: produced ? occurredAt : null,
        ...(produced ? { lifecycle_status_code: 'ACTIVE' } : {}),
      },
    });
    // 반제품은 창고 재고를 거치지 않는다 — 생산 실적으로 생길 때와 같다.
    if (checked.lotTypeCode !== 'WIP') {
      await this.posting.post(tx, {
        businessDate: body.businessDate,
        occurredAt,
        transactionTypeCode: STOCK_DIRECT_REGISTRATION,
        transactionNo: registrationNo,
        statusCode: POSTED,
        plantId: Number(checked.plantId),
        sourceDocumentTypeCode: STOCK_DIRECT_REGISTRATION,
        sourceDocumentId: Number(id),
        idempotencyKey: `${STOCK_DIRECT_REGISTRATION}:${registrationNo}`,
        createdBy: appUserId,
        lines: [{
          itemId: Number(checked.itemId), lotId: Number(lot.lot_id), qty: checked.qty.toNumber(), uomId: Number(checked.uomId),
          to: {
            warehouseId: Number(checked.warehouseId), locationId: Number(checked.locationId),
            qualityStatusCode: NORMAL, inventoryStatusCode: AVAILABLE,
          },
          ownershipTypeCode: OWNED,
        }],
      });
    }
    await tx.stock_direct_registration.update({
      where: { stock_direct_registration_id: id },
      data: {
        status_code: POSTED, lot_id: lot.lot_id, posted_at: occurredAt, posted_by: BigInt(appUserId),
        updated_by: BigInt(appUserId), updated_at: new Date(), version_no: { increment: 1 },
      },
    });
  }

  private async requestApproval(
    tx: Tx,
    id: bigint,
    checked: CheckedRegistration,
    approvalRequestNo: string,
    appUserId: number,
  ): Promise<void> {
    const reason = await tx.code_value.findFirst({
      where: { code: checked.reasonCode, code_group: { group_code: 'STOCK_DIRECT_REGISTRATION_REASON' } },
      select: { code_name: true },
    });
    const created = await this.approvals.request(tx, {
      approvalRequestNo,
      approvalTypeCode: STOCK_DIRECT_REGISTRATION,
      targetTypeCode: STOCK_DIRECT_REGISTRATION,
      targetId: id,
      businessUnitId: null,
      requestedBy: BigInt(appUserId),
      reason: [reason?.code_name ?? checked.reasonCode, checked.remarks].filter(Boolean).join(' · '),
    });
    await tx.stock_direct_registration.update({
      where: { stock_direct_registration_id: id },
      data: { approval_request_id: created.approvalRequestId },
    });
  }

  private async findOrThrow(id: number) {
    const row = await this.prisma.stock_direct_registration.findUnique({ where: { stock_direct_registration_id: id } });
    if (row === null) throw new NotFoundException('없는 재고 직접 등록입니다.');
    return row;
  }
}

/** 저장된 행을 등록 본문 모양으로 — 반영 때 같은 검사를 다시 돌기 위해서다. */
function storedInput(row: Prisma.stock_direct_registrationGetPayload<object>): StockDirectRegistrationCreate {
  const num = (v: bigint | null) => (v === null ? null : Number(v));
  return {
    lotTypeCode: row.lot_type_code as StockDirectRegistrationCreate['lotTypeCode'],
    itemId: Number(row.item_id),
    quantity: Number(row.qty),
    warehouseId: num(row.warehouse_id),
    locationId: num(row.location_id),
    plantId: row.lot_type_code === 'WIP' ? Number(row.plant_id) : null,
    targetRoutingOperationId: num(row.target_routing_operation_id),
    manufacturedOn: row.manufactured_on?.toISOString().slice(0, 10) ?? null,
    packageUomId: num(row.package_uom_id),
    packageCount: row.package_count,
    qtyPerPackage: row.qty_per_package === null ? null : Number(row.qty_per_package),
    reasonCode: row.reason_code,
    remarks: row.remarks,
  };
}

async function lockRow(tx: Tx, id: number, version: number): Promise<LockedRow> {
  const [locked] = await tx.$queryRaw<LockedRow[]>`
    SELECT status_code, version_no FROM inventory.stock_direct_registration
     WHERE stock_direct_registration_id = ${BigInt(id)} FOR UPDATE`;
  if (locked === undefined) throw new NotFoundException('없는 재고 직접 등록입니다.');
  if (locked.version_no !== version) assertUpdated(0);
  return locked;
}

/** 가장 최근 결재 요청의 상태 — 반려 뒤 다시 상신하면 새 요청이 생긴다. */
async function lastApproval(tx: Tx, id: bigint): Promise<string | null> {
  const last = await tx.approval_request.findFirst({
    where: { target_type_code: STOCK_DIRECT_REGISTRATION, target_id: id, approval_type_code: STOCK_DIRECT_REGISTRATION },
    orderBy: { approval_request_id: 'desc' },
    select: { status_code: true },
  });
  return last?.status_code ?? null;
}

function assertRegistered(statusCode: string, what: string): void {
  if (statusCode !== REGISTERED) {
    throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, `반영 전 등록만 ${what} 수 있습니다.`));
  }
}

function isDuplicateNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) &&
    target.some((column) => ['registration_no', 'lot_no', 'transaction_no', 'approval_request_no'].includes(String(column)));
}

function badRequest(code: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code, message }]);
}
