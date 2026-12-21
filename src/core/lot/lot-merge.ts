import { Prisma } from '@prisma/client';

import { TRANSITIONS } from '../document-state/transitions';
import type { InventoryPostingService } from '../inventory-posting';
import { SPLIT_RELATION } from './lot-genealogy';
import { lockLotSplitFamilies } from './lot-split';

type Tx = Prisma.TransactionClient;

/** 봉지 → 상자 원장의 거래 유형 — 분할(`LOT_SPLIT`)과 갈라 수불에서 되돌림이 따로 보이게 한다. */
const LOT_MERGE_TRANSACTION = 'LOT_MERGE';
const POSTED = 'POSTED';
const MERGED = TRANSITIONS['trace.lot.lifecycle_status_code']['picking-split-merged'];

export interface SplitLotMergeInput {
  childLotId: bigint;
  /** ⛔ 본문 값 그대로다 — 서버가 수신 시각으로 다시 잡지 않는다(C-8). */
  businessDate: string;
  occurredAt: Date;
  /** 합침을 일으킨 문서 — 원장·생애 이력이 되짚는다(예: `PICKING_LINE`·피킹 라인 id). */
  sourceDocumentTypeCode: string;
  sourceDocumentId: bigint;
  /** 원장 번호 — 업무일 안에서 유일하다(`uq_inventory_transaction_no`). 멱등 키도 여기서 난다. */
  transactionNo: string;
  createdBy?: number;
}

export interface SplitLotMergeResult {
  parentLotId: bigint;
  qty: Prisma.Decimal;
}

interface BalanceRow {
  lot_id: bigint;
  warehouse_id: bigint;
  location_id: bigint;
  item_id: bigint;
  uom_id: bigint;
  quality_status_code: string;
  inventory_status_code: string;
  ownership_type_code: string;
  owner_partner_id: bigint | null;
  on_hand_qty: Prisma.Decimal;
  reserved_qty: Prisma.Decimal;
  picked_qty: Prisma.Decimal;
  blocked_qty: Prisma.Decimal;
}

/**
 * 분할 자식(봉지) LOT 을 원래 LOT 으로 되돌린다(피킹 봉지 빼기 · 사용자 결정 2026-12-21). 봉지 재고를 행마다 같은
 * 위치·품질·재고 상태·소유 그대로 부모로 옮기는 원장 `LOT_MERGE` 한 건을 쓰고, 봉지 LOT 을 폐번(L7)한다.
 *
 * ⛔ 계보(SPLIT 행)는 지우지 않는다 — 봉지는 실제로 나뉘었다가 돌아갔다. 부모 `initial_qty` 도 그대로다(「처음 만든 수량」).
 * ⛔ 집힘·예약·차단이 남은 행은 옮기지 않는다 — 무엇을 풀지는 호출자만 안다. 판정 실패는 호출자가 먼저 걸렀어야 할 자리라 던진다.
 * ⭐ 잠금 순서: 분할 번호 가족 → 두 LOT 의 잔액 행을 한 문장·id 순(출고·피킹의 잔액 잠금과 같은 순서라 교착하지 않는다).
 */
export async function mergeSplitLotWithin(
  tx: Tx,
  posting: InventoryPostingService,
  input: SplitLotMergeInput,
): Promise<SplitLotMergeResult> {
  const child = await tx.lot.findUniqueOrThrow({
    where: { lot_id: input.childLotId },
    select: { lot_id: true, parent_lot_id: true, lifecycle_status_code: true, plant_id: true },
  });
  const parentLotId = child.parent_lot_id;
  const split = parentLotId === null ? null : await tx.lot_relation.findFirst({
    where: { source_lot_id: parentLotId, target_lot_id: child.lot_id, relation_type_code: SPLIT_RELATION },
    select: { lot_relation_id: true },
  });
  if (parentLotId === null || split === null) throw new Error(`분할 자식이 아니다: LOT ${String(child.lot_id)}`);
  // 사용 중 자재 LOT 은 생애가 NULL 이다 — 전이표 `from` 에 못 적어 여기서 받는다.
  const from = child.lifecycle_status_code;
  if (from !== null && !MERGED.from.includes(from)) throw new Error(`되돌릴 수 없는 생애다(${from}): LOT ${String(child.lot_id)}`);

  const parent = await tx.lot.findUniqueOrThrow({ where: { lot_id: parentLotId }, select: { lot_no: true } });
  await lockLotSplitFamilies(tx, [parent.lot_no]);
  const rows = await tx.$queryRaw<BalanceRow[]>`
    SELECT lot_id, warehouse_id, location_id, item_id, uom_id, quality_status_code, inventory_status_code,
           ownership_type_code, owner_partner_id, on_hand_qty, reserved_qty, picked_qty, blocked_qty
      FROM inventory.inventory_balance
     WHERE lot_id IN (${child.lot_id}, ${parentLotId})
     ORDER BY inventory_balance_id
       FOR UPDATE`;
  const held = rows.filter((row) => row.lot_id === child.lot_id && !new Prisma.Decimal(row.on_hand_qty).isZero());
  if (held.length === 0) throw new Error(`되돌릴 재고가 없다: LOT ${String(child.lot_id)}`);
  if (held.some((row) => [row.reserved_qty, row.picked_qty, row.blocked_qty].some((qty) => !new Prisma.Decimal(qty).isZero()))) {
    throw new Error(`집힘·예약·차단이 남은 재고는 되돌리지 않는다: LOT ${String(child.lot_id)}`);
  }

  const posted = await posting.post(tx, {
    businessDate: input.businessDate,
    occurredAt: input.occurredAt,
    transactionTypeCode: LOT_MERGE_TRANSACTION,
    transactionNo: input.transactionNo,
    statusCode: POSTED,
    plantId: Number(child.plant_id),
    sourceDocumentTypeCode: input.sourceDocumentTypeCode,
    sourceDocumentId: Number(input.sourceDocumentId),
    idempotencyKey: `${LOT_MERGE_TRANSACTION}:${input.transactionNo}`,
    ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
    lines: held.flatMap((row) => {
      const at = {
        warehouseId: Number(row.warehouse_id),
        locationId: Number(row.location_id),
        qualityStatusCode: row.quality_status_code,
        inventoryStatusCode: row.inventory_status_code,
      };
      const common = {
        itemId: Number(row.item_id),
        qty: Number(row.on_hand_qty),
        uomId: Number(row.uom_id),
        ownershipTypeCode: row.ownership_type_code,
        ...(row.owner_partner_id === null ? {} : { ownerPartnerId: Number(row.owner_partner_id) }),
      };
      return [{ ...common, lotId: Number(child.lot_id), from: at }, { ...common, lotId: Number(parentLotId), to: at }];
    }),
  });
  // 흡수는 같은 봉지를 두 번 되돌리려 했다는 뜻이다 — 생애 판정이 먼저 막았어야 한다.
  if (posted.alreadyPosted) throw new Error(`합침 원장이 이미 있다: ${input.transactionNo}`);

  await tx.lot.update({
    where: { lot_id: child.lot_id },
    data: { lifecycle_status_code: MERGED.to, version_no: { increment: 1 }, updated_at: new Date() },
  });
  await tx.lot_lifecycle_history.create({
    data: {
      lot_id: child.lot_id,
      from_lifecycle_status_code: from,
      to_lifecycle_status_code: MERGED.to,
      transition_code: MERGED.transitionCode as string,
      source_document_type_code: input.sourceDocumentTypeCode,
      source_document_id: input.sourceDocumentId,
      changed_at: input.occurredAt,
    },
  });
  return { parentLotId, qty: held.reduce((sum, row) => sum.plus(row.on_hand_qty), new Prisma.Decimal(0)) };
}
