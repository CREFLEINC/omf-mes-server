import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { assertCodeValues } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { InventoryCountQueryService } from './inventory-count-query.service';
import { snapshotOf } from './inventory-count-create.service';
import { InventoryCountLineView } from './inventory-count-view';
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
  constructor(private readonly queries: InventoryCountQueryService) {}

  async replaceWithin(
    tx: Prisma.TransactionClient,
    inventoryCountId: number,
    input: InventoryCountLineReplace,
    context: InventoryCountUpdateContext,
  ): Promise<PagedResponse<InventoryCountLineView>> {
    assertMoments(input);
    assertRequestDimensions(input);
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
    await assertReferences(tx, input.lines);
    const snapshot = input.lines.some((line) => line.inventoryCountLineId === undefined)
      ? await snapshotOf(tx, count.warehouse_id)
      : [];
    const prepared = prepareLines(existing, input.lines, snapshot, countedActor,
      context.appUserId ?? null, count.blind_count);
    await assertCodeValues(tx, prepared.codeChecks);
    prepared.updates = guardAdjustedLines(
      existing, input.lines, prepared, await adjustedLinesOf(tx, existing));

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
    for (const update of prepared.updates) {
      await tx.inventory_count_line.update({
        where: { inventory_count_line_id: update.inventoryCountLineId },
        data: update.data,
      });
    }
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
): Promise<void> {
  const itemIds = [...new Set(lines.map((line) => line.itemId))];
  const lotIds = [...new Set(lines.flatMap((line) => (line.lotId == null ? [] : [line.lotId])))];
  const uomIds = [...new Set(lines.map((line) => line.uomId))];
  const [items, lots, uoms] = await Promise.all([
    tx.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true } }),
    tx.lot.findMany({
      where: { lot_id: { in: lotIds } },
      select: { lot_id: true, item_id: true },
    }),
    tx.uom.findMany({
      where: { uom_id: { in: uomIds } },
      select: { uom_id: true, uom_code: true, decimal_scale: true },
    }),
  ]);
  const knownItems = new Set(items.map((row) => Number(row.item_id)));
  const knownLots = new Map(lots.map((row) => [Number(row.lot_id), Number(row.item_id)]));
  const knownUoms = new Map(uoms.map((row) => [Number(row.uom_id), row]));
  const errors: ErrorItem[] = [];
  lines.forEach((line, index) => {
    if (!knownItems.has(line.itemId)) {
      errors.push(field(`lines.${index}.itemId`, ERROR_CODE.INVALID, '없는 품목입니다.'));
    }
    if (line.lotId != null && knownLots.get(line.lotId) !== line.itemId) {
      errors.push(field(`lines.${index}.lotId`, ERROR_CODE.INVALID, '품목에 속한 LOT이 아닙니다.'));
    }
    const uom = knownUoms.get(line.uomId);
    if (uom === undefined) {
      errors.push(field(`lines.${index}.uomId`, ERROR_CODE.INVALID, '없는 단위입니다.'));
    } else if (new Prisma.Decimal(line.countedQty).decimalPlaces() > uom.decimal_scale) {
      // 단위 자릿수를 넘는 수량은 조정 · 재고로 그대로 흘러간다 — 조용히 반올림하지 않고 막는다.
      errors.push(field(`lines.${index}.countedQty`, ERROR_CODE.RANGE,
        `이 품목 단위(${uom.uom_code})는 소수 ${uom.decimal_scale}자리까지 입력할 수 있습니다.`));
    }
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

interface PreparedLines {
  omittedIds: bigint[];
  updates: {
    inventoryCountLineId: bigint;
    data: Prisma.inventory_count_lineUpdateInput;
  }[];
  creates: Omit<
    Prisma.inventory_count_lineCreateManyInput,
    'inventory_count_id' | 'line_no'
  >[];
  codeChecks: { field: string; value: string; groupCode: string }[];
}

function prepareLines(
  existing: ExistingLine[],
  input: InventoryCountLineUpsert[],
  snapshot: Awaited<ReturnType<typeof snapshotOf>>,
  countedActor: { appUserId: bigint | null; workerId: bigint | null },
  appUserId: number | null,
  blindCount: boolean,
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
    const systemQty =
      existingLine?.system_qty ??
      snapshotByDimension.get(dimensionKey(line.locationId, line.itemId, line.lotId, line.uomId)) ??
      new Prisma.Decimal(0);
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
    const countedQty = new Prisma.Decimal(line.countedQty);
    const variance = countedQty.minus(systemQty);
    const unchanged = existingLine?.counted === true
      && existingLine.counted_qty.eq(countedQty)
      && existingLine.counted_at.getTime() === new Date(line.countedAt).getTime();
    const reason = line.varianceReasonCode === undefined && unchanged
      ? existingLine?.variance_reason_code ?? null : line.varianceReasonCode ?? null;
    // 블라인드 첫 계수는 장부 차이를 보지 못한다. 아직 사유를 보완하지 않은
    // 라인을 그대로 동봉할 때만 예외를 유지하며, 기존 수량/시각 변경은 다시 사유를 요구한다.
    const blindException = blindCount &&
      (existingLine === undefined || !existingLine.counted || unchanged && existingLine.variance_reason_code === null);
    if (!variance.isZero() && !reason?.trim() && !blindException) {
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
    const data = {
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
        updates.push({ inventoryCountLineId: existingLine.inventory_count_line_id, data });
    } else {
      creates.push({
        location_id: line.locationId,
        item_id: line.itemId,
        lot_id: line.lotId ?? null,
        system_qty: systemQty,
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

type AdjustedLines = Map<bigint, string>;

/** 취소되지 않은 재고조정 줄이 걸린 실사 줄 → 「품목코드 · LOT」. */
async function adjustedLinesOf(
  tx: Prisma.TransactionClient,
  existing: ExistingLine[],
): Promise<AdjustedLines> {
  if (existing.length === 0) return new Map();
  const rows = await tx.inventory_adjustment_line.findMany({
    where: {
      inventory_count_line_id: { in: existing.map((line) => line.inventory_count_line_id) },
      inventory_adjustment: { status_code: { not: 'CANCELLED' } },
    },
    select: {
      inventory_count_line_id: true,
      item: { select: { item_code: true } },
      lot: { select: { lot_no: true } },
    },
  });
  return new Map(rows.flatMap((row) => row.inventory_count_line_id === null ? [] : [[
    row.inventory_count_line_id,
    row.lot === null ? row.item.item_code : `${row.item.item_code} · ${row.lot.lot_no}`,
  ] as const]));
}

/**
 * 조정이 걸린 실사 줄은 수량 · 사유를 바꾸거나 빼고 보낼 수 없다 — 조정은 그 차이로 이미
 * 재고를 움직였거나(전기) 움직일 것이라(등록 · 결재), 실사 값만 바뀌면 둘이 어긋난 채 마감된다.
 * 위치 단위 저장이라 같은 값은 늘 함께 오므로 통과시키되, 쓰지 않아 계수 기록을 보존한다.
 */
function guardAdjustedLines(
  existing: ExistingLine[],
  input: InventoryCountLineUpsert[],
  prepared: PreparedLines,
  adjusted: AdjustedLines,
): PreparedLines['updates'] {
  if (adjusted.size === 0) return prepared.updates;
  const message = (label: string): string =>
    `차이 조정이 등록된 줄은 실사 수량을 바꿀 수 없습니다. 수량이 틀렸으면 재고조정에서 바로잡으세요. (${label})`;
  const byId = new Map(existing.map((line) => [line.inventory_count_line_id, line]));
  const errors: ErrorItem[] = [];
  for (const id of prepared.omittedIds) {
    const label = adjusted.get(id);
    if (label !== undefined && byId.get(id)?.counted === true) {
      errors.push(field('lines', ERROR_CODE.STATE_LOCKED, message(label)));
    }
  }
  const kept = prepared.updates.filter((update) => {
    const label = adjusted.get(update.inventoryCountLineId);
    const before = byId.get(update.inventoryCountLineId);
    if (label === undefined || before === undefined) return true;
    const sameQty = before.counted
      && before.counted_qty.eq(update.data.counted_qty as Prisma.Decimal);
    if (sameQty && before.variance_reason_code === update.data.variance_reason_code) return false;
    const index = input.findIndex(
      (line) => line.inventoryCountLineId === Number(update.inventoryCountLineId));
    errors.push(field(`lines.${index}.countedQty`, ERROR_CODE.STATE_LOCKED, message(label)));
    return false;
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return kept;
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
