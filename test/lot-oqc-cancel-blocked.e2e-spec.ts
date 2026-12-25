/** 생산 창고 OQC 판정을 지금 취소할 수 있는지 — 스캔 조회가 미리 보이는 이유와 취소가 거절하는 이유는 같다(POP P-04-11 · 사용자 결정 2026-12-25). */
import { randomUUID } from 'node:crypto';

import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('생산 창고 OQC 판정 취소 — 막는 이유 조회 (e2e)', () => {
  let x: LotOqcCancelFixture;
  const refused = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel', 409);

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
  }, 120_000);

  afterAll(() => x.close());

  async function expectBlocked(lot: { lotNo: string }, resultId: number, code: string) {
    expect((await x.look(lot.lotNo)).lastJudgment).toMatchObject({ inspectionResultId: resultId, cancelBlockedCode: code });
    const { body } = await x.f.asTerminal(x.f.http().post(`/api/quality/lot-oqc-inspections/${resultId}:cancel`).set('Idempotency-Key', randomUUID()), x.f.pop).expect(409);
    expect(refused(body)).toBe(true);
    expect(body.code).toBe(code);
    expect((await x.prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(resultId) } })).status_code).toBe('CONFIRMED');
  }

  it('판정 직후에는 취소할 수 있다 · 처음부터 합격한 LOT 은 창고를 옮긴 뒤에도 취소할 수 있지만, 불합격한 LOT 은 옮기면 취소할 수 없다', async () => {
    const accepted = await x.makeLot();
    const ok = await x.judge(accepted.lotId, 'ACCEPTED');
    await x.move(accepted.lotId, 'wh1', 'wh2');
    expect((await x.look(accepted.lotNo)).lastJudgment).toMatchObject({ inspectionResultId: ok.inspectionResultId, cancelBlockedCode: null });

    const rejected = await x.makeLot();
    const bad = await x.judge(rejected.lotId, 'REJECTED');
    expect((await x.look(rejected.lotNo)).lastJudgment.cancelBlockedCode).toBeNull();
    await x.move(rejected.lotId, 'wh1', 'defect');
    await expectBlocked(rejected, bad.inspectionResultId, 'STOCK_MOVED');
  });

  it('출하로 피킹된 LOT · 나눈 LOT · 상태가 바뀐 LOT 의 판정은 취소하지 못한다', async () => {
    const picked = await x.makeLot();
    const first = await x.judge(picked.lotId, 'ACCEPTED');
    const order = await x.f.request([{ allocated: 25 }]);
    await x.prisma.shipment_request_lot.create({ data: {
      shipment_request_line_id: BigInt(order.lineIds[0]), lot_id: BigInt(picked.lotId), picked_qty: 25, uom_id: x.f.ids.uom, status_code: 'PICKED',
    } });
    await expectBlocked(picked, first.inspectionResultId, 'LOT_ALREADY_PICKED');

    const root = await x.makeLot();
    const second = await x.judge(root.lotId, 'ACCEPTED');
    const child = await x.makeLot();
    await x.prisma.lot.update({ where: { lot_id: BigInt(child.lotId) }, data: { parent_lot_id: BigInt(root.lotId), source_type_code: 'LOT_SPLIT', source_id: BigInt(root.lotId) } });
    await x.prisma.lot_relation.create({ data: {
      source_lot_id: BigInt(root.lotId), target_lot_id: BigInt(child.lotId), relation_type_code: 'SPLIT', relation_qty: 5, uom_id: x.f.ids.uom,
      source_event_type_code: 'PRODUCT_LOT_SPLIT', source_event_id: BigInt(root.lotId), allocation_method_code: 'EXACT', trace_accuracy_code: 'EXACT', occurred_at: new Date(),
    } });
    await expectBlocked(root, second.inspectionResultId, 'LOT_SPLIT');
    expect((await x.look(child.lotNo)).lastJudgment).toMatchObject({ lotNo: root.lotNo, cancelBlockedCode: 'LOT_SPLIT' });

    const changed = await x.makeLot();
    const third = await x.judge(changed.lotId, 'ACCEPTED');
    const { version_no: versionNo } = await x.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(changed.lotId) } });
    await x.f.asTerminal(x.f.http().post('/api/quality/lot-holds').set('Idempotency-Key', randomUUID()), x.f.pop).send({
      lots: [{ lotId: changed.lotId, versionNo }], reasonCode: 'FOREIGN_MATTER_SUSPECTED', targetLotStatusCode: 'INSPECTION_PENDING', releaseCondition: '재검',
    }).expect(201);
    await expectBlocked(changed, third.inspectionResultId, 'LOT_STATUS_CHANGED');
  });

  it('부적합 처분이 시작된 불합격 판정은 취소하지 못한다', async () => {
    const lot = await x.makeLot();
    const made = await x.judge(lot.lotId, 'REJECTED');
    const [nc] = await x.nonconformancesOf(lot.lotId);
    await x.f.asSession(x.f.http().post(`/api/quality/nonconformances/${nc.nonconformance_id}/disposition-decisions`)
      .set('Idempotency-Key', randomUUID()).set('If-Match', String(nc.version_no)))
      .send({ dispositionTypeCode: 'REWORK', decisionQty: 10, uomId: Number(x.f.ids.uom), reason: '일부 재작업' }).expect(201);

    await expectBlocked(lot, made.inspectionResultId, 'DISPOSITION_STARTED');
  });

  it('관리웹에서 저장한 판정은 POP 에서 취소할 수 없다', async () => {
    const lot = await x.makeLot();
    const made = await x.judge(lot.lotId, 'ACCEPTED');
    await x.prisma.inspection_result.update({ where: { inspection_result_id: BigInt(made.inspectionResultId) }, data: { terminal_id: null } });
    await expectBlocked(lot, made.inspectionResultId, 'NOT_POP_RESULT');
  });
});
