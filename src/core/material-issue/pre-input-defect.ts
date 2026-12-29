import { Prisma } from '@prisma/client';

/**
 * 투입 전 자재 불량(omf-all-around#540) — W/O 가 받아 두고(출고 · 이관) 아직 투입하지 않은 LOT 에서 찾은 불량이다. 기록은 투입 뒤 불량과 같은
 * `MATERIAL` 원천이고, 그 수량만큼 가진 W/O 가 쓸 수 있는 양이 준다. 투입 뒤 불량은 이미 쓴 양이라 수량을 건드리지 않는다.
 *
 * 원천 문서(`source_document_id`)는 투입 기록 id 인데 투입 전에는 없다 — 비우면 `ck_defect_source` 에 걸려 가진 W/O id 를 «음수»로 적는다.
 * 투입 기록 id 는 양수라 두 가지가 겹치지 않는다.
 */
const PRE_INPUT = { source_type_code: 'MATERIAL', source_document_id: { lt: 0 } } satisfies Prisma.defect_recordWhereInput;
export const preInputDocumentId = (workOrderId: bigint): bigint => -workOrderId;

const ZERO = new Prisma.Decimal(0);
const max = (a: Prisma.Decimal, b: Prisma.Decimal) => Prisma.Decimal.max(a, b);

type Db = Prisma.TransactionClient;
export interface PreInputDefect { workOrderId: bigint; lotId: bigint; itemId: bigint; uomId: bigint; qty: Prisma.Decimal; at: Date }

/** 그 W/O 들의 투입 전 불량 — 등록 순서. 수량은 LOT 재고 단위다(등록이 다른 단위를 막는다). */
export async function preInputDefects(db: Pick<Db, 'defect_record'>, workOrderIds: readonly bigint[]): Promise<PreInputDefect[]> {
  const rows = await db.defect_record.findMany({
    where: { ...PRE_INPUT, work_order_id: { in: [...new Set(workOrderIds)] } }, orderBy: { defect_record_id: 'asc' },
    select: { work_order_id: true, lot_id: true, defect_qty: true, uom_id: true, created_at: true, lot: { select: { item_id: true } } },
  });
  return rows.flatMap((row) => (row.work_order_id === null || row.lot_id === null || row.lot === null ? [] : [{
    workOrderId: row.work_order_id, lotId: row.lot_id, itemId: row.lot.item_id, uomId: row.uom_id, qty: row.defect_qty, at: row.created_at,
  }]));
}

/** 라인에서 나간 양 한 건 — 현장 반납 · 창고 반납(같은 반납이면 큰 쪽만 센다) · 그 밖(폐기 · 되돌림). */
export interface Disposal { kind: 'FIELD' | 'WAREHOUSE' | 'OTHER'; qty: Prisma.Decimal; at: Date }

/**
 * 아직 라인에 남은 불량 = 불량 − 불량을 등록한 «뒤»에 반납 · 폐기한 양. 등록 전에 나간 양은 그 불량이 아니다.
 * 나간 것이 불량인지 정상인지는 기록이 없어 불량이 먼저 나간 것으로 본다 — 불량을 폐기했는데 쓸 수 있는 양이 또 줄지 않게.
 */
export function openDefectQty(defects: readonly Pick<PreInputDefect, 'qty' | 'at'>[], disposals: readonly Disposal[]): Prisma.Decimal {
  const goneBy = (until: Date | null) => {
    const sum = (kind: Disposal['kind']) => disposals.filter((row) => row.kind === kind && (until === null || row.at <= until)).reduce((total, row) => total.plus(row.qty), ZERO);
    return max(sum('FIELD'), sum('WAREHOUSE')).plus(sum('OTHER'));
  };
  let open = ZERO;
  let gone = ZERO;
  for (const defect of [...defects].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const before = goneBy(defect.at);
    open = max(open.minus(before.minus(gone)), ZERO).plus(defect.qty);
    gone = before;
  }
  return max(open.minus(goneBy(null).minus(gone)), ZERO);
}

const lotKey = (workOrderId: bigint, lotId: bigint) => `${workOrderId}:${lotId}`;

/** W/O · LOT 마다 아직 라인에 남은 투입 전 불량. 열쇠는 `<W/O>:<LOT>`, 없으면 빠진다. */
export async function openPreInputDefects(
  db: Pick<Db, 'defect_record' | 'work_order_close_adjustment' | 'material_return_line'>, workOrderIds: readonly bigint[],
): Promise<(workOrderId: bigint, lotId: bigint) => Prisma.Decimal> {
  const defects = await preInputDefects(db, workOrderIds);
  if (defects.length === 0) return () => ZERO;
  const where = { work_order_id: { in: defects.map((row) => row.workOrderId) }, lot_id: { in: defects.map((row) => row.lotId) } };
  const [adjusted, returned] = await Promise.all([
    db.work_order_close_adjustment.findMany({
      where: { ...where, cancelled_at: null, kind_code: { in: ['FIELD_RETURN', 'SCRAP', 'PRODUCTION_LOT_RETURN'] } },
      select: { work_order_id: true, lot_id: true, kind_code: true, qty: true, created_at: true },
    }),
    // 투입 스캔이 봉지를 맞바꾸며 넣은 반납은 정상 봉지다 — 불량을 치운 것으로 세지 않는다.
    db.material_return_line.findMany({
      where: { ...where, material_return: { status_code: 'RECEIVED', auto_consumption_id: null } },
      select: { work_order_id: true, lot_id: true, return_qty: true, material_return: { select: { received_at: true, created_at: true } } },
    }),
  ]);
  const open = new Map<string, Prisma.Decimal>();
  for (const { workOrderId, lotId } of defects) {
    const mine = (row: { work_order_id: bigint | null; lot_id: bigint | null }) => row.work_order_id === workOrderId && row.lot_id === lotId;
    open.set(lotKey(workOrderId, lotId), openDefectQty(defects.filter((row) => row.workOrderId === workOrderId && row.lotId === lotId), [
      ...adjusted.filter(mine).map((row): Disposal => ({ kind: row.kind_code === 'FIELD_RETURN' ? 'FIELD' : 'OTHER', qty: row.qty ?? ZERO, at: row.created_at })),
      ...returned.filter(mine).map((row): Disposal => ({ kind: 'WAREHOUSE', qty: row.return_qty, at: row.material_return.received_at ?? row.material_return.created_at })),
    ]));
  }
  return (workOrderId, lotId) => open.get(lotKey(workOrderId, lotId)) ?? ZERO;
}
