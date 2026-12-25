/** 불량을 빼고 채워도 라벨을 새로 뽑지 않는다(POP P-04-11 · 사용자 결정 2026-12-26) — 발행 기록 · 라벨 수량 · 불량 LOT 라벨 따로 뽑기. */
import { randomUUID } from 'node:crypto';

import { productionLotLabelQty } from '../src/app/document-issue/production-lot-label-qty';
import { acceptLotOqc } from './support/accepted-lot-oqc';
import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { SS_PREFIX } from './support/shipment-simplified-fixture';
import { ensureSystemProcess } from './support/system-process';

describe('생산 창고 OQC 빼기 · 채우기 라벨 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let defectCodeId: number;

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LBL-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LBL-${suffix}`, defect_name: `라벨 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
    // 단말은 여러 묶음이 같이 쓴다 — 앞 묶음이 켜 둔 라벨 공정을 끈다.
    await x.prisma.terminal_process.updateMany({ where: { terminal_id: x.f.pop.terminalId }, data: { can_print_label: false } });
  }, 120_000);
  afterAll(() => x.close());

  /** 25개 LOT 에서 불량 5개를 빼고 다른 LOT 의 제품 1개만 채운다. */
  async function removed() {
    const [lot, donor] = [await x.makeLot(), await x.makeLot()];
    await acceptLotOqc(x.prisma, donor.lotId);
    const made = await x.judge(lot.lotId, 'ACCEPTED', {
      removedQty: 5, businessDate: '2026-12-24', defects: [{ defectCodeId, defectQty: 5 }], refills: [{ sourceLotId: donor.lotId, qty: 1 }],
    }) as unknown as { inspectionResultId: number; defectLot: { lotId: number }; labels: unknown[] };
    return { made, ids: [lot.lotId, donor.lotId, made.defectLot.lotId].map(BigInt) };
  }

  it('라벨 공정이 없는 단말도 빼고 채우고 취소한다 — 발행 기록은 남지 않고, 나중에 뽑을 라벨의 수량은 지금 수량을 따른다', async () => {
    const { made, ids } = await removed();
    const labelQty = async () => {
      const qty = await productionLotLabelQty(x.prisma, ids);
      return ids.map((id) => Number(qty.get(id)));
    };
    expect([made.labels, await labelQty()]).toEqual([[], [21, 24, 5]]);

    const { body } = await x.f.asTerminal(
      x.f.http().post(`/api/quality/lot-oqc-inspections/${made.inspectionResultId}:cancel`).set('Idempotency-Key', randomUUID()), x.f.pop,
    ).expect(200);
    expect([body.labels, (await labelQty()).slice(0, 2)]).toEqual([[], [25, 25]]);
    expect(await x.prisma.document_issue_log.count({ where: { lot_id: { in: ids } } })).toBe(0);
  });

  it('불량 LOT 의 라벨은 라벨 공정이 있는 단말에서 따로 뽑는다 — 처음 뽑는 것이라 사유가 없어도 된다', async () => {
    const { made } = await removed();
    const print = () => x.f.asTerminal(x.f.http().post('/api/app/document-issues').set('Idempotency-Key', randomUUID()), x.f.pop)
      .send({ documentTypeCode: 'PRODUCTION_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: made.defectLot.lotId }] });
    await print().expect(403);

    // LOT 을 만든 공정이 아니어도 된다.
    const key = { terminal_id: x.f.pop.terminalId, process_id: await ensureSystemProcess(x.prisma, x.f.ids.plant, 'OQC') };
    await x.prisma.terminal_process.upsert({ where: { terminal_id_process_id: key }, create: { ...key, can_print_label: true }, update: { can_print_label: true } });
    try {
      expect((await print().expect(201)).body.items).toMatchObject([{ issueSeq: 1 }]);
    } finally {
      await x.prisma.terminal_process.update({ where: { terminal_id_process_id: key }, data: { can_print_label: false } });
    }
  });
});
