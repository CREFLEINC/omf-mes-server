/** ERP 하루 묶음 — 어느 낱개 송신을 묶을 차례인가(사용자 결정 2026-12-25). */
import { PostingEndpoint } from '../src/core/inventory-posting';
import { IF_MAT_MOVE, IF_OTHER_ISSUE } from '../src/core/outbox';
import { dueSources } from '../src/integration/erp/day/day-sources';
import { plantDays } from '../src/integration/erp/day/plant-days';
import { OutboundRows } from '../src/integration/erp/outbound-rows';
import { OTHER_ISSUE } from '../src/integration/erp/rcv-tables';
import { ErpDayFixture } from './support/erp-day-fixture';

describe('ERP 하루 묶음 — 묶을 차례 (e2e)', () => {
  const fx = new ErpDayFixture();
  const { prisma } = fx;
  let near: PostingEndpoint;
  let far: PostingEndpoint;
  let item: bigint;
  const due = async (at: string, codes = [IF_OTHER_ISSUE]) => {
    const sources = await dueSources(prisma, codes, await plantDays(prisma, new Date(`${at}+07:00`)));
    return sources.filter((source) => source.plantId !== null && fx.plants.includes(source.plantId)).map((source) => source.targetId);
  };

  beforeAll(async () => {
    await fx.setup();
    near = await fx.warehouse(await fx.plant('A', '08:00'), 'W1');
    far = await fx.warehouse(await fx.plant('B'), 'W2');
    item = await fx.item('X', [near, far]);
  });

  afterAll(() => fx.cleanup());

  it('⭐ 공장마다 자기 하루가 닫힌 것만, 생긴 순서로 — 모든 공장이 닫힌 뒤에 함께 나온다', async () => {
    const yesterday = await fx.adjust(item, near, 1, '2026-10-06T07:59:59');
    const today = await fx.adjust(item, near, 1, '2026-10-06T08:00:00');
    const midnight = await fx.adjust(item, far, 1, '2026-10-05T23:59:59');
    const after = await fx.adjust(item, far, 1, '2026-10-06T00:00:00');

    expect(await due('2026-10-06T07:59:00')).toEqual([]);
    expect(await due('2026-10-06T12:00:00')).toEqual([yesterday, midnight]);
    expect(await due('2026-10-07T12:00:00')).toEqual([yesterday, today, midnight, after]);
    expect(await due('2026-10-07T12:00:00', [IF_MAT_MOVE])).toEqual([]);
  });

  it('묶기 전 방식으로 이미 ERP 행을 적은 것과 대기가 아닌 것은 묶지 않는다', async () => {
    const reserved = await fx.adjust(item, near, 1, '2026-10-08T09:00:00');
    const failed = await fx.adjust(item, near, 1, '2026-10-08T09:00:00');
    const { integration_message_id: id } = await fx.messageOf(reserved);
    await new OutboundRows(prisma).reserve(id, [{ table: OTHER_ISSUE, values: { PLANT_CD: fx.run, OTHRER_ISSUE_NO: '1', ITEM_CD: 'X' } }], () => 0);
    await prisma.integration_message.updateMany({ where: { target_id: failed, target_type_code: 'INVENTORY_TRANSACTION' }, data: { status_code: 'FAILED' } });

    const sources = await due('2026-10-09T12:00:00');
    expect(sources).not.toContain(reserved);
    expect(sources).not.toContain(failed);
  });
});
