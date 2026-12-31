import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { assertCodeValues } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { assertNewCountLots } from './inventory-count-lot-guard';
import { InventoryCountQueryService } from './inventory-count-query.service';
import { InventoryCountLineView } from './inventory-count-view';
import { DocumentStateService } from '../../core/document-state';
import { CountedBookRow, booksAtCount } from '../adjustment/count-book';
import { realignDraftsToCount } from '../adjustment/count-book-guard';
import {
  AdjustedLines,
  adjustedLinesOf,
  guardAdjustedLines,
  lockRegisteredAdjustmentsAt,
} from './inventory-count-adjusted-guard';
import { InventoryWriteActor } from '../inventory-write-actor';
import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';

export interface InventoryCountLineReplace {
  locationId: number;
  businessDate: string;
  occurredAt: string;
  lines: InventoryCountLineUpsert[];
}

export interface InventoryCountLineUpsert {
  inventoryCountLineId?: number;
  locationId: number;
  itemId: number;
  lotId?: number | null;
  countedQty: number;
  uomId: number;
  varianceReasonCode?: string | null;
  countedAt: string;
}

export type InventoryCountUpdateContext = InventoryWriteActor & {
  workerNo?: string;
  version?: number;
};

interface LockedCount {
  inventory_count_id: bigint;
  warehouse_id: bigint;
  blind_count: boolean;
  status_code: string;
  version_no: number;
}

type ExistingLine = Prisma.inventory_count_lineGetPayload<object>;
const VARIANCE_REASON = 'VARIANCE_REASON';
const QTY_SCALE = 6;
const QTY_INT_LIMIT = '100000000000000';

@Injectable()
export class InventoryCountUpdateService {
  constructor(
    private readonly queries: InventoryCountQueryService,
    private readonly documentState: DocumentStateService,
  ) {}

  async replaceWithin(
    tx: Prisma.TransactionClient,
    inventoryCountId: number,
    input: InventoryCountLineReplace,
    context: InventoryCountUpdateContext,
  ): Promise<PagedResponse<InventoryCountLineView>> {
    assertMoments(input);
    assertRequestDimensions(input);
    await lockRegisteredAdjustmentsAt(tx, inventoryCountId, input.locationId);
    const count = await lockCount(tx, inventoryCountId, context.version);
    assertWritableStatus(count.status_code);
    await assertLocation(tx, input.locationId, count.warehouse_id);
    const existing = await tx.inventory_count_line.findMany({
      where: {
        inventory_count_id: count.inventory_count_id,
        location_id: BigInt(input.locationId),
      },
      orderBy: [{ line_no: 'asc' }, { inventory_count_line_id: 'asc' }],
    });
    const countedActor = await countedByOf(tx, context);
    await assertReferences(tx, input.lines, existing, count);
    // 새 줄뿐 아니라 다시 센 줄도 장부를 새로 읽는다(omf-all-around#411). 저장한 때가 아니라 줄마다 «센 시각»의 장부다.
    const snapshot = await booksAtCount(tx, input.lines);
    const adjusted = await adjustedLinesOf(tx, existing);
    const prepared = prepareLines(existing, input.lines, snapshot, countedActor,
      context.appUserId ?? null, count.blind_count, adjusted.locked);
    await assertCodeValues(tx, prepared.codeChecks);
    const updates = guardAdjustedLines(existing, input.lines, prepared, adjusted);

    if (prepared.omittedIds.length > 0) {
      await tx.inventory_count_line.updateMany({
        where: { inventory_count_line_id: { in: prepared.omittedIds } },
        data: {
          counted: false,
          counted_qty: 0,
          variance_reason_code: null,
          counted_by: null,
          counted_worker_id: null,
        },
      });
    }
    await writeCounted(tx, updates);
    await stampRecounted(tx, [
      ...prepared.omittedIds,
      ...updates.filter((update) => update.recounted).map((update) => update.inventoryCountLineId),
    ]);
    // 결재 전 · 반려 전표가 잡은 줄을 다시 셌으면 그 전표 수량을 새 차이로 맞춘다(omf-all-around#451).
    await realignDraftsToCount(tx, this.documentState, updates.flatMap((update) => {
      const hold = adjusted.drafts.get(update.inventoryCountLineId);
      if (hold === undefined) return [];
      const variance = update.data.counted_qty.minus(update.data.system_qty);
      return [{ countLineId: update.inventoryCountLineId, inventoryAdjustmentId: hold.inventoryAdjustmentId, variance }];
    }));
    if (prepared.creates.length > 0) {
      const last = await tx.inventory_count_line.aggregate({
        where: { inventory_count_id: count.inventory_count_id },
        _max: { line_no: true },
      });
      const firstLineNo = (last._max.line_no ?? 0) + 1;
      await tx.inventory_count_line.createMany({
        data: prepared.creates.map((line, index) => ({
          ...line,
          inventory_count_id: count.inventory_count_id,
          line_no: firstLineNo + index,
        })),
      });
    }

    const moved = await tx.inventory_count.updateMany({
      where: {
        inventory_count_id: count.inventory_count_id,
        version_no: count.version_no,
      },
      data: {
        status_code: count.status_code === 'PLANNED' ? 'IN_PROGRESS' : count.status_code,
        version_no: { increment: 1 },
        updated_by: context.appUserId ?? null,
      },
    });
    assertUpdated(moved.count);
    if (context.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
      actor: context.terminalAudit, targetTypeCode: 'INVENTORY_COUNT', targetId: count.inventory_count_id,
      eventTypeCode: 'COUNT_LINES_REPLACE',
    });
    return this.queries.linesWithin(tx, inventoryCountId, { locationId: input.locationId });
  }
}

async function lockCount(
  tx: Prisma.TransactionClient,
  inventoryCountId: number,
  version: number | undefined,
): Promise<LockedCount> {
  const rows = await tx.$queryRaw<LockedCount[]>`
    SELECT inventory_count_id, warehouse_id, blind_count, status_code, version_no
      FROM inventory.inventory_count
     WHERE inventory_count_id = ${BigInt(inventoryCountId)}
       FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundException('없는 재고 실사입니다.');
  if (version !== undefined && rows[0].version_no !== version) assertUpdated(0);
  return rows[0];
}

function assertWritableStatus(statusCode: string): void {
  if (statusCode === 'PLANNED' || statusCode === 'IN_PROGRESS') return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    field('inventoryCountId', ERROR_CODE.STATE_LOCKED, '진행 중인 실사만 입력할 수 있습니다.'),
  ]);
}

async function assertLocation(
  tx: Prisma.TransactionClient,
  locationId: number,
  warehouseId: bigint,
): Promise<void> {
  const location = await tx.location.findUnique({
    where: { location_id: locationId },
    select: { warehouse_id: true },
  });
  if (location === null || location.warehouse_id !== warehouseId) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('locationId', ERROR_CODE.INVALID, '실사 창고에 속한 위치가 아닙니다.'),
    ]);
  }
}

async function countedByOf(
  tx: Prisma.TransactionClient,
  context: InventoryCountUpdateContext,
): Promise<{ appUserId: bigint | null; workerId: bigint | null }> {
  if (context.workerId !== undefined) return { appUserId: null, workerId: context.workerId };
  if (context.workerNo === undefined) return { appUserId: BigInt(context.appUserId), workerId: null };
  const worker = await tx.worker.findUnique({
    where: { worker_no: context.workerNo },
    select: { worker_id: true, app_user_id: true },
  });
  if (worker === null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('X-Worker-No', ERROR_CODE.INVALID, '없는 작업자 사번입니다.'),
    ]);
  }
  return { appUserId: worker.app_user_id, workerId: worker.worker_id };
}

async function assertReferences(
  tx: Prisma.TransactionClient,
  lines: InventoryCountLineUpsert[],
  existing: ExistingLine[],
  count: LockedCount,
): Promise<void> {
  const storedQty = new Map(existing.flatMap((line) =>
    line.counted ? [[Number(line.inventory_count_line_id), line.counted_qty] as const] : []));
  const itemIds = [...new Set(lines.map((line) => line.itemId))];
  const lotIds = [...new Set(lines.flatMap((line) => (line.lotId == null ? [] : [line.lotId])))];
  const uomIds = [...new Set(lines.map((line) => line.uomId))];
  const [items, lots, uoms] = await Promise.all([
    tx.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, item_type_code: true } }),
    tx.lot.findMany({
      where: { lot_id: { in: lotIds } },
      select: { lot_id: true, item_id: true, lifecycle_status_code: true },
    }),
    tx.uom.findMany({
      where: { uom_id: { in: uomIds } },
      select: { uom_id: true, uom_code: true, decimal_scale: true },
    }),
  ]);
  const knownItems = new Map(items.map((row) => [Number(row.item_id), row.item_type_code]));
  const knownLots = new Map(lots.map((row) => [Number(row.lot_id), row]));
  const knownUoms = new Map(uoms.map((row) => [Number(row.uom_id), row]));
  const errors: ErrorItem[] = [];
  lines.forEach((line, index) => {
    if (!knownItems.has(line.itemId)) {
      errors.push(field(`lines.${index}.itemId`, ERROR_CODE.INVALID, '없는 품목입니다.'));
    }
    if (line.lotId != null && knownLots.get(line.lotId)?.item_id !== BigInt(line.itemId)) {
      errors.push(field(`lines.${index}.lotId`, ERROR_CODE.INVALID, '품목에 속한 LOT이 아닙니다.'));
    }
    const uom = knownUoms.get(line.uomId);
    if (uom === undefined) {
      errors.push(field(`lines.${index}.uomId`, ERROR_CODE.INVALID, '없는 단위입니다.'));
    } else if (
      new Prisma.Decimal(line.countedQty).decimalPlaces() > uom.decimal_scale &&
      !(line.inventoryCountLineId !== undefined &&
        storedQty.get(line.inventoryCountLineId)?.eq(line.countedQty) === true)
    ) {
      // 단위 자릿수를 넘는 수량은 조정 · 재고로 그대로 흘러간다 — 조용히 반올림하지 않고 막는다.
      // 이미 저장된 값을 그대로 다시 보내는 줄은 넘기지 않는다 — 옛 값 하나가 위치 전체 저장을 막지 않게.
      errors.push(field(`lines.${index}.countedQty`, ERROR_CODE.RANGE,
        `이 품목 단위(${uom.uom_code})는 소수 ${uom.decimal_scale}자리까지 입력할 수 있습니다.`));
    }
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  await assertNewCountLots(tx, count, lines, existing, knownLots, knownItems);
}

/** 센 줄에 쓰는 값 — 고치는 줄과 새 줄이 같다. */
export interface CountedLine {
  system_qty: Prisma.Decimal;
  counted_qty: Prisma.Decimal;
  variance_reason_code: string | null;
  counted_by: bigint | null;
  counted_worker_id: bigint | null;
  counted_at: Date;
  counted: true;
}

export interface PreparedLines {
  omittedIds: bigint[];
  updates: {
    inventoryCountLineId: bigint;
    data: CountedLine;
    /** 수량 · 계수 시각이 바뀌었다(사유만 고친 쓰기가 아니다) — 서버 계수 시각(`updated_at`)을 올린다. */
    recounted: boolean;
  }[];
  creates: Omit<
    Prisma.inventory_count_lineCreateManyInput,
    'inventory_count_id' | 'line_no'
  >[];
  codeChecks: { field: string; value: string; groupCode: string }[];
}

/**
 * 센 줄을 한 문장으로 쓴다 — 위치를 나누지 않은 창고는 한 위치가 수천 줄이라, 줄마다 따로 쓰면 왕복만으로 거래
 * 제한(5초)을 넘는다(omf-mes-client#2815 · 실측 3,000줄 5초).
 */
async function writeCounted(tx: Prisma.TransactionClient, updates: PreparedLines['updates']): Promise<void> {
  if (updates.length === 0) return;
  const rows = updates.map(({ inventoryCountLineId, data }) => ({
    id: String(inventoryCountLineId),
    system_qty: data.system_qty.toFixed(),
    counted_qty: data.counted_qty.toFixed(),
    variance_reason_code: data.variance_reason_code,
    counted_by: data.counted_by === null ? null : String(data.counted_by),
    counted_worker_id: data.counted_worker_id === null ? null : String(data.counted_worker_id),
    counted_at: data.counted_at.toISOString(),
  }));
  await tx.$executeRaw`
    UPDATE inventory.inventory_count_line c
       SET system_qty = v.system_qty,
           counted_qty = v.counted_qty,
           variance_reason_code = v.variance_reason_code,
           counted_by = v.counted_by,
           counted_worker_id = v.counted_worker_id,
           counted_at = v.counted_at,
           counted = true
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
           AS v(id bigint, system_qty numeric, counted_qty numeric, variance_reason_code text,
                counted_by bigint, counted_worker_id bigint, counted_at timestamptz)
     WHERE c.inventory_count_line_id = v.id`;
}

/**
 * 다시 센 줄(수량 · 계수 시각이 바뀜 · 미실사로 되돌림)의 서버 계수 시각을 DB 시계로 올린다(omf-all-around#451) — 반영된
 * 조정이 센 뒤인지 조정 헤더 `updated_at`(DB 시계)과 견준다. 사유만 고친 줄 · 새 줄(기본값)은 쓰지 않는다.
 */
async function stampRecounted(tx: Prisma.TransactionClient, lineIds: bigint[]): Promise<void> {
  if (lineIds.length === 0) return;
  await tx.$executeRaw`
    UPDATE inventory.inventory_count_line
       SET updated_at = clock_timestamp()
     WHERE inventory_count_line_id = ANY(${lineIds}::bigint[])`;
}

function prepareLines(
  existing: ExistingLine[],
  input: InventoryCountLineUpsert[],
  snapshot: CountedBookRow[],
  countedActor: { appUserId: bigint | null; workerId: bigint | null },
  appUserId: number | null,
  blindCount: boolean,
  adjusted: AdjustedLines,
): PreparedLines {
  const byId = new Map(existing.map((line) => [Number(line.inventory_count_line_id), line]));
  const suppliedIds = new Set(
    input.flatMap((line) =>
      line.inventoryCountLineId === undefined ? [] : [line.inventoryCountLineId],
    ),
  );
  const snapshotByDimension = new Map(
    snapshot.map((line) => [
      dimensionKey(Number(line.location_id), Number(line.item_id), line.lot_id, Number(line.uom_id)),
      line.system_qty,
    ]),
  );
  const errors: ErrorItem[] = [];
  const codeChecks: PreparedLines['codeChecks'] = [];
  const updates: PreparedLines['updates'] = [];
  const creates: PreparedLines['creates'] = [];

  input.forEach((line, index) => {
    const existingLine =
      line.inventoryCountLineId === undefined ? undefined : byId.get(line.inventoryCountLineId);
    if (line.inventoryCountLineId !== undefined && existingLine === undefined) {
      errors.push(
        field(
          `lines.${index}.inventoryCountLineId`,
          ERROR_CODE.INVALID,
          '이 실사와 위치에 속한 라인이 아닙니다.',
        ),
      );
      return;
    }
    if (existingLine !== undefined && !sameDimensions(existingLine, line)) {
      errors.push(
        field(
          `lines.${index}.inventoryCountLineId`,
          ERROR_CODE.INVALID,
          '기존 라인의 위치·품목·LOT·단위는 바꿀 수 없습니다.',
        ),
      );
      return;
    }
    const countedQty = new Prisma.Decimal(line.countedQty);
    const unchanged = existingLine?.counted === true
      && existingLine.counted_qty.eq(countedQty)
      && existingLine.counted_at.getTime() === new Date(line.countedAt).getTime();
    // 장부는 «센 순간»의 재고다(omf-all-around#411) — 개시 뒤 재고가 움직였으면 개시 값과 비교하면 차이가 틀린다.
    // 같은 값 재전송·조정이 걸린 줄은 이미 그 장부로 차이를 냈으므로 그대로 둔다.
    const keepsBook = existingLine !== undefined
      && (unchanged || adjusted.has(existingLine.inventory_count_line_id));
    const systemQty = keepsBook
      ? existingLine.system_qty
      : snapshotByDimension.get(dimensionKey(line.locationId, line.itemId, line.lotId, line.uomId))
        ?? new Prisma.Decimal(0);
    if (systemQty.isNegative()) {
      errors.push(
        field(
          `lines.${index}.inventoryCountLineId`,
          ERROR_CODE.INVALID,
          '음수 장부 라인은 질의 276 회신 전까지 추가할 수 없습니다.',
        ),
      );
      return;
    }
    const variance = countedQty.minus(systemQty);
    // 조정이 걸린 줄은 수량이 같으면 계수 시각이 달라도 생략한 사유를 «유지»로 본다 — 그 줄은 쓰지 않는다.
    const adjustedSameQty = existingLine !== undefined && existingLine.counted
      && adjusted.has(existingLine.inventory_count_line_id) && existingLine.counted_qty.eq(countedQty);
    const reason = line.varianceReasonCode === undefined && (unchanged || adjustedSameQty)
      ? existingLine?.variance_reason_code ?? null : line.varianceReasonCode ?? null;
    // 블라인드 계수자는 장부를 보지 않으므로 저장(첫 계수 · 재저장 모두)에서 사유를 요구하지 않는다.
    // 사유는 재고조정에서 다룬다(omf-all-around#393).
    if (!variance.isZero() && !reason?.trim() && !blindCount) {
      errors.push(
        field(
          `lines.${index}.varianceReasonCode`,
          ERROR_CODE.REQUIRED,
          '장부와 실물 수량이 다르면 차이 사유가 필요합니다.',
        ),
      );
    } else if (variance.isZero() && line.varianceReasonCode != null) {
      errors.push(
        field(
          `lines.${index}.varianceReasonCode`,
          ERROR_CODE.INVALID,
          '차이가 없으면 차이 사유를 보내지 않습니다.',
        ),
      );
    } else if (line.varianceReasonCode != null) {
      codeChecks.push({
        field: `lines.${index}.varianceReasonCode`,
        value: line.varianceReasonCode,
        groupCode: VARIANCE_REASON,
      });
    }
    const data: CountedLine = {
      system_qty: systemQty,
      counted_qty: countedQty,
      variance_reason_code: reason ?? null,
      counted_by: countedActor.appUserId,
      counted_worker_id: countedActor.workerId,
      counted_at: new Date(line.countedAt),
      counted: true,
    };
    if (existingLine !== undefined) {
      // 같은 줄의 재전송은 최초 계수자/작업자 귀속을 덮어쓰지 않는다.
      if (!unchanged || reason !== existingLine.variance_reason_code)
        updates.push({ inventoryCountLineId: existingLine.inventory_count_line_id, data, recounted: !unchanged });
    } else {
      creates.push({
        location_id: line.locationId,
        item_id: line.itemId,
        lot_id: line.lotId ?? null,
        uom_id: line.uomId,
        created_by: appUserId,
        ...data,
      });
    }
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return {
    omittedIds: existing
      .filter((line) => !suppliedIds.has(Number(line.inventory_count_line_id)))
      .map((line) => line.inventory_count_line_id),
    updates,
    creates,
    codeChecks,
  };
}

function assertMoments(input: InventoryCountLineReplace): void {
  const errors: ErrorItem[] = [];
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(input.businessDate) ||
    Number.isNaN(Date.parse(`${input.businessDate}T00:00:00Z`))
  ) {
    errors.push(
      field('businessDate', ERROR_CODE.INVALID, 'YYYY-MM-DD 형식의 실재하는 날짜여야 합니다.'),
    );
  }
  if (Number.isNaN(Date.parse(input.occurredAt))) {
    errors.push(field('occurredAt', ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
  }
  input.lines.forEach((line, index) => {
    if (Number.isNaN(Date.parse(line.countedAt))) {
      errors.push(field(`lines.${index}.countedAt`, ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
    }
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function assertRequestDimensions(input: InventoryCountLineReplace): void {
  const keys = new Set<string>();
  const ids = new Set<number>();
  const errors: ErrorItem[] = [];
  input.lines.forEach((line, index) => {
    const countedQty = new Prisma.Decimal(line.countedQty);
    if (
      !Number.isFinite(line.countedQty) ||
      countedQty.isNegative() ||
      countedQty.decimalPlaces() > QTY_SCALE ||
      countedQty.gte(QTY_INT_LIMIT)
    ) {
      errors.push(
        field(
          `lines.${index}.countedQty`,
          ERROR_CODE.RANGE,
          '수량은 0 이상, 소수 6자리·정수 14자리 이하여야 합니다.',
        ),
      );
    }
    if (line.locationId !== input.locationId) {
      errors.push(
        field(`lines.${index}.locationId`, ERROR_CODE.INVALID, '요청 위치와 같아야 합니다.'),
      );
    }
    const key = dimensionKey(line.locationId, line.itemId, line.lotId, line.uomId);
    if (keys.has(key)) {
      errors.push(
        field(`lines.${index}`, ERROR_CODE.UNIQUE_VIOLATION, '같은 실사 차원이 중복됐습니다.'),
      );
    }
    keys.add(key);
    if (line.inventoryCountLineId !== undefined) {
      if (ids.has(line.inventoryCountLineId)) {
        errors.push(
          field(
            `lines.${index}.inventoryCountLineId`,
            ERROR_CODE.UNIQUE_VIOLATION,
            '같은 실사 라인 ID가 중복됐습니다.',
          ),
        );
      }
      ids.add(line.inventoryCountLineId);
    }
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function sameDimensions(existing: ExistingLine, input: InventoryCountLineUpsert): boolean {
  return (
    Number(existing.location_id) === input.locationId &&
    Number(existing.item_id) === input.itemId &&
    (existing.lot_id === null ? null : Number(existing.lot_id)) === (input.lotId ?? null) &&
    Number(existing.uom_id) === input.uomId
  );
}

function dimensionKey(
  locationId: number,
  itemId: number,
  lotId: bigint | number | null | undefined,
  uomId: number,
): string {
  return `${locationId} ${itemId} ${lotId === null || lotId === undefined ? 'NULL' : lotId} ${uomId}`;
}
