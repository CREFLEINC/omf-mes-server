import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import {
  ConflictException,
  ContractException,
  ERROR_CODE,
  ErrorItem,
  field,
} from '../../common/errors';
import type { WriteTransaction } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { ApprovalService } from '../../core/approval';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LotHoldService } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { InventoryWriteActor } from '../inventory-write-actor';
import { lockHeldLots, trimPartialHolds } from './adjustment-hold-trim';
import { postAdjustment } from './adjustment-posting';
import { assertCountBookCurrent, hasApprovalRequest, realignStaleDraft, refreshStaleCountBooks } from './count-book-guard';
import { InventoryAdjustmentQueryService } from './inventory-adjustment-query.service';
import {
  APPROVAL_TYPE,
  InventoryAdjustmentCreate,
  LineDimension,
  REGISTERED,
  TARGET_TYPE,
  assertCountLinesFree,
  assertCreatable,
  lockLinkedCount,
} from './inventory-adjustment-rules';
import { InventoryAdjustmentDetail, InventoryAdjustmentView, inventoryAdjustmentView } from './inventory-adjustment-view';
import { siteToday } from '../../planning/routing/routing.service';

/**
 * 재고 조정 쓰기 — 등록과 `:post` 전기. 치환·상신은 `InventoryAdjustmentUpdateService` 다.
 * 관리자 등록은 `REGISTERED` 로 끝난다. 단말 호퍼 실측은 같은 트랜잭션에서 등록·전기·감사를 끝낸다.
 */

/** 계약 `PostRequest` — required 2. 서버가 도출하지 않는다(C-8 · C-1). */
export interface PostAdjustmentRequest {
  businessDate: string;
  occurredAt: string;
}

export interface InventoryAdjustmentCreated {
  detail: InventoryAdjustmentDetail;
  versionNo: number;
}

/** 채번이 부딪히는 것은 사용자가 고칠 수 없는 값이라 다시 뽑는다(출고·이동과 같은 판정). */
const NUMBER_RETRY = 3;
const STATUS_COLUMN = 'inventory.inventory_adjustment.status_code';
const POST_ACTION = 'document-post';
const POSTED = 'POSTED';
/** 잔액 선잠금이 커밋까지 간다 — 기본 5초를 넘기면 `P2028` 이 500 으로 샌다(I-3 R-4). */
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };

@Injectable()
export class InventoryAdjustmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queries: InventoryAdjustmentQueryService,
    private readonly numbering: NumberingService,
    private readonly posting: InventoryPostingService,
    private readonly approvals: ApprovalService,
    private readonly documentState: DocumentStateService,
    private readonly holds: LotHoldService,
  ) {}

  async create(
    input: InventoryAdjustmentCreate,
    actor: InventoryWriteActor,
    transact: WriteTransaction<InventoryAdjustmentCreated>,
  ): Promise<InventoryAdjustmentCreated> {
    const dimensions = await assertCreatable(this.prisma, input);
    await refreshStaleCountBooks(this.prisma, input);
    const terminalAudit = actor.terminalAudit;
    const terminalPost = terminalAudit === undefined ? undefined : terminalHopperPost(input);

    for (let attempt = 0; ; attempt += 1) {
      try {
        // ⛔ 번호는 `$transaction` 을 «열기 전»에 뽑는다 — 열린 트랜잭션 안에서 부르면 한
        //    요청이 커넥션을 둘 쥐어 풀 고갈 시 `P2024` 로 죽는다(I-2.md R-2).
        // ⚠ 채번 기간은 «현장 오늘»이다. 단말 업무일은 전기 원장에만 사용한다.
        //    조정 헤더에는 business_date 칸이 없다(결정 — 통보 135).
        const periodDate = siteToday();
        const adjustmentNo = await this.numbering.next('INVENTORY_ADJUSTMENT', null, periodDate);
        return await transact(async (tx) => {
          const createdId = await this.write(tx, input, dimensions, adjustmentNo, actor);
          if (terminalPost !== undefined && terminalAudit !== undefined) {
            await this.postWithin(tx, Number(createdId), 1, terminalPost, actor);
            await recordTerminalWorkerAudit(tx, {
              actor: terminalAudit, targetTypeCode: 'INVENTORY_ADJUSTMENT',
              targetId: createdId, eventTypeCode: 'HOPPER_MEASUREMENT_POST',
            });
          }
          return this.queries.get(Number(createdId), tx);
        }, TRANSACTION_OPTIONS);
      } catch (error) {
        if (!isDuplicateNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) {
          throw new ConflictException('user', '조정번호를 매기지 못했습니다. 다시 시도해 주세요.');
        }
      }
    }
  }

  /**
   * ⭐ 순서가 불변식이다 — 헤더 `FOR UPDATE` → 버전 → 상태 전이 → 승인 게이트 → 라인 →
   * 조직 축·잔액 잠금·손검사 → 원장 → 되짚기 → 상태 저장(§3-1·§3-9).
   *
   * ⛔ 채번을 안 부른다 — 번호는 등록에서 이미 났고 원장 번호로 그것을 그대로 쓴다.
   * ⛔ 응답에 ETag 를 안 내린다 — 계약이 `:post` 200 에 헤더를 선언하지 않았다. `version_no`
   *    는 올린다(상태를 옮기므로) — 다음 If-Match 는 상세 GET 이 준다(§3-8).
   */
  async post(
    inventoryAdjustmentId: number,
    version: number,
    input: PostAdjustmentRequest,
    appUserId: number,
  ): Promise<InventoryAdjustmentView> {
    // ⚠ 형식 검증이 트랜잭션 «밖»이라 「없는 전표 + 잘못된 businessDate」는 404 가 아니라
    //    400 이다(입고·출고와 같은 형상 — §3-9).
    assertPostRequest(input);
    await realignStaleDraft(this.prisma, this.documentState, inventoryAdjustmentId, version);
    return this.prisma.$transaction((tx) =>
      this.postWithin(tx, inventoryAdjustmentId, version, input, { appUserId }),
    TRANSACTION_OPTIONS);
  }

  private async postWithin(
    tx: Prisma.TransactionClient,
    inventoryAdjustmentId: number,
    version: number,
    input: PostAdjustmentRequest,
    actor: InventoryWriteActor,
  ): Promise<InventoryAdjustmentView> {
    const occurredAt = new Date(input.occurredAt);
      // ⛔ 헤더를 먼저 «잠근다» — findUnique 로 읽으면 같은 순간의 두 `:post` 가 둘 다
      //    `REGISTERED` 를 보고 잔액을 두 번 움직인다(상태 잠금이 셋째 겹이다).
      const [header] = await tx.$queryRaw<HeaderRow[]>`
        SELECT inventory_adjustment_id, inventory_adjustment_no, status_code, version_no
          FROM inventory.inventory_adjustment
         WHERE inventory_adjustment_id = ${inventoryAdjustmentId}
           FOR UPDATE`;
      if (header === undefined) throw new NotFoundException('없는 재고 조정입니다.');
      // 존재는 위에서 확인했다 — 값이 다르면 그 사이 누가 먼저 저장한 것이다(재로드로 풀린다).
      if (header.version_no !== version) assertUpdated(0);
      // ⛔ `conflictStatus` 는 400 이다 — 409 는 If-Match 저장 충돌 전용이다. 재전기가 여기 걸린다.
      this.documentState.assertTransition(STATUS_COLUMN, POST_ACTION, header.status_code, HttpStatus.BAD_REQUEST);
      // ⭐ 요청이 0건이면 통과한다 — 상신 안 한 조정은 승인 없이 전기된다(화면 §5-5 호퍼 실측).
      await this.approvals.assertApproved(tx, TARGET_TYPE, header.inventory_adjustment_id, APPROVAL_TYPE);

      const lines = await tx.inventory_adjustment_line.findMany({
        where: { inventory_adjustment_id: header.inventory_adjustment_id },
        orderBy: { line_no: 'asc' },
        select: {
          inventory_adjustment_line_id: true,
          location_id: true,
          item_id: true,
          lot_id: true,
          adjustment_qty: true,
          uom_id: true,
          quality_status_code: true,
          inventory_status_code: true,
          inventory_count_line_id: true,
        },
      });
      // 라인 0건은 잠금·손검사 0건으로 지나 빈 원장을 세운다 — 등록·치환이 막지만 여기서도 막는다.
      if (lines.length === 0) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [
          field('lines', ERROR_CODE.LINE_REQUIRED, '조정 라인이 1건 이상이어야 합니다.'),
        ]);
      }
      // 결재받은 전표는 결재받은 수량 그대로 반영한다(omf-all-around#412) — 승인자가 본 수량을 바꾸지 않는다.
      if (!(await hasApprovalRequest(tx, header.inventory_adjustment_id))) await assertCountBookCurrent(tx, lines.map((line) => ({
        inventoryCountLineId: line.inventory_count_line_id ?? null,
        locationId: line.location_id,
        itemId: line.item_id,
        lotId: line.lot_id,
        uomId: line.uom_id,
        adjustmentQty: line.adjustment_qty,
      })));
      // ⭐ LOT → 잔액 순서로 잠근다(재고 복원 반영과 같은 순서) — 보류를 줄일 LOT 을 반영 전에 잡는다(omf-all-around#451).
      const heldLots = await lockHeldLots(
        tx,
        this.holds,
        lines.flatMap((line) => (line.lot_id !== null && line.adjustment_qty.isNegative() ? [line.lot_id] : [])),
      );
      await postAdjustment(
        tx,
        this.posting,
        {
          inventoryAdjustmentId: header.inventory_adjustment_id,
          inventoryAdjustmentNo: header.inventory_adjustment_no,
          lines: lines.map((line) => ({
            inventoryAdjustmentLineId: line.inventory_adjustment_line_id,
            locationId: line.location_id,
            itemId: line.item_id,
            lotId: line.lot_id,
            adjustmentQty: line.adjustment_qty,
            uomId: line.uom_id,
            qualityStatusCode: line.quality_status_code,
            inventoryStatusCode: line.inventory_status_code,
          })),
          businessDate: input.businessDate,
          occurredAt,
        },
        actor,
      );
      // 줄인 LOT 의 수량 지정 보류가 남은 재고를 넘지 않게 줄인다(omf-all-around#451).
      await trimPartialHolds(tx, this.holds, heldLots, actor);

      const moved = await tx.inventory_adjustment.updateMany({
        where: { inventory_adjustment_id: header.inventory_adjustment_id, version_no: version },
        // ⛔ `adjusted_at` 은 본문 `occurredAt` 이다 — 서버 `now()` 를 지어 넣지 않는다(C-1).
        data: { status_code: POSTED, adjusted_at: occurredAt, version_no: { increment: 1 }, updated_by: actor.appUserId ?? null },
      });
      assertUpdated(moved.count);
      // ⭐ 200 은 상세가 아니라 **헤더 하나**다(계약 응답 스키마 `InventoryAdjustment`).
      const row = await tx.inventory_adjustment.findUniqueOrThrow({
        where: { inventory_adjustment_id: header.inventory_adjustment_id },
      });
      return inventoryAdjustmentView(row);
  }

  /** 헤더 → 라인 N. 한 트랜잭션이다. */
  private async write(
    tx: Prisma.TransactionClient,
    input: InventoryAdjustmentCreate,
    dimensions: LineDimension[],
    adjustmentNo: string,
    actor: InventoryWriteActor,
  ): Promise<bigint> {
    await lockLinkedCount(tx, input.inventoryCountId, input.lines);
    await assertCountLinesFree(tx, input.lines, 'lines');
    const header = await tx.inventory_adjustment.create({
      data: {
        inventory_adjustment_no: adjustmentNo,
        inventory_count_id: input.inventoryCountId ?? null,
        reason_code: input.reasonCode,
        status_code: REGISTERED,
        created_by: actor.appUserId ?? null,
        updated_by: actor.appUserId ?? null,
        inventory_adjustment_line: {
          create: input.lines.map((line, index) => ({
            // 계약 「서버가 부여하며 화면이 정하지 않는다」 — 요청 순서대로 1..N 이다.
            line_no: index + 1,
            location_id: line.locationId,
            item_id: line.itemId,
            lot_id: line.lotId ?? null,
            // 잔액 행에서 읽은 값이다 — 지어내지 않는다(결정 — 통보 130).
            quality_status_code: dimensions[index].qualityStatusCode,
            inventory_status_code: dimensions[index].inventoryStatusCode,
            adjustment_qty: line.adjustmentQty,
            uom_id: line.uomId,
            // 계약이 널을 허용하고 물리가 막는다. 계약 원문 「헤더와 «같은 축»이다」를
            // 이행한다 — 안 보낸 라인은 헤더 사유를 물려받는다(§5-3).
            reason_code: line.reasonCode ?? input.reasonCode,
            inventory_count_line_id: line.inventoryCountLineId ?? null,
            created_by: actor.appUserId ?? null,
          })),
        },
      },
      select: { inventory_adjustment_id: true },
    });
    // ⛔ `sendToErp` 를 «안 담는다» — 칸이 없다. `erpMessageQueued` 는 늘 거짓이다(§1-4).
    return header.inventory_adjustment_id;
  }
}

interface HeaderRow {
  inventory_adjustment_id: bigint;
  inventory_adjustment_no: string;
  status_code: string;
  version_no: number;
}

/** 단말 등록은 모바일 호퍼 실측 한 건만 즉시 전기한다. 관리자 등록은 기존 등록 상태를 보존한다. */
function terminalHopperPost(input: InventoryAdjustmentCreate): PostAdjustmentRequest {
  if (input.reasonCode !== 'HOPPER_MEASUREMENT' || input.inventoryCountId != null
    || input.lines.length !== 1
    || input.lines.some((line) => line.reasonCode != null && line.reasonCode !== 'HOPPER_MEASUREMENT')) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('reasonCode', ERROR_CODE.INVALID, '단말은 호퍼 실측 한 건만 등록할 수 있습니다.'),
    ]);
  }
  const post = { businessDate: input.businessDate ?? '', occurredAt: input.occurredAt ?? '' };
  assertPostRequest(post);
  return post;
}

/** 형식 검증은 트랜잭션 «밖»이다 — 입고 `goods-receipt.service.ts:156-161` 선례. */
function assertPostRequest(input: PostAdjustmentRequest): void {
  const errors: ErrorItem[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.businessDate) || Number.isNaN(Date.parse(input.businessDate))) {
    errors.push(field('businessDate', ERROR_CODE.INVALID, 'YYYY-MM-DD 형식입니다.'));
  }
  if (Number.isNaN(Date.parse(input.occurredAt))) {
    errors.push(field('occurredAt', ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/** `uq` 위반이 «번호» 때문인가 — 다른 유일 위반과 갈라야 재시도 판정이 선다. */
function isDuplicateNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) && target.some((column) => String(column) === 'inventory_adjustment_no');
}
