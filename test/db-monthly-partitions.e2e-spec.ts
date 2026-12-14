// 재고 거래·감사 기록 월별 분할(성능 #1395 2-2a). 쓰기는 모두 되돌린다 — 원장 행은 지울 수 없다(행 트리거).
// 「실행한 달」 = 마이그레이션을 돌린 달. 3달 앞 칸은 그날 기준이고, 그 뒤는 새벽 작업(2-2b)이 만든다.
import { Prisma, PrismaClient } from '@prisma/client';
const LEDGER = 'inventory.inventory_transaction';
const AUDIT = 'audit.audit_event';
type Tx = Prisma.TransactionClient;
class Rollback extends Error {}
/** UTC 기준 at 의 달에서 add 달 뒤. */
function month(at: Date, add: number) {
  const first = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + add, 1)).toISOString().slice(0, 10);
  return { ym: first.slice(0, 7).replace('-', ''), first, mid: `${first.slice(0, 8)}15` };
}
describe('재고 거래·감사 기록 월별 분할 (e2e)', () => {
  const prisma = new PrismaClient();
  let plantId: bigint;
  let ran: Date;
  beforeAll(async () => {
    plantId = (await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } })).plant_id;
    ran = (await prisma.$queryRawUnsafe<{ at: Date }[]>(`SELECT finished_at AS at FROM _prisma_migrations
      WHERE migration_name = '20261213120000_monthly_partitions' AND rolled_back_at IS NULL`))[0].at;
  });
  afterAll(() => prisma.$disconnect());
  const rolledBack = (work: (tx: Tx) => Promise<void>) =>
    prisma.$transaction(async (tx) => { await work(tx); throw new Rollback(); }, { timeout: 30_000 })
      .catch((error: unknown) => { if (!(error instanceof Rollback)) throw error; });
  const names = async (db: Pick<Tx, '$queryRawUnsafe'>, parent: string) => (await db.$queryRawUnsafe<{ name: string }[]>(
    `SELECT inhrelid::regclass::text AS name FROM pg_inherits WHERE inhparent = $1::text::regclass ORDER BY 1`, parent)).map((r) => r.name);
  const ensure = async (tx: Tx, parent: string, ahead: number, from: string | null = null) =>
    (await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT app.ensure_month_partitions($1::text::regclass, $2::int, $3::date) AS n`, parent, ahead, from))[0].n;
  const ledger = async (tx: Tx, date: string, reversalOf: [bigint, string] | [null, null] = [null, null]) =>
    (await tx.$queryRawUnsafe<{ id: bigint; part: string }[]>(
      `INSERT INTO inventory.inventory_transaction (business_date, transaction_no, transaction_type_code, plant_id, occurred_at,
         source_document_type_code, source_document_id, status_code, idempotency_key, reversal_of_transaction_id, reversal_of_business_date)
       VALUES ($1::date, $2, 'RECEIPT', $3, now(), 'E2E', 1, 'POSTED', $2, $4, $5::date)
       RETURNING inventory_transaction_id AS id, tableoid::regclass::text AS part`,
      date, `E2E-PART-${Math.random()}`.slice(0, 30), plantId, ...reversalOf))[0];
  const audit = async (tx: Tx, at: string) => (await tx.$queryRawUnsafe<{ part: string }[]>(
    `INSERT INTO audit.audit_event (occurred_at, target_type_code, target_id, event_type_code)
     VALUES ($1::timestamptz, 'E2E', 1, 'E2E') RETURNING tableoid::regclass::text AS part`, at))[0].part;

  it.each([LEDGER, AUDIT])('%s — 옛 기록 칸 + 2026-10 부터 빈틈없는 월별 칸(실행한 달 +3 까지) + DEFAULT', async (parent) => {
    const list = await names(prisma, parent);
    const expected = [`${parent}_hist`, `${parent}_default`];
    for (let add = 0; month(new Date('2026-10-01'), add).ym <= month(ran, 3).ym; add += 1) expected.push(`${parent}_p${month(new Date('2026-10-01'), add).ym}`);
    expect(list).toEqual(expect.arrayContaining(expected));
    expect(list.filter((name) => !expected.includes(name)).every((name) => name > `${parent}_p${month(ran, 3).ym}`)).toBe(true);
  });

  it('⭐ 행이 가는 칸 — 옛 날짜는 옛 기록 칸, 실행한 달은 그 달 칸, +2년은 DEFAULT · 감사 경계는 UTC 0시', async () => {
    const [now, far] = [month(ran, 0), month(ran, 24)];
    await rolledBack(async (tx) => {
      expect((await ledger(tx, '2026-09-30')).part).toBe(`${LEDGER}_hist`);
      expect((await ledger(tx, '2026-10-01')).part).toBe(`${LEDGER}_p202610`);
      expect((await ledger(tx, now.mid)).part).toBe(`${LEDGER}_p${now.ym}`);
      expect((await ledger(tx, far.mid)).part).toBe(`${LEDGER}_default`);
      expect(await audit(tx, '2026-09-30 23:59:59.999+00')).toBe(`${AUDIT}_hist`);
      expect(await audit(tx, '2026-10-01 00:00:00+00')).toBe(`${AUDIT}_p202610`);
      expect(await audit(tx, '2026-10-01 06:59:59+07')).toBe(`${AUDIT}_hist`);
      expect(await audit(tx, `${now.mid} 12:00+00`)).toBe(`${AUDIT}_p${now.ym}`);
      expect(await audit(tx, `${far.mid} 12:00+00`)).toBe(`${AUDIT}_default`);
    });
  });

  it('함수를 다시 불러도 아무것도 바뀌지 않는다', async () => {
    await rolledBack(async (tx) => {
      for (const parent of [LEDGER, AUDIT]) {
        await ensure(tx, parent, 3);
        const before = await names(tx, parent);
        expect(before).toContain(`${parent}_p${month(new Date(), 3).ym}`);
        expect(await ensure(tx, parent, 3)).toBe(0);
        expect(await names(tx, parent)).toEqual(before);
      }
    });
  });
  it('⛔ DEFAULT 에 행이 있는 달은 오류 없이 건너뛰고 앞뒤 달은 만든다', async () => {
    const [before, busy, after] = [23, 24, 25].map((add) => month(new Date(), add));
    await rolledBack(async (tx) => {
      expect((await ledger(tx, busy.mid)).part).toBe(`${LEDGER}_default`);
      expect(await audit(tx, `${busy.mid} 12:00+00`)).toBe(`${AUDIT}_default`);
      for (const parent of [LEDGER, AUDIT]) {
        expect(await ensure(tx, parent, 25, before.first)).toBe(2);
        const list = await names(tx, parent);
        expect(list).toEqual(expect.arrayContaining([`${parent}_p${before.ym}`, `${parent}_p${after.ym}`]));
        expect(list).not.toContain(`${parent}_p${busy.ym}`);
      }
      // 함수가 만든 칸의 경계도 UTC 0시 — 빈 달의 마지막 1초는 아직 DEFAULT 다.
      const lastSecond = new Date(Date.parse(`${after.first}T00:00:00Z`) - 1000).toISOString();
      expect([await audit(tx, lastSecond), (await ledger(tx, after.first)).part]).toEqual([`${AUDIT}_default`, `${LEDGER}_p${after.ym}`]);
    });
  });
  it('⭐ 거래를 가리키는 FK 셋이 원래 정의 그대로 다시 걸렸다', async () => {
    const rows = await prisma.$queryRawUnsafe<{ conname: string; def: string; convalidated: boolean }[]>(
      `SELECT conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint
        WHERE confrelid = $1::text::regclass AND conparentid = 0 ORDER BY conname`, LEDGER);
    const ref = ' REFERENCES inventory.inventory_transaction(inventory_transaction_id, business_date)';
    expect(rows.map((r) => [r.conname, r.def.replace(ref, ''), r.convalidated])).toEqual([
      ['fk_inventory_transaction_line_header', 'FOREIGN KEY (inventory_transaction_id, business_date)', true],
      ['fk_inventory_transaction_reversal', 'FOREIGN KEY (reversal_of_transaction_id, reversal_of_business_date)', true],
      ['fk_wo_close_adjustment_posting', 'FOREIGN KEY (inventory_transaction_id, posting_business_date)', true]]);
  });

  it('⛔ 없는 거래를 가리키는 줄·취소는 FK 가 막는다 — 있는 거래는 받는다', async () => {
    const line = (tx: Tx, id: bigint, date: string) => tx.$executeRawUnsafe(
      `WITH w AS (INSERT INTO mdm.warehouse (plant_id, business_unit_id, warehouse_code, warehouse_name, warehouse_type_code, management_level_code)
                  SELECT plant_id, business_unit_id, 'E2E-PART', 'E2E', 'MATERIAL', 'LOCATION' FROM mdm.plant WHERE plant_id = $1 RETURNING warehouse_id),
            l AS (INSERT INTO mdm.location (warehouse_id, location_code, location_name) SELECT warehouse_id, 'E2E-PART', 'E2E' FROM w RETURNING location_id),
            i AS (INSERT INTO mdm.item (item_code, item_name, item_type_code, base_uom_id) SELECT 'E2E-PART', 'E2E', 'RAW_MATERIAL', min(uom_id) FROM mdm.uom RETURNING item_id, base_uom_id)
       INSERT INTO inventory.inventory_transaction_line (inventory_transaction_id, business_date, line_no, item_id, qty, uom_id, to_location_id, ownership_type_code)
       SELECT $2, $3::date, 1, i.item_id, 1, i.base_uom_id, l.location_id, 'OWN' FROM i, l`, plantId, id, date);
    const date = month(ran, 0).mid;
    await rolledBack(async (tx) => { const { id } = await ledger(tx, date); await line(tx, id, date); await ledger(tx, date, [id, date]); });
    await expect(rolledBack(async (tx) => { await line(tx, (await ledger(tx, date)).id, '2026-09-15'); }))
      .rejects.toThrow(/fk_inventory_transaction_line_header/);
    await expect(rolledBack(async (tx) => { await ledger(tx, date, [999_999_999n, date]); }))
      .rejects.toThrow(/fk_inventory_transaction_reversal/);
  });
});
