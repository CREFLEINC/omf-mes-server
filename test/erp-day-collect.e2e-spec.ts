/** ERP 하루 묶음 — 낱개 송신을 모아 전표로 합치기(사용자 결정 2026-12-25). 재고 조정 감소(기타출고)로 본다. */
import { PostingEndpoint } from '../src/core/inventory-posting';
import { OutboundRows } from '../src/integration/erp/outbound-rows';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { ErpDayFixture } from './support/erp-day-fixture';

describe('ERP 하루 묶음 — 모아서 합치기 (e2e)', () => {
  const fx = new ErpDayFixture();
  const { prisma } = fx;
  let night: bigint;
  let day: bigint;
  let warehouse: PostingEndpoint;
  let other: PostingEndpoint;
  let far: PostingEndpoint;
  let item: bigint;
  let second: bigint;
  const collect = (at: string) => fx.collector().collect(new Date(`${at}+07:00`), async () => undefined);
  const added = async (at: string) => {
    const before = (await fx.documents()).length;
    await collect(at);
    return (await fx.documents()).slice(before);
  };

  beforeAll(async () => {
    await fx.setup();
    night = await fx.plant('A', '08:00');
    day = await fx.plant('B');
    warehouse = await fx.warehouse(night, 'W1');
    other = await fx.warehouse(night, 'W2');
    far = await fx.warehouse(day, 'W3');
    item = await fx.item('X', [warehouse, other, far]);
    second = await fx.item('Y', [warehouse]);
  });

  afterAll(() => fx.cleanup());

  it('⭐ 같은 창고 · 사유는 한 장, 품목마다 한 줄로 합치고 날짜는 하루가 시작한 날이다 — 새벽에 한 일도 같은 날이다', async () => {
    const first = await fx.adjust(item, warehouse, 3, '2026-11-05T09:00:00');
    await fx.adjust(item, warehouse, 4, '2026-11-06T02:00:00');
    await fx.adjust(second, warehouse, 5, '2026-11-05T21:00:00');
    await fx.adjust(item, other, 6, '2026-11-05T10:00:00');

    const documents = await added('2026-11-06T12:00:00');

    expect(documents.map(({ sendDate, round, lines }) => ({ sendDate, round, lines }))).toEqual([
      { sendDate: '2026-11-05', round: 1, lines: [['X', 3], ['X', 4], ['Y', 5]] },
      { sendDate: '2026-11-05', round: 1, lines: [['X', 6]] },
    ]);
    expect(documents[0].values).toMatchObject({ SL_CD: `${fx.run}W1`, ERP_MOV_TYPE: 'I90', ISSUE_DT: '2026-11-05 00:00:00', REMARK: expect.stringMatching(/^D.+-\d+ \+2$/) });
    expect(await prisma.integration_message.count({ where: { target_type_code: 'ERP_DAY_DOCUMENT', target_id: { in: documents.map(({ id }) => id) }, status_code: 'PENDING' } })).toBe(2);
    // 낱개는 묶음이 나갈 때까지 대기로 남는다.
    expect((await fx.messageOf(first)).status_code).toBe('PENDING');
    expect(await added('2026-11-06T12:00:10')).toEqual([]);
  });

  it('마감 시각 1초 전에 생긴 건은 그날 묶음에, 마감 시각에 생긴 건은 다음 날 묶음에 든다', async () => {
    await fx.adjust(item, warehouse, 1, '2026-11-08T07:59:59');
    await fx.adjust(item, warehouse, 2, '2026-11-08T08:00:00');

    expect((await added('2026-11-08T12:00:00')).map(({ sendDate, lines }) => [sendDate, lines])).toEqual([['2026-11-07', [['X', 1]]]]);
    expect((await added('2026-11-09T12:00:00')).map(({ sendDate, lines }) => [sendDate, lines])).toEqual([['2026-11-08', [['X', 2]]]]);
  });

  it('⭐ 자정에 닫는 공장도 야간조가 있는 공장이 닫힌 뒤에 함께 묶는다 — 날짜는 자기 달력 날짜다', async () => {
    await fx.adjust(item, far, 1, '2026-11-10T23:59:59');
    await fx.adjust(item, far, 2, '2026-11-11T00:00:00');
    await fx.adjust(item, warehouse, 3, '2026-11-11T02:00:00');

    expect(await added('2026-11-11T07:59:00')).toEqual([]);
    expect((await added('2026-11-11T12:00:00')).map(({ plantId, sendDate, lines }) => [plantId, sendDate, lines])).toEqual([
      [day, '2026-11-10', [['X', 1]]], [night, '2026-11-10', [['X', 3]]],
    ]);
    expect((await added('2026-11-12T12:00:00')).map(({ plantId, sendDate, lines }) => [plantId, sendDate, lines])).toEqual([[day, '2026-11-11', [['X', 2]]]]);
  });

  it('그날 등록하고 취소한 건은 묶지 않고 끝낸다', async () => {
    const made = await fx.adjust(item, warehouse, 9, '2026-11-12T09:00:00');
    const undone = await fx.reverse(made, '2026-11-12T10:00:00');

    expect(await added('2026-11-13T12:00:00')).toEqual([]);
    expect([(await fx.messageOf(made)).status_code, (await fx.messageOf(undone)).status_code]).toEqual(['DONE', 'DONE']);
  });

  it('⭐ 묶은 뒤 취소하면 원래 날짜의 다음 회차에 뺀 양이 든다', async () => {
    await fx.adjust(item, warehouse, 20, '2026-11-14T09:00:00');
    const wrong = await fx.adjust(item, warehouse, 10, '2026-11-14T10:00:00');
    const [first] = await added('2026-11-15T12:00:00');
    await fx.reverse(wrong, '2026-11-15T14:00:00');

    expect(await added('2026-11-16T12:00:00')).toEqual([
      { ...first, id: expect.any(BigInt), round: 2, lines: [['X', -10]] },
    ]);
  });

  it('묶기 전 방식으로 낱개로 보낸 것을 취소하면 묶지 않고 그 행의 취소만 적는다', async () => {
    const sent = await fx.adjust(item, warehouse, 7, '2026-11-17T09:00:00');
    const { integration_message_id: id, interface_code: interfaceCode, target_type_code: targetTypeCode, target_id: targetId, payload } = await fx.messageOf(sent);
    const rows = new OutboundRows(prisma);
    const [row] = await rows.reserve(id, await otherIssueBuilder(prisma).build({ id, interfaceCode, targetTypeCode, targetId, payload }), () => 0);
    const undone = await fx.reverse(sent, '2026-11-17T10:00:00');

    expect(await added('2026-11-18T12:00:00')).toEqual([]);
    expect(await rows.of((await fx.messageOf(undone)).integration_message_id)).toMatchObject([{ relayKey: row.relayKey.replace(/A$/, 'C'), statusCode: 'RESERVED' }]);
  });

  it('⭐ 한 건을 바꾸지 못해도 나머지는 묶이고, 다시 보내면 그 날짜의 다음 회차로 든다', async () => {
    const broken = await fx.adjust(item, warehouse, 8, '2026-11-19T09:00:00');
    await fx.adjust(item, warehouse, 1, '2026-11-19T10:00:00');
    const message = await fx.messageOf(broken);
    await prisma.integration_message.update({ where: { integration_message_id: message.integration_message_id }, data: { target_type_code: 'WORK_ORDER', target_id: 0n } });

    expect((await added('2026-11-20T12:00:00')).map(({ round, lines }) => [round, lines])).toEqual([[1, [['X', 1]]]]);
    const failed = await prisma.integration_message.findUniqueOrThrow({ where: { integration_message_id: message.integration_message_id } });
    expect([failed.status_code, failed.retry_count, failed.last_error_message]).toEqual(['FAILED', 1, expect.any(String)]);

    await prisma.integration_message.update({
      where: { integration_message_id: message.integration_message_id }, data: { target_type_code: message.target_type_code, target_id: message.target_id, status_code: 'PENDING' },
    });
    expect((await added('2026-11-20T12:00:10')).map(({ sendDate, round, lines }) => [sendDate, round, lines])).toEqual([['2026-11-19', 2, [['X', 8]]]]);
  });

  it('⭐ 보내기를 끈 공장은 묶지 않고 그 공장을 적어 두며, 켜면 날짜마다 따로 묶는다', async () => {
    await prisma.erp_plant_setting.create({ data: { plant_id: night, send_enabled: false } });
    const waiting = await fx.adjust(item, warehouse, 1, '2026-11-21T09:00:00');
    await fx.adjust(item, warehouse, 2, '2026-11-22T09:00:00');

    expect(await added('2026-11-23T12:00:00')).toEqual([]);
    expect((await fx.messageOf(waiting)).held_plant_codes).toEqual([`${fx.run}A`]);

    await prisma.erp_plant_setting.update({ where: { plant_id: night }, data: { send_enabled: true } });
    expect((await added('2026-11-23T12:00:10')).map(({ sendDate, lines }) => [sendDate, lines])).toEqual([
      ['2026-11-21', [['X', 1]]], ['2026-11-22', [['X', 2]]],
    ]);
  });
});
