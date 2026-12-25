/** ERP 하루 묶음 — 창고 이동(사용자 결정 2026-12-25). 같은 날 같은 두 창고 사이 이동은 한 장이고, 거쳐 간 차례대로 소모보다 먼저 나간다. */
import { PostingEndpoint } from '../src/core/inventory-posting';
import { dayDocumentNo } from '../src/integration/erp/day/day-document';
import { matMoveBuilder } from '../src/integration/erp/send/mat-move.send';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { ErpDayFixture } from './support/erp-day-fixture';

const NIGHT_END = '08:00';

describe('ERP 하루 묶음 — 창고 이동 (e2e)', () => {
  const fx = new ErpDayFixture();
  let material: PostingEndpoint;
  let production: PostingEndpoint;
  let other: PostingEndpoint;
  let resin: bigint;
  let sprue: bigint;
  const builders = () => [matMoveBuilder(fx.prisma), otherIssueBuilder(fx.prisma)];
  const move = async (item: bigint, from: PostingEndpoint, to: PostingEndpoint, qty: number, at: string) => {
    const ledgerId = await fx.post('STOCK_TRANSFER', item, { from, to }, qty);
    await fx.madeAt(ledgerId, at);
    return ledgerId;
  };
  const code = (values: Record<string, unknown>, column: string) => String(values[column]).slice(fx.run.length);

  beforeAll(async () => {
    await fx.setup();
    const plant = await fx.plant('A', NIGHT_END);
    material = await fx.warehouse(plant, 'MAT');
    production = await fx.warehouse(plant, 'PROD', 'PRODUCTION');
    other = await fx.warehouse(plant, 'ETC', 'PRODUCT');
    resin = await fx.item('RESIN', [material, production]);
    sprue = await fx.item('SPRUE', [material]);
  });

  afterAll(() => fx.cleanup());

  it('⭐ 여러 번 옮겨도 창고 · 방향마다 한 장이고, 자재 → 생산 → 다른 창고 차례로 나간 뒤 소모가 나간다', async () => {
    await fx.adjust(resin, production, 7, '2026-10-05T09:00:00');
    await move(resin, production, other, 3, '2026-10-05T10:00:00');
    await move(resin, material, production, 10, '2026-10-05T11:00:00');
    await move(sprue, material, production, 4, '2026-10-05T14:00:00');
    await move(sprue, material, other, 2, '2026-10-05T15:00:00');
    await move(resin, material, production, 5, '2026-10-06T07:00:00');

    await fx.collector(builders()).collect(new Date('2026-10-07T09:00:00+07:00'), async () => undefined);

    const [toProduction, onward, aside, issue, ...rest] = await fx.documents();
    expect(rest).toEqual([]);
    expect([toProduction, onward, aside].map(({ sendDate, values, lines }) => [
      sendDate, code(values, 'FROM_SL_CD'), code(values, 'TO_SL_CD'), values.ERP_MOV_TYPE, values.MOVE_DT, lines,
    ])).toEqual([
      ['2026-10-05', 'MAT', 'PROD', 'T02', '2026-10-05 00:00:00', [['RESIN', 10], ['SPRUE', 4], ['RESIN', 5]]],
      ['2026-10-05', 'PROD', 'ETC', 'T01', '2026-10-05 00:00:00', [['RESIN', 3]]],
      ['2026-10-05', 'MAT', 'ETC', 'T01', '2026-10-05 00:00:00', [['SPRUE', 2]]],
    ]);
    expect(code(issue.values, 'SL_CD')).toBe('PROD');
  });

  it('⭐ 보낸 뒤 취소한 이동은 그 날짜의 앞 행을 지우고 남은 합계를 다시 보낸다 — 다른 품목 행은 그대로 둔다', async () => {
    const ledgerId = await move(resin, material, production, 6, '2026-10-08T09:00:00');
    await move(resin, material, production, 2, '2026-10-08T10:00:00');
    await move(sprue, material, production, 1, '2026-10-08T11:00:00');
    const runner = fx.runner(builders());
    await runner.tick(new Date('2026-10-09T09:00:00+07:00'));
    const first = (await fx.documents()).filter((document) => document.sendDate === '2026-10-08');
    fx.relay.sent.length = 0;

    await fx.reverse(ledgerId, '2026-10-09T10:00:00');
    await runner.tick(new Date('2026-10-10T09:00:00+07:00'));

    const second = (await fx.documents()).filter((document) => document.sendDate === '2026-10-08').slice(first.length);
    expect(fx.relay.sent.map(({ values }) => [values.CREATE_TYPE, values.MAT_MOVE_NO, code(values, 'ITEM_CD'), values.MOVE_QTY, values.MOVE_DT])).toEqual([
      ['C', dayDocumentNo(first[0].id), 'RESIN', '8', '2026-10-08 00:00:00'],
      ['A', dayDocumentNo(second[0].id), 'RESIN', '2', '2026-10-08 00:00:00'],
    ]);
  });
});
