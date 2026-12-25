/** 뺀 불량 · 채운 제품 · 불량을 뺄 자리를 스캔 조회와 검사 실적에서 다시 읽기(POP P-04-11 · 사용자 결정 2026-12-25). */
import { randomUUID } from 'node:crypto';

import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('생산 창고 OQC 빼기와 채우기 다시 읽기 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let defectCodeId: number;
  const listed = contractValidator('quality-03품질.json', 'GET /quality/inspection-results');

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LRB-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LRB-${suffix}`, defect_name: `다시 읽기 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
  }, 120_000);
  afterAll(() => x.close());

  const results = async (lotId: number, query: object = {}) => {
    const { body } = await x.f.asSession(x.f.http().get('/api/quality/inspection-results').query({ lotId, ...query })).expect(200);
    expect(listed(body)).toBe(true);
    return body.items;
  };

  it('판정한 LOT 에는 뺀 불량과 가져온 제품이, 제품을 준 LOT 에는 받은 LOT 이 보인다 — 취소하면 스캔에서는 사라지고 실적에는 남는다', async () => {
    const [lot, giver] = [await x.makeLot(), await x.makeLot()];
    await x.prisma.inventory_balance.create({ data: {
      ...(await x.prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: BigInt(giver.lotId) }, omit: { inventory_balance_id: true, available_qty: true } })),
      location_id: x.f.ids.loc1b, on_hand_qty: 10,
    } });
    await x.judge(giver.lotId, 'ACCEPTED');
    const made = await x.judge(lot.lotId, 'ACCEPTED', {
      removedQty: 5, businessDate: '2026-12-25', defects: [{ defectCodeId, defectQty: 5 }],
      refills: [{ sourceLotId: giver.lotId, sourceLocationId: Number(x.f.ids.loc1a), qty: 1 }, { sourceLotId: giver.lotId, sourceLocationId: Number(x.f.ids.loc1b), qty: 2 }],
    }) as unknown as { inspectionResultId: number; defectLot: { lotId: number; lotNo: string } };
    const removed = {
      removedQty: 5, defectLot: { lotId: made.defectLot.lotId, lotNo: made.defectLot.lotNo, qty: 5 },
      refills: [{ sourceLotId: giver.lotId, sourceLotNo: giver.lotNo, qty: 3 }],
    };
    const none = { removedQty: 0, defectLot: null, refills: [] };

    expect((await x.look(lot.lotNo)).lastJudgment).toMatchObject({ ...removed, givenTo: [] });
    expect((await x.look(giver.lotNo)).lastJudgment).toMatchObject({ ...none, givenTo: [{ lotId: lot.lotId, lotNo: lot.lotNo, qty: 3 }], cancelBlockedCode: 'REFILL_GIVEN' });
    expect([await results(lot.lotId), await results(giver.lotId)]).toMatchObject([[removed], [none]]);

    await x.f.asTerminal(x.f.http().post(`/api/quality/lot-oqc-inspections/${made.inspectionResultId}:cancel`).set('Idempotency-Key', randomUUID()), x.f.pop).expect(200);
    expect((await x.look(giver.lotNo)).lastJudgment).toMatchObject({ givenTo: [], cancelBlockedCode: null });
    expect((await x.look(lot.lotNo)).lastJudgment).toBeNull();
    expect(await results(lot.lotId, { statusCode: 'CANCELLED' })).toMatchObject([removed]);
  });

  it('제품을 준 뒤에 다시 판정한 LOT 은 받은 LOT 을 보이지 않는다 — 그 판정은 취소할 수 있다', async () => {
    const [lot, giver] = [await x.makeLot(), await x.makeLot()];
    await x.judge(giver.lotId, 'ACCEPTED');
    await x.judge(lot.lotId, 'ACCEPTED', {
      removedQty: 1, businessDate: '2026-12-25', defects: [{ defectCodeId, defectQty: 1 }], refills: [{ sourceLotId: giver.lotId, qty: 1 }],
    });
    await x.judge(giver.lotId, 'ACCEPTED');
    expect((await x.look(giver.lotNo)).lastJudgment).toMatchObject({ round: 2, givenTo: [], cancelBlockedCode: null });
  });

  it('불량을 뺄 자리와 뺄 수 없는 이유를 낸다 — 뺄 수 없어도 판정은 할 수 있다', async () => {
    const lot = await x.makeLot();
    expect(await x.look(lot.lotNo)).toMatchObject({
      blockedCode: null, removalBlockedCode: null, removalLocations: [{ locationId: Number(x.f.ids.loc1a), warehouseId: Number(x.f.ids.wh1), availableQty: 25 }],
    });
    const at = { terminal_id: x.f.pop.terminalId, can_print_label: true };
    const labelled = await x.prisma.terminal_process.findMany({ where: at, select: { process_id: true } });
    await x.prisma.terminal_process.updateMany({ where: at, data: { can_print_label: false } });
    try {
      expect(await x.look(lot.lotNo)).toMatchObject({ blockedCode: null, removalBlockedCode: 'LABEL_NOT_ALLOWED', removalLocations: [] });
    } finally {
      await x.prisma.terminal_process.updateMany({ where: { terminal_id: x.f.pop.terminalId, process_id: { in: labelled.map((row) => row.process_id) } }, data: { can_print_label: true } });
    }
  });
});
