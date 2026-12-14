/**
 * 피처 021 생산 창고 LOT 통째 출고 — 피킹 없는 완료(UNPICKED)의 경합. 미리보기는 잠그지 않고 읽으므로, token 대조를 지난 뒤
 * 잔액 잠금을 기다리는 사이 다른 지시서가 같은 LOT 을 먼저 내 가면 「목록이 바뀜」(409 COMPLETION_CHANGED + 새 목록)이어야 한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLR${randomUUID().slice(0, 6)}`;

describe('생산 창고 LOT 통째 — 피킹 없는 완료의 경합 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  /** LOT 의 잔액 행 전부를 다른 연결에서 `FOR UPDATE` 로 잡는다 — `release` 까지 놓지 않고, 놓기 전에 `change` 를 같은 트랜잭션에서 쓴다. */
  async function holdBalance(lotId: bigint, change?: Prisma.Sql): Promise<{ release: () => void; done: Promise<void> }> {
    let release = (): void => undefined;
    let locked = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const acquired = new Promise<void>((resolve) => (locked = resolve));
    const done = prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT inventory_balance_id FROM inventory.inventory_balance WHERE lot_id = ${lotId} FOR UPDATE`);
      locked();
      await released;
      if (change !== undefined) await tx.$executeRaw(change);
    }, { timeout: 20_000 });
    await acquired;
    return { release, done };
  }

  /** 통째 집기의 잔액 잠금(`lockBalancesByItemLot`)에서 기다리는 연결이 `count` 개가 될 때까지 상태를 본다. */
  async function waitForBalanceWaiters(count: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [row] = await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
           AND query LIKE '%FROM inventory.inventory_balance%ORDER BY inventory_balance_id%FOR UPDATE%'`);
      if (row.n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`잔액 잠금 대기 ${count}개를 관측하지 못했습니다.`);
  }

  const lotNos = (body: { lots: { lotNo: string }[] }) => body.lots.map((lot) => lot.lotNo);
  const issueLines = (orderId: number) => prisma.goods_issue_line.findMany({
    where: { goods_issue: { source_document_type_code: 'PICKING_ORDER', source_document_id: orderId } }, orderBy: { line_no: 'asc' },
  });

  it('같은 LOT 을 다른 지시서가 피킹 없는 완료로 먼저 출고하면 「이 창고 LOT 아님」이 아니라 409 COMPLETION_CHANGED + 새 목록 — 새 token 으로 다시 완료', async () => {
    const s = await fx.scene();
    const b = await fx.lot(s.l1, 'X', 100, '2026-10-02T00:00:00Z');
    const c = await fx.lot(s.l2, 'X', 80, '2026-10-03T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50', 3);
    const theirs = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    const minePreview = (await fx.preview(mine.orderId).expect(200)).body;
    const theirPreview = (await fx.preview(theirs.orderId).expect(200)).body;
    expect([lotNos(minePreview), lotNos(theirPreview)]).toEqual([[b.lotNo, c.lotNo], [b.lotNo]]);

    // B 의 잔액 행을 잡아 두고 다른 지시서 → 이 지시서 순으로 줄 세운다. 둘 다 미리보기·token 대조를 지나 잔액 잠금에서 기다린다.
    const blocker = await holdBalance(b.lotId);
    const theirDone = fx.complete(theirs.orderId, { token: theirPreview.token, confirmUnpicked: true }).then((r) => r);
    await waitForBalanceWaiters(1);
    const mineDone = fx.complete(mine.orderId, { token: minePreview.token, confirmUnpicked: true }).then((r) => r);
    await waitForBalanceWaiters(2);
    blocker.release();
    await blocker.done;

    expect((await theirDone).status).toBe(200);
    const res = await mineDone;
    expect([res.status, res.body.code]).toEqual([409, 'COMPLETION_CHANGED']);
    expect(res.body.message).toBe('출고 목록이 바뀌었습니다. 바뀐 목록을 확인하세요.');
    expect(res.body.preview).toMatchObject({ mode: 'UNPICKED', blockers: [], items: [{ requestedQty: 150, issueQty: 80, shortageQty: 70 }] });
    expect(lotNos(res.body.preview)).toEqual([c.lotNo]);
    expect(res.body.preview.token).not.toBe(minePreview.token);
    // 먼저 집은 것이 없어도(B 가 첫 LOT) 이 지시서에 집은 양이 남지 않는다 — 트랜잭션째 되돌림.
    expect((await fx.lines(mine.orderId)).every((line) => line.picked_qty.toNumber() === 0)).toBe(true);

    await fx.complete(mine.orderId, { token: res.body.preview.token, confirmUnpicked: true }).expect(200);
    expect((await issueLines(mine.orderId)).map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[c.lotId, 80]]);
  });

  it('둘째 LOT 을 다른 지시서가 그사이 집으면(LOT_PICKED_ELSEWHERE) 첫 LOT 집기도 되돌리고 피킹 0건 새 목록으로 409 COMPLETION_CHANGED', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const b = await fx.lot(s.l2, 'X', 100, '2026-10-02T00:00:00Z');
    const c = await fx.lot(s.l1, 'X', 80, '2026-10-03T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50', 3);
    const theirs = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    const minePreview = (await fx.preview(mine.orderId).expect(200)).body;
    expect(lotNos(minePreview)).toEqual([a.lotNo, b.lotNo]);

    // 다른 지시서의 B 집기 → 이 지시서의 완료(A 를 집고 B 에서 기다림) 순으로 줄 세운다.
    const blocker = await holdBalance(b.lotId);
    const theirPick = fx.pickLot(theirs.orderId, b.lotNo).then((r) => r);
    await waitForBalanceWaiters(1);
    const mineDone = fx.complete(mine.orderId, { token: minePreview.token, confirmUnpicked: true }).then((r) => r);
    await waitForBalanceWaiters(2);
    blocker.release();
    await blocker.done;

    expect((await theirPick).status).toBe(200);
    const res = await mineDone;
    expect([res.status, res.body.code]).toEqual([409, 'COMPLETION_CHANGED']);
    expect(res.body.preview).toMatchObject({ mode: 'UNPICKED', blockers: [], items: [{ requestedQty: 150, issueQty: 180 }] });
    expect(lotNos(res.body.preview)).toEqual([a.lotNo, c.lotNo]);
    expect(res.body.preview.token).not.toBe(minePreview.token);
    const [aRow] = await fx.balance(a.lotId);
    expect([aRow.on_hand_qty.toNumber(), aRow.picked_qty.toNumber()]).toEqual([100, 0]);

    await fx.complete(mine.orderId, { token: res.body.preview.token, confirmUnpicked: true }).expect(200);
    expect((await issueLines(mine.orderId)).map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[a.lotId, 100], [c.lotId, 80]]);
  });

  /** 확인한 목록의 LOT 잔액을 잡아 두고 완료를 보낸 뒤, 집기가 잔액 잠금에서 기다리는 동안 `change` 를 써서 커밋한다. */
  async function completeWhileChanged(orderId: number, token: string, lotId: bigint, change: Prisma.Sql) {
    const blocker = await holdBalance(lotId, change);
    const done = fx.complete(orderId, { token, confirmUnpicked: true }).then((r) => r);
    await waitForBalanceWaiters(1);
    blocker.release();
    await blocker.done;
    return done;
  }

  it('확인 뒤 LOT 수량이 늘면(집기는 거절 없이 늘어난 양을 집는다) 409 COMPLETION_CHANGED + 바뀐 수량 — 새 token 으로 다시 완료하면 바뀐 양이 나간다', async () => {
    const s = await fx.scene();
    const b = await fx.lot(s.l1, 'X', 100, '2026-10-02T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50', 3);
    const preview = (await fx.preview(mine.orderId).expect(200)).body;
    expect(preview.lots.map((lot: { lotNo: string; qty: number }) => [lot.lotNo, lot.qty])).toEqual([[b.lotNo, 100]]);

    const res = await completeWhileChanged(mine.orderId, preview.token, b.lotId,
      Prisma.sql`UPDATE inventory.inventory_balance SET on_hand_qty = on_hand_qty + 20 WHERE lot_id = ${b.lotId}`);

    expect([res.status, res.body.code]).toEqual([409, 'COMPLETION_CHANGED']);
    expect(res.body.preview).toMatchObject({ mode: 'UNPICKED', blockers: [], items: [{ requestedQty: 150, issueQty: 120, shortageQty: 30 }] });
    expect(res.body.preview.lots.map((lot: { lotNo: string; qty: number }) => [lot.lotNo, lot.qty])).toEqual([[b.lotNo, 120]]);
    expect(res.body.preview.token).not.toBe(preview.token);
    expect((await fx.lines(mine.orderId)).every((line) => line.picked_qty.toNumber() === 0)).toBe(true);
    expect((await fx.balance(b.lotId)).map((row) => row.picked_qty.toNumber())).toEqual([0]);

    await fx.complete(mine.orderId, { token: res.body.preview.token, confirmUnpicked: true }).expect(200);
    expect((await issueLines(mine.orderId)).map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[b.lotId, 120]]);
  });

  it('확인 뒤 LOT 이 다른 위치로 옮겨지면 409 COMPLETION_CHANGED + 바뀐 위치 — 새 token 으로 다시 완료하면 옮긴 위치에서 나간다', async () => {
    const s = await fx.scene();
    const b = await fx.lot(s.l1, 'X', 100, '2026-10-02T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50', 3);
    const preview = (await fx.preview(mine.orderId).expect(200)).body;
    expect(preview.lots.map((lot: { locationId: number }) => lot.locationId)).toEqual([Number(s.l1.locationId)]);

    const res = await completeWhileChanged(mine.orderId, preview.token, b.lotId,
      Prisma.sql`UPDATE inventory.inventory_balance SET location_id = ${s.l2.locationId} WHERE lot_id = ${b.lotId}`);

    expect([res.status, res.body.code]).toEqual([409, 'COMPLETION_CHANGED']);
    expect(res.body.preview.lots.map((lot: { lotNo: string; locationId: number; qty: number }) => [lot.lotNo, lot.locationId, lot.qty]))
      .toEqual([[b.lotNo, Number(s.l2.locationId), 100]]);
    expect((await fx.lines(mine.orderId)).every((line) => line.picked_qty.toNumber() === 0)).toBe(true);

    await fx.complete(mine.orderId, { token: res.body.preview.token, confirmUnpicked: true }).expect(200);
    expect((await issueLines(mine.orderId)).map((line) => [line.lot_id, line.source_location_id, line.issue_qty.toNumber()])).toEqual([[b.lotId, s.l2.locationId, 100]]);
  });

  it('목록이 그대로인 막힘은 원래 거절 그대로 — 같은 token 의 COMPLETION_CHANGED 를 되풀이하지 않는다(재고 차원 둘 이상 400)', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    // 같은 위치에 품질 상태만 다른 행 — 둘 다 집을 수 있어 통째 집기가 어느 것을 낼지 못 정한다(경합 아님).
    const [row] = await fx.balance(a.lotId);
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: row.legal_entity_id, business_unit_id: row.business_unit_id, plant_id: row.plant_id, warehouse_id: row.warehouse_id,
        location_id: row.location_id, item_id: row.item_id, lot_id: a.lotId, quality_status_code: 'INSPECTION_PENDING',
        inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: 50, uom_id: row.uom_id,
      },
    });
    const mine = await fx.released(s.lineId, 'X50', 3);
    const preview = (await fx.preview(mine.orderId).expect(200)).body;
    expect(lotNos(preview)).toEqual([a.lotNo, a.lotNo]);

    const res = await fx.complete(mine.orderId, { token: preview.token, confirmUnpicked: true }).expect(400);
    expect(res.body.errors[0]).toMatchObject({ code: 'INVALID', message: '재고 차원이 둘 이상이라 어느 것을 낼지 정할 수 없습니다.' });
    expect(await issueLines(mine.orderId)).toEqual([]);
  });
});
