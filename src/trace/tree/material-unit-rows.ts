import { PrismaService } from '../../prisma/prisma.service';
import { LIVE_CONSUMPTION } from '../flow/flow-sql';
import { MaterialUnit, materialUnit, unitKeysOf, unitMembers, unitNumbers } from './material-unit';
import { SortOverride, TraceLotRow, traceLotRows } from './trace-lot-row';

/**
 * LOT 들을 자재 묶음 줄로 — 같은 묶음은 처음 나온 자리의 한 줄. 줄의 LOT 은 그 공장의 원래 LOT 중 가장 먼저 만든 것이라
 * 어느 봉지로 찾아도 같다. 수량은 원래 LOT 수량의 합(분할 자식은 그 안에 있다). 반제품은 지금 줄 그대로(`materialUnit: null`).
 */
export async function materialUnitRows(prisma: PrismaService, plantId: number, lotIds: readonly bigint[], sort?: SortOverride): Promise<TraceLotRow[]> {
  const keyOf = await unitKeysOf(prisma, lotIds);
  const keys = [...new Set(keyOf.values())];
  const [members, numbers] = await Promise.all([unitMembers(prisma, keys), unitNumbers(prisma, keys)]);
  const units = new Map<bigint, { unit: MaterialUnit; qty: number; lots: bigint[] }>();
  const shown: bigint[] = [];
  const leadSort: SortOverride = new Map();
  const seen = new Set<string>();
  for (const lotId of lotIds) {
    const key = keyOf.get(lotId);
    if (key !== undefined && seen.has(key)) continue;
    let lead = lotId;
    if (key !== undefined) {
      seen.add(key);
      const lots = members.get(key) ?? [];
      const roots = lots.filter((lot) => lot.is_root);
      const here = lots.filter((lot) => lot.plant_id === BigInt(plantId));
      lead = (here.find((lot) => lot.is_root) ?? here[0])?.lot_id ?? lotId;
      units.set(lead, {
        unit: materialUnit(key, numbers.get(key) ?? '', lots.map((lot) => ({ statusCode: lot.status_code, lifecycleStatusCode: lot.lifecycle_status_code, held: lot.held }))),
        qty: roots.reduce((sum, lot) => sum + Number(lot.initial_qty), 0), lots: lots.map((lot) => lot.lot_id),
      });
    }
    shown.push(lead);
    const at = sort?.get(lotId);
    if (at !== undefined) leadSort.set(lead, at);
  }
  if (sort === undefined) await lastConsumed(prisma, units, leadSort);
  const rows = await traceLotRows(prisma, shown, 'MATERIAL', leadSort);
  return rows.map((row) => {
    const found = units.get(BigInt(row.lot.lotId));
    return found === undefined ? { ...row, materialUnit: null } : { ...row, qty: found.qty, materialUnit: found.unit };
  });
}

/** 번호로 찾은 줄의 정렬 날짜 — 묶음에 든 LOT 가운데 마지막 투입. */
async function lastConsumed(prisma: PrismaService, units: Map<bigint, { lots: bigint[] }>, sort: SortOverride): Promise<void> {
  const leads = [...units].flatMap(([lead, unit]) => unit.lots.map(() => lead));
  const lots = [...units.values()].flatMap((unit) => unit.lots);
  const rows = await prisma.$queryRawUnsafe<{ lead_id: bigint; at: Date }[]>(
    `SELECT u.lead_id, MAX(mc.occurred_at) AS at FROM unnest($1::bigint[], $2::bigint[]) AS u(lead_id, lot_id)
       JOIN production.material_consumption mc ON mc.lot_id = u.lot_id AND ${LIVE_CONSUMPTION} GROUP BY u.lead_id`, leads, lots,
  );
  for (const row of rows) sort.set(row.lead_id, { at: row.at, kind: 'CONSUMED' });
}
