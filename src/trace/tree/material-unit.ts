import { SPLIT_RELATION, STOCK_DIRECT_REGISTRATION_SOURCE, WORK_ORDER_LOT_SOURCE } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 자재 묶음(사용자 결정 2027-01-01) — 추적은 입고 단위까지만 본다. 박스·소포장 LOT 은 창고 재고 관리용이다.
 * 분할 LOT 은 원래 LOT 을 따라가고, 원래 LOT 의 입하 LOT → 직접 등록 번호 → (둘 다 없으면) 원래 LOT 으로 묶는다.
 */
export type GroupBy = 'INBOUND';
export type MaterialUnitKind = 'INBOUND_LOT' | 'DIRECT_REGISTRATION' | 'LOT';

export interface MaterialUnit {
  kind: MaterialUnitKind;
  unitNo: string;
  lotCount: number;
  statuses: { statusCode: string; lotCount: number }[];
  /** 보류가 걸린 LOT 수 — 보류는 LOT 상태값이 아니라 보류 기록이다. */
  heldLotCount: number;
}

const KIND_OF: Record<string, MaterialUnitKind> = { I: 'INBOUND_LOT', R: 'DIRECT_REGISTRATION', L: 'LOT' };
const VOIDED = 'VOIDED';

/** 원시 SQL 식 — 원래 LOT(`alias`)의 묶음 키. 머리글자(I·R·L) + id. */
export const unitKeySql = (alias: string): string =>
  `CASE WHEN ${alias}.inbound_lot_id IS NOT NULL THEN 'I:' || ${alias}.inbound_lot_id
        WHEN ${alias}.source_type_code = '${STOCK_DIRECT_REGISTRATION_SOURCE}' THEN 'R:' || ${alias}.source_id ELSE 'L:' || ${alias}.lot_id END`;

/** LOT → 묶음 키. 자재가 아닌 LOT(생산·반제품)은 빠진다 — 묶지 않는다. */
export async function unitKeysOf(prisma: PrismaService, lotIds: readonly bigint[]): Promise<Map<bigint, string>> {
  if (lotIds.length === 0) return new Map();
  const rows = await prisma.$queryRawUnsafe<{ base_id: bigint; unit_key: string }[]>(
    `WITH RECURSIVE up(base_id, lot_id, depth) AS (
       SELECT b.lot_id, b.lot_id, 0 FROM trace.lot b WHERE b.lot_id = ANY($1::bigint[]) AND b.lot_type_code = 'MATERIAL'
       UNION ALL
       SELECT up.base_id, l.parent_lot_id, up.depth + 1 FROM up JOIN trace.lot l ON l.lot_id = up.lot_id WHERE l.parent_lot_id IS NOT NULL AND up.depth < 64
     )
     SELECT up.base_id, ${unitKeySql('rt')} AS unit_key FROM up JOIN trace.lot rt ON rt.lot_id = up.lot_id
      WHERE rt.parent_lot_id IS NULL AND rt.source_type_code <> '${WORK_ORDER_LOT_SOURCE}'`, [...new Set(lotIds)],
  );
  return new Map(rows.map((row) => [row.base_id, row.unit_key]));
}

export interface UnitMember {
  lot_id: bigint;
  plant_id: bigint;
  is_root: boolean;
  status_code: string;
  lifecycle_status_code: string | null;
  initial_qty: unknown;
  held: boolean;
}

/** 묶음마다 든 LOT 전부 — 원래 LOT 과 분할 자손, lot id 순. */
export async function unitMembers(prisma: PrismaService, keys: readonly string[]): Promise<Map<string, UnitMember[]>> {
  const members = new Map<string, UnitMember[]>(keys.map((key) => [key, []]));
  if (members.size === 0) return members;
  const ids = (head: string) => [...members.keys()].filter((key) => key.startsWith(head)).map((key) => BigInt(key.slice(2)));
  const rows = await prisma.$queryRawUnsafe<(UnitMember & { unit_key: string })[]>(
    `WITH RECURSIVE family(unit_key, lot_id) AS (
       SELECT ${unitKeySql('rt')}, rt.lot_id FROM trace.lot rt
        WHERE rt.parent_lot_id IS NULL AND rt.lot_type_code = 'MATERIAL'
          AND (rt.inbound_lot_id = ANY($1::bigint[])
            OR (rt.source_type_code = '${STOCK_DIRECT_REGISTRATION_SOURCE}' AND rt.source_id = ANY($2::bigint[]) AND rt.inbound_lot_id IS NULL)
            OR rt.lot_id = ANY($3::bigint[]))
       UNION
       SELECT f.unit_key, r.target_lot_id FROM family f JOIN trace.lot_relation r ON r.source_lot_id = f.lot_id AND r.relation_type_code = '${SPLIT_RELATION}'
     )
     SELECT f.unit_key, l.lot_id, l.plant_id, l.parent_lot_id IS NULL AS is_root, l.status_code, l.lifecycle_status_code, l.initial_qty,
            EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = l.lot_id AND h.released_at IS NULL) AS held
       FROM family f JOIN trace.lot l ON l.lot_id = f.lot_id ORDER BY l.lot_id`, ids('I:'), ids('R:'), ids('L:'),
  );
  for (const row of rows) members.get(row.unit_key)?.push(row);
  return members;
}

/** 묶음 키 → 번호(입하 LOT 번호·등록 번호·LOT 번호). */
export async function unitNumbers(prisma: PrismaService, keys: readonly string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const ids = (head: string) => keys.filter((key) => key.startsWith(head)).map((key) => BigInt(key.slice(2)));
  const rows = await prisma.$queryRawUnsafe<{ unit_key: string; unit_no: string }[]>(
    `SELECT 'I:' || inbound_lot_id AS unit_key, inbound_lot_no AS unit_no FROM trace.inbound_lot WHERE inbound_lot_id = ANY($1::bigint[])
     UNION ALL SELECT 'R:' || stock_direct_registration_id, registration_no FROM inventory.stock_direct_registration WHERE stock_direct_registration_id = ANY($2::bigint[])
     UNION ALL SELECT 'L:' || lot_id, lot_no FROM trace.lot WHERE lot_id = ANY($3::bigint[])`, ids('I:'), ids('R:'), ids('L:'),
  );
  return new Map(rows.map((row) => [row.unit_key, row.unit_no]));
}

/** 묶음 머리 — 폐번한 LOT(원래 LOT 으로 되돌린 소포장)은 세지 않는다. */
export function materialUnit(key: string, unitNo: string, lots: readonly { statusCode: string; lifecycleStatusCode: string | null; held: boolean }[]): MaterialUnit {
  const live = lots.filter((lot) => lot.lifecycleStatusCode !== VOIDED);
  const counts = new Map<string, number>();
  for (const lot of live) counts.set(lot.statusCode, (counts.get(lot.statusCode) ?? 0) + 1);
  return {
    kind: KIND_OF[key[0]], unitNo, lotCount: live.length,
    statuses: [...counts].map(([statusCode, lotCount]) => ({ statusCode, lotCount })).sort((a, b) => a.statusCode.localeCompare(b.statusCode)),
    heldLotCount: live.filter((lot) => lot.held).length,
  };
}
