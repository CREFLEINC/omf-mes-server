import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { ApprovalService } from '../../core/approval';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LotRegistryService, nextMesLotNos } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { plantToday, siteToday } from '../../planning/routing/routing.service';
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
import { STOCK_DIRECT_REGISTRATION_BATCH } from './stock-direct-registration-batch-rules';
import { StockDirectRegistrationQueryService, StockDirectRegistrationView } from './stock-direct-registration-query.service';

/** 채번이 부딪히면 다시 뽑는다(재생재 등록 · 재고조정과 같은 판정). */
const NUMBER_RETRY = 3;
const OWNED = 'OWNED';
const AVAILABLE = 'AVAILABLE';
const NORMAL = 'NORMAL';
const INSPECTION_REQUEST = 'INSPECTION_REQUEST';

/** 반영 시점 — 영업일은 공장 오늘(C-8 의 단말 값이 없는 서버 처리), 발생 시각은 마지막 승인 시각이다. */
interface PostMoment {
  businessDate: string;
  occurredAt: Date;
}

type Tx = Prisma.TransactionClient;
export interface LockedRow {
  status_code: string;
  version_no: number;
  stock_direct_registration_batch_id: bigint | null;
}

/**
 * 재고 직접 등록(omf-all-around#376). [등록 · 결재 상신] 한 번에 등록 기록과 결재 요청을 같이 만들고, **마지막 승인
 * 트랜잭션 안에서 바로 반영**한다(사용자 결정 2026-12-02 — 따로 누르는 [반영] 없음). 반영은 LOT(정상 · 원천
 * STOCK_DIRECT_REGISTRATION)을 만들고, 자재 · 생산은 원장으로 재고를 늘리며, 반제품은 창고 재고 없이 LOT 만 만든다
 * (남은 수량은 `wipQuantitySqlText` 가 등록 수량부터 센다). 반영할 수 없으면 승인도 되돌아간다.
 */
@Injectable()
export class StockDirectRegistrationService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly approvals: ApprovalService,
    private readonly lots: LotRegistryService,
    private readonly posting: InventoryPostingService,
    private readonly queries: StockDirectRegistrationQueryService,
  ) {}

  onModuleInit(): void {
    this.approvals.onFinalApproval(STOCK_DIRECT_REGISTRATION, STOCK_DIRECT_REGISTRATION, (tx, id, actor, decidedAt) =>
      this.postApproved(tx, id, Number(actor), decidedAt),
    );
    this.approvals.onFinalApproval(STOCK_DIRECT_REGISTRATION, STOCK_DIRECT_REGISTRATION_BATCH, (tx, id, actor, decidedAt) =>
      this.postApprovedBatch(tx, id, Number(actor), decidedAt),
    );
  }

  /** 등록 + 결재 상신. 결재선이 없으면 등록도 남기지 않는다(한 트랜잭션). */
  async create(input: StockDirectRegistrationCreate, appUserId: number): Promise<StockDirectRegistrationView> {
    const checked = await checkRegistration(this.prisma, input, siteToday());
    const today = siteToday();
    for (let attempt = 0; ; attempt += 1) {
      // ⛔ 채번은 트랜잭션을 열기 «전»에 — 채번이 자기 트랜잭션을 연다(커넥션 둘 쥐기 방지).
      const registrationNo = await this.numbering.next(STOCK_DIRECT_REGISTRATION, null, today);
      const approvalRequestNo = await this.numbering.next('APPROVAL_REQUEST', null, today);
      const inspectionRequestNo = await this.numbering.next(INSPECTION_REQUEST, checked.plantId, today);
      try {
        const id = await this.prisma.$transaction(async (tx) => {
          const row = await tx.stock_direct_registration.create({
            data: {
              registration_no: registrationNo,
              ...registrationColumns(checked),
              inspection_request_no: inspectionRequestNo,
              status_code: REGISTERED,
              created_by: BigInt(appUserId),
              updated_by: BigInt(appUserId),
            },
            select: { stock_direct_registration_id: true },
          });
          await this.requestApproval(tx, row.stock_direct_registration_id, checked, approvalRequestNo, appUserId);
          return row.stock_direct_registration_id;
        });
        return await this.queries.get(id, appUserId);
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
    const checked = await checkRegistration(this.prisma, input, siteToday());
    // 없는 등록은 아래 `lockRow` 가 404 로 낸다.
    const today = siteToday();
    const approvalRequestNo = await this.numbering.next('APPROVAL_REQUEST', null, today);
    // 고치면서 공장이 바뀔 수 있어 검사 생략 기록 번호도 새로 받는다(앞 번호는 결번).
    const inspectionRequestNo = await this.numbering.next(INSPECTION_REQUEST, checked.plantId, today);
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockRow(tx, id, version);
      assertRegistered(locked.status_code, '고칠');
      // 묶음은 결재 · 반영이 묶음 단위다 — 한 줄만 고쳐 따로 상신하면 묶음 결재와 갈린다(omf-all-around#495).
      if (locked.stock_direct_registration_batch_id !== null) {
        throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, '엑셀 묶음으로 올린 등록은 고칠 수 없습니다 — 새 파일로 다시 올립니다.'));
      }
      const last = await lastApproval(tx, BigInt(id));
      if (last !== 'REJECTED') {
        throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, '반려된 등록만 고쳐 다시 상신할 수 있습니다.'));
      }
      await tx.stock_direct_registration.update({
        where: { stock_direct_registration_id: id },
        data: {
          ...registrationColumns(checked),
          inspection_request_no: inspectionRequestNo,
          updated_by: BigInt(appUserId), updated_at: new Date(), version_no: { increment: 1 },
        },
      });
      await this.requestApproval(tx, BigInt(id), checked, approvalRequestNo, appUserId);
    });
    return this.queries.get(BigInt(id), appUserId);
  }

  /**
   * 마지막 승인과 같은 트랜잭션의 반영. 결재 중 기준정보(Routing · 위치)가 바뀌었을 수 있어 저장된 값으로 검사를 다시
   * 돈다 — 투입할 공정이 없어졌거나 위치를 못 쓰게 됐으면 던져 승인째 되돌리고, 결재자에게 이유가 간다.
   */
  private async postApproved(tx: Tx, id: bigint, appUserId: number, decidedAt: Date): Promise<void> {
    const [locked] = await tx.$queryRaw<Pick<LockedRow, 'status_code' | 'version_no'>[]>`
      SELECT status_code, version_no FROM inventory.stock_direct_registration
       WHERE stock_direct_registration_id = ${id} FOR UPDATE`;
    if (locked === undefined) throw new NotFoundException('없는 재고 직접 등록입니다.');
    assertRegistered(locked.status_code, '반영할');
    const row = await tx.stock_direct_registration.findUniqueOrThrow({ where: { stock_direct_registration_id: id } });
    // 반영의 업무일 · LOT 번호 날짜는 그 공장의 오늘이다.
    const businessDate = await plantToday(tx, row.plant_id, decidedAt);
    const checked = await checkRegistration(tx, storedInput(row), businessDate);
    // LOT 번호는 같은 트랜잭션에서 센다 — 작업지시 확정과 동시에 돌아 부딪히면(P2002) 승인째 되돌리고 다시 누르라고 알린다.
    const [lotNo] = await nextMesLotNos(tx, Number(checked.plantId), businessDate, 1);
    // ⚠ 번호 없이 등록된 옛 행(#383 이전 등록)만 여기서 채번한다 — 트랜잭션 안 채번(커넥션 둘)은 이 한 번뿐이다.
    const inspectionRequestNo = row.inspection_request_no ??
      await this.numbering.next(INSPECTION_REQUEST, checked.plantId, businessDate);
    await this.postWithin(
      tx, id, row.registration_no, checked, { lotNo, inspectionRequestNo }, { businessDate, occurredAt: decidedAt }, appUserId,
    );
  }

  /**
   * 엑셀 묶음의 마지막 승인 — 모든 줄을 같은 트랜잭션에서 한 건 반영과 똑같이 반영한다(omf-all-around#495).
   * 한 줄이라도 반영할 수 없으면 던져 승인째 되돌린다 — 오류 문구 앞에 등록번호를 붙여 결재자가 어느 줄인지 안다.
   */
  private async postApprovedBatch(tx: Tx, batchId: bigint, appUserId: number, decidedAt: Date): Promise<void> {
    const [locked] = await tx.$queryRaw<{ status_code: string; plant_id: bigint }[]>`
      SELECT status_code, plant_id FROM inventory.stock_direct_registration_batch
       WHERE stock_direct_registration_batch_id = ${batchId} FOR UPDATE`;
    if (locked === undefined) throw new NotFoundException('없는 재고 직접 등록 묶음입니다.');
    assertRegistered(locked.status_code, '반영할');
    const rows = await tx.stock_direct_registration.findMany({
      where: { stock_direct_registration_batch_id: batchId },
      orderBy: { stock_direct_registration_id: 'asc' },
    });
    const businessDate = await plantToday(tx, locked.plant_id, decidedAt);
    const lotNos = await nextMesLotNos(tx, Number(locked.plant_id), businessDate, rows.length);
    for (const [i, row] of rows.entries()) {
      assertRegistered(row.status_code, '반영할');
      await withRegistrationNo(row.registration_no, async () => {
        const checked = await checkRegistration(tx, storedInput(row), businessDate);
        await this.postWithin(
          tx, row.stock_direct_registration_id, row.registration_no, checked,
          { lotNo: lotNos[i], inspectionRequestNo: row.inspection_request_no as string },
          { businessDate, occurredAt: decidedAt }, appUserId,
        );
      });
    }
    await tx.stock_direct_registration_batch.update({
      where: { stock_direct_registration_batch_id: batchId },
      data: {
        status_code: POSTED, posted_at: decidedAt, posted_by: BigInt(appUserId),
        updated_by: BigInt(appUserId), updated_at: new Date(), version_no: { increment: 1 },
      },
    });
  }

  private async postWithin(
    tx: Tx,
    id: bigint,
    registrationNo: string,
    checked: CheckedRegistration,
    numbers: { lotNo: string; inspectionRequestNo: string },
    moment: PostMoment,
    appUserId: number,
  ): Promise<void> {
    const occurredAt = moment.occurredAt;
    const lot = await this.lots.createWithin(tx, {
      lotNo: numbers.lotNo,
      itemId: Number(checked.itemId),
      lotTypeCode: checked.lotTypeCode,
      plantId: Number(checked.plantId),
      initialQty: checked.qty.toNumber(),
      uomId: Number(checked.uomId),
      manufacturedAt: checked.manufacturedOn?.toISOString() ?? null,
      sourceTypeCode: STOCK_DIRECT_REGISTRATION,
      sourceId: Number(id),
    }, appUserId).catch((error: unknown) => {
      if (isDuplicateLotNo(error)) {
        throw new ConflictException('user', 'LOT 번호가 다른 작업과 겹쳐 반영하지 못했습니다. 잠시 후 다시 승인해 주세요.');
      }
      throw error;
    });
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
    await skipInspection(tx, checked, lot.lot_id, numbers.inspectionRequestNo, occurredAt, appUserId);
    // 반제품은 창고 재고를 거치지 않는다 — 생산 실적으로 생길 때와 같다.
    if (checked.lotTypeCode !== 'WIP') {
      await this.posting.post(tx, {
        businessDate: moment.businessDate,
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

}

/**
 * 검사 생략 기록 — 직접 등록은 검사를 마친 물건이라 검사 기준과 상관없이 늘 생략(SKIPPED · DEFAULT)으로 남긴다
 * (사용자 결정 · omf-all-around#383). 자재는 IQC, 생산 · 반제품은 W/O 없이 LOT 을 대상으로 한 PQC 다.
 */
async function skipInspection(
  tx: Tx, checked: CheckedRegistration, lotId: bigint, requestNo: string, at: Date, appUserId: number,
): Promise<void> {
  await tx.inspection_request.create({
    data: {
      inspection_request_no: requestNo,
      inspection_type_code: checked.lotTypeCode === 'MATERIAL' ? 'IQC' : 'PQC',
      inspection_plan_version_id: null,
      target_type_code: 'LOT',
      target_id: lotId,
      item_id: checked.itemId,
      lot_id: lotId,
      target_qty: checked.qty,
      uom_id: checked.uomId,
      status_code: 'SKIPPED',
      skip_basis_code: 'DEFAULT',
      requested_at: at,
      created_by: BigInt(appUserId),
    },
  });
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

export async function lockRow(tx: Tx, id: number, version: number): Promise<LockedRow> {
  const [locked] = await tx.$queryRaw<LockedRow[]>`
    SELECT status_code, version_no, stock_direct_registration_batch_id FROM inventory.stock_direct_registration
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

/** 묶음 반영의 거절 문구 앞에 등록번호를 붙인다 — 결재자는 묶음만 보고 있어 어느 줄인지 모른다. */
async function withRegistrationNo(registrationNo: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof ContractException)) throw error;
    throw new ContractException(
      error.getStatus(),
      error.errors.map((item) => ({ ...item, message: `${registrationNo}: ${item.message}` })),
      error.extra,
    );
  }
}

function assertRegistered(statusCode: string, what: string): void {
  if (statusCode !== REGISTERED) {
    throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, `반영 전 등록만 ${what} 수 있습니다.`));
  }
}

function isDuplicateLotNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) && target.some((column) => String(column) === 'lot_no');
}

function isDuplicateNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) &&
    target.some((column) => ['registration_no', 'lot_no', 'transaction_no', 'approval_request_no'].includes(String(column)));
}
