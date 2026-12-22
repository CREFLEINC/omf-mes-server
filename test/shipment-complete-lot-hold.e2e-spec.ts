/**
 * 출하 완료(피처 010 `:complete`) — 피킹 뒤 품질 보류·불량이 된 LOT 은 내보내지 않는다(사용자 결정 2026-12-14 Q1·Q2).
 * 막힘은 409 `COMPLETION_BLOCKED` 의 `LOT_ON_HOLD`(lotNo)이고, 품질팀 해제나 PDA [빼기](기타 + 글)로만 푼다.
 * 보류는 실제 보류 등록 경로(`LotHoldWriteService`)로 건다. 바탕은 `support/shipment-simplified-fixture.ts`.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { LotHoldWriteService } from '../src/quality/lot-hold/lot-hold-write.service';
import { MadeRequest, ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';

type Lot = { lotId: number; lotNo: string };

// 이 스위트의 LOT 은 「OQC 합격 LOT 만 피킹」(omf-all-around#518) 전에 피킹된 것이다 — 그 뒤의 출하 OQC·교체·빼기·완료를 본다.
// 관문은 `lot-oqc-shipment` e2e 가 켜 둔 채 확인한다.
jest.mock('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate', () => ({
  ...jest.requireActual<object>('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate'),
  assertLotOqcBeforePick: () => Promise.resolve(),
}));

describe('출하 완료 — 피킹 뒤 품질 보류·불량 LOT 막기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let holds: LotHoldWriteService;
  let f: ShipmentSimplifiedFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    holds = app.get(LotHoldWriteService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 피킹까지 — 검사 필요(품목 A)면 OQC 합격까지 넣는다. */
  async function picked(item: 'A' | 'B'): Promise<{ made: MadeRequest; lot: Lot }> {
    const made = await f.request([{ item, allocated: 30 }]);
    const lot = await f.lot({ item, balances: [{ warehouse: 'wh1', qty: 30 }] });
    await f.pickLot(made, 0, { lotId: lot.lotId }).expect(200);
    if (item === 'A') await f.oqcResult(made.oqcRequestIds.A, { matchedLotIds: [lot.lotId], overallJudgmentCode: 'ACCEPTED' }).expect(201);
    return { made, lot };
  }

  /** 품질팀 보류 등록 — 의심(C10 · 검사 대기) 또는 클레임(C9 · 불량). */
  async function hold(lot: Lot, kind: 'SUSPECT' | 'CLAIM'): Promise<number> {
    const { version_no } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) }, select: { version_no: true } });
    const [view] = await holds.create(kind === 'SUSPECT'
      ? { lots: [{ lotId: lot.lotId, versionNo: version_no }], reasonCode: 'FOREIGN_MATTER_SUSPECTED', targetLotStatusCode: 'INSPECTION_PENDING', releaseCondition: '재검사 후 판정' }
      : { lots: [{ lotId: lot.lotId, versionNo: version_no }], reasonCode: 'CLAIM_RECALL', targetLotStatusCode: 'DEFECTIVE' },
    { appUserId: Number(f.ids.userId) });
    return view.lotHoldId;
  }

  /** 원장·LOT·보류의 지금 모습 — 막힌 완료가 아무것도 바꾸지 않았는지 대조한다. */
  async function snapshot(made: MadeRequest, lot: Lot) {
    const lotId = BigInt(lot.lotId);
    const [balances, row, openHolds, events, shipments] = await Promise.all([
      prisma.inventory_balance.findMany({ where: { lot_id: lotId }, orderBy: { inventory_balance_id: 'asc' } }),
      prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } }),
      prisma.lot_hold.count({ where: { lot_id: lotId, released_at: null } }),
      prisma.lot_status_event.findMany({ where: { lot_id: lotId }, orderBy: { lot_status_event_id: 'asc' } }),
      prisma.shipment.count({ where: { shipment_request_id: BigInt(made.requestId) } }),
    ]);
    const [ledgerLines, issued] = await Promise.all([
      prisma.inventory_transaction_line.count({ where: { lot_id: lotId } }),
      prisma.goods_issue_line.count({ where: { lot_id: lotId } }),
    ]);
    return {
      balances: balances.map((b) => [Number(b.on_hand_qty), Number(b.picked_qty)]),
      lotStatus: row.status_code, openHolds, transitions: events.map((e) => e.transition_code), shipments, ledgerLines, issued,
    };
  }

  const readyIds = async (): Promise<number[]> => {
    const response = await f.asTerminal(f.http().get('/api/logistics/shipment-requests')
      .query({ shipDateFrom: '2026-11-18', shipDateTo: '2026-11-18', size: 100, q: `SSE2E-${f.run}`, completionReadyOnly: true }), f.pop).expect(200);
    return (response.body.items as { shipmentRequestId: number }[]).map((item) => item.shipmentRequestId);
  };

  async function expectBlocked(made: MadeRequest, lot: Lot): Promise<void> {
    const before = await snapshot(made, lot);
    const blocked = await f.complete(made).expect(409);
    expect(blocked.body.code).toBe('COMPLETION_BLOCKED');
    expect(blocked.body.blockers).toEqual([{ code: 'LOT_ON_HOLD', lotNo: lot.lotNo }]);
    expect(await snapshot(made, lot)).toEqual(before);
    expect((await f.lookup(`SHPREQ:${made.requestNo}`).expect(200)).body.blockers).toEqual(blocked.body.blockers);
    expect(await readyIds()).not.toContain(made.requestId);
  }

  it('A 검사 필요 · OQC 합격 뒤 의심 보류 — 409 LOT_ON_HOLD 이고 LOT 이 정상으로 되돌아가지 않는다 · 품질팀이 해제하면 완료된다', async () => {
    const { made, lot } = await picked('A');
    expect(await readyIds()).toContain(made.requestId);
    const lotHoldId = await hold(lot, 'SUSPECT');

    await expectBlocked(made, lot);
    expect(await snapshot(made, lot)).toMatchObject({ lotStatus: 'INSPECTION_PENDING', openHolds: 1, transitions: ['C10'] });

    const { version_no } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) }, select: { version_no: true } });
    await holds.release(lotHoldId, version_no, { targetLotStatusCode: 'NORMAL', releaseReasonCode: 'RETEST_PASS' }, Number(f.ids.userId));
    expect(await readyIds()).toContain(made.requestId);
    await f.complete(made).expect(200);
    expect(await snapshot(made, lot)).toMatchObject({ lotStatus: 'NORMAL', openHolds: 0, transitions: ['C10', 'C7', 'C4'], balances: [[0, 0]] });
  });

  it('B 검사 불필요 · 클레임 보류(불량) — 409 LOT_ON_HOLD · PDA [빼기](기타 + 글) 뒤 다른 LOT 으로 완료되고 불량 LOT 은 나가지 않는다', async () => {
    const { made, lot } = await picked('B');
    await hold(lot, 'CLAIM');

    await expectBlocked(made, lot);
    expect(await snapshot(made, lot)).toMatchObject({ lotStatus: 'DEFECTIVE', openHolds: 1, balances: [[30, 30]] });

    const [row] = await f.lotsOf(made);
    await f.unpickLot(row.shipmentRequestLotId, { reasonCode: 'OTHER', reasonText: '클레임 보류 LOT' }).expect(200);
    const fresh = await f.lot({ item: 'B', balances: [{ warehouse: 'wh1', qty: 30 }] });
    await f.pickLot(made, 0, { lotId: fresh.lotId }).expect(200);
    expect(await readyIds()).toContain(made.requestId);
    await f.complete(made).expect(200);
    expect(await snapshot(made, lot)).toMatchObject({ lotStatus: 'DEFECTIVE', openHolds: 1, balances: [[30, 0]], issued: 0 });
  });

  it('C 검사 필요 · OQC 합격 뒤 클레임 — 409 LOT_ON_HOLD · [빼기] 뒤 새 LOT 을 합격시키면 완료된다', async () => {
    const { made, lot } = await picked('A');
    await hold(lot, 'CLAIM');

    await expectBlocked(made, lot);
    expect(await snapshot(made, lot)).toMatchObject({ lotStatus: 'DEFECTIVE', openHolds: 1, transitions: ['C9'] });

    const [row] = await f.lotsOf(made);
    await f.unpickLot(row.shipmentRequestLotId, { reasonCode: 'OTHER', reasonText: '클레임 보류 LOT' }).expect(200);
    const fresh = await f.lot({ balances: [{ warehouse: 'wh1', qty: 30 }] });
    await f.pickLot(made, 0, { lotId: fresh.lotId }).expect(200);
    await f.oqcResult(made.oqcRequestIds.A, { matchedLotIds: [fresh.lotId], overallJudgmentCode: 'ACCEPTED' }).expect(201);
    await f.complete(made).expect(200);
    expect(await snapshot(made, lot)).toMatchObject({ lotStatus: 'DEFECTIVE', transitions: ['C9'], issued: 0 });
  });

  it('경합 — 완료가 LOT 잠금을 기다리는 사이 다른 연결이 보류를 걸고 커밋하면 409 LOT_ON_HOLD 이고 LOT 이 검사 대기로 남는다', async () => {
    const { made, lot } = await picked('A');
    const lotId = BigInt(lot.lotId);
    let release = (): void => undefined;
    let locked = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const acquired = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR UPDATE`);
      await tx.$executeRaw(Prisma.sql`UPDATE trace.lot SET status_code = 'INSPECTION_PENDING' WHERE lot_id = ${lotId}`);
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO trace.lot_hold (lot_id, reason_code, status_code, held_by, held_at, target_lot_status_code)
        VALUES (${lotId}, 'FOREIGN_MATTER_SUSPECTED', 'HELD', ${f.ids.userId}, now(), 'INSPECTION_PENDING')`);
      locked();
      await released;
    }, { timeout: 20_000 });
    await acquired;

    const done = f.complete(made).then((response) => response);
    await waitForLotLockWaiter();
    release();
    await holder;

    const response = await done;
    expect([response.status, response.body.code, response.body.blockers]).toEqual([409, 'COMPLETION_BLOCKED', [{ code: 'LOT_ON_HOLD', lotNo: lot.lotNo }]]);
    expect(await snapshot(made, lot)).toMatchObject({ lotStatus: 'INSPECTION_PENDING', openHolds: 1, transitions: [], shipments: 0, balances: [[30, 30]] });
  });

  /**
   * 잠금에서 기다리는 연결이 보일 때까지 본다. 질의로 좁히지 않는다 — LOT 잠금이 없으면 완료는 원장 INSERT 의 FK 검사(KEY SHARE)에서
   * 기다리고, 그 뒤 C4 가 검사 대기 LOT 을 정상으로 되돌려 200 이 된다(일꾼마다 복사 DB 라 다른 대기자는 없다).
   */
  async function waitForLotLockWaiter(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [row] = await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
      if (row.n >= 1) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('잠금 대기를 관측하지 못했습니다.');
  }
});
