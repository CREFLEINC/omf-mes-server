/**
 * 피처 021 생산 창고 LOT 통째 출고 — 완료·집기 중에 걸린 보류의 경합. 보류 쓰기가 LOT 을 `FOR UPDATE` 로 잡은 채 커밋하기 전에
 * 완료가 들어오면, 완료는 그 커밋을 기다린 뒤 걸린 보류로 판정해야 한다(PICKED 409 LOT_HELD · UNPICKED 409 COMPLETION_CHANGED).
 * 보류는 SQL 로 흉내 낸다 — 보류 API 의 트랜잭션을 「LOT 을 잡은 뒤 커밋 전」에 멈춰 둘 수 없어 순서를 정해 줄 수 없다.
 * 흉내는 보류 쓰기와 같은 순서(LOT `FOR UPDATE` → 보류 INSERT → LOT 상태 전이)다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLH${randomUUID().slice(0, 6)}`;

describe('생산 창고 LOT 통째 — 완료·집기 중 걸린 보류 (e2e)', () => {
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

  /** 다른 연결에서 LOT 을 `FOR UPDATE` 로 잡고 보류를 쓴다 — `commit` 까지 커밋하지 않는다. */
  async function holdingLot(lotId: bigint): Promise<{ commit: () => Promise<void> }> {
    let release = (): void => undefined;
    let ready = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const written = new Promise<void>((resolve) => (ready = resolve));
    const done = prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR UPDATE`);
      await tx.lot_hold.create({ data: { lot_id: lotId, reason_code: 'OTHER', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.user } });
      await tx.$executeRaw(Prisma.sql`UPDATE trace.lot SET status_code = 'INSPECTION_PENDING' WHERE lot_id = ${lotId}`);
      ready();
      await released;
    }, { timeout: 20_000 });
    await written;
    return { commit: async () => { release(); await done; } };
  }

  /** 잠금을 기다리는 연결이 `count` 개가 될 때까지 본다. */
  async function waitForLockWaiters(count: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [row] = await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
      if (row.n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`잠금 대기 ${count}개를 관측하지 못했습니다.`);
  }

  /** 보류 쓰기가 LOT 을 잡은 채 `send` 를 보내고, 그것이 잠금에서 기다리면 보류를 커밋한다. */
  async function whileHolding<T>(lotId: bigint, send: () => Promise<T>): Promise<T> {
    const hold = await holdingLot(lotId);
    const sent = send();
    await waitForLockWaiters(1);
    await hold.commit();
    return sent;
  }

  const lotNos = (body: { lots: { lotNo: string }[] }) => body.lots.map((lot) => lot.lotNo);
  const issueLines = (orderId: number) => prisma.goods_issue_line.findMany({
    where: { goods_issue: { source_document_type_code: 'PICKING_ORDER', source_document_id: orderId } }, orderBy: { line_no: 'asc' },
  });

  it('PICKED — 확인 뒤 집은 LOT 에 보류가 걸리면 「정상이 아닌 LOT」 400 이 아니라 409 LOT_HELD + blockers — 출고 0건 · 집은 양 그대로', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50');
    await fx.pickLot(mine.orderId, a.lotNo).expect(200);
    const preview = (await fx.preview(mine.orderId).expect(200)).body;
    expect([preview.mode, preview.blockers]).toEqual(['PICKED', []]);

    const res = await whileHolding(a.lotId, () => fx.complete(mine.orderId, { token: preview.token }).then((r) => r));

    expect([res.status, res.body.code]).toEqual([409, 'LOT_HELD']);
    expect(res.body.blockers).toEqual([{ code: 'LOT_HELD', lotNo: a.lotNo, reasonCode: 'OTHER' }]);
    expect(await issueLines(mine.orderId)).toEqual([]);
    expect((await fx.lines(mine.orderId)).filter((line) => line.picked_qty.gt(0)).map((line) => [line.lot_id, line.picked_qty.toNumber()])).toEqual([[a.lotId, 100]]);
    const [row] = await fx.balance(a.lotId);
    expect([row.on_hand_qty.toNumber(), row.picked_qty.toNumber()]).toEqual([100, 100]);
  });

  it('UNPICKED — 확인 뒤 목록의 LOT 에 보류가 걸리면 409 COMPLETION_CHANGED + 그 LOT 을 뺀 새 목록 — 새 token 으로 다시 완료', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const b = await fx.lot(s.l2, 'X', 100, '2026-10-02T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50', 3);
    const preview = (await fx.preview(mine.orderId).expect(200)).body;
    expect([preview.mode, lotNos(preview)]).toEqual(['UNPICKED', [a.lotNo, b.lotNo]]);

    const res = await whileHolding(a.lotId, () => fx.complete(mine.orderId, { token: preview.token, confirmUnpicked: true }).then((r) => r));

    expect([res.status, res.body.code]).toEqual([409, 'COMPLETION_CHANGED']);
    expect(res.body.preview).toMatchObject({ mode: 'UNPICKED', blockers: [], items: [{ requestedQty: 150, issueQty: 100, shortageQty: 50 }] });
    expect(lotNos(res.body.preview)).toEqual([b.lotNo]);
    expect((await fx.lines(mine.orderId)).every((line) => line.picked_qty.toNumber() === 0)).toBe(true);

    await fx.complete(mine.orderId, { token: res.body.preview.token, confirmUnpicked: true }).expect(200);
    expect((await issueLines(mine.orderId)).map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[b.lotId, 100]]);
  });

  it(':pick-lot — 집는 사이 그 LOT 에 보류가 걸리면 집지 않고 409 LOT_NOT_PICKABLE(HELD)', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50');

    const res = await whileHolding(a.lotId, () => fx.pickLot(mine.orderId, a.lotNo).then((r) => r));

    expect([res.status, res.body.code, res.body.meta]).toEqual([409, 'LOT_NOT_PICKABLE', { reasonCode: 'HELD' }]);
    expect((await fx.lines(mine.orderId)).every((line) => line.picked_qty.toNumber() === 0)).toBe(true);
    expect((await fx.balance(a.lotId)).map((row) => row.picked_qty.toNumber())).toEqual([0]);
  });
});
