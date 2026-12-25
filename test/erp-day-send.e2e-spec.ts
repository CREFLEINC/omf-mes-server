/** ERP 하루 묶음 — 실행기가 묶어서 보내기까지(사용자 결정 2026-12-25). 로컬 DB + 가짜 중계 DB. */
import * as mssql from 'mssql';

import { PostingEndpoint } from '../src/core/inventory-posting';
import { IF_OTHER_ISSUE } from '../src/core/outbox';
import { ErpSendRunner } from '../src/integration/erp/erp-send.runner';
import { OutboundRows } from '../src/integration/erp/outbound-rows';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { daySources } from '../src/integration/message/day-sources';
import { SendContentService } from '../src/integration/message/send-content.service';
import { ErpDayFixture } from './support/erp-day-fixture';

describe('ERP 하루 묶음 — 보내기 (e2e)', () => {
  const fx = new ErpDayFixture();
  const { prisma, relay } = fx;
  let runner: ErpSendRunner;
  let plant: bigint;
  let first: PostingEndpoint;
  let second: PostingEndpoint;
  let item: bigint;
  const tick = (at: string) => runner.tick(new Date(`${at}+07:00`));
  /** 이 회차에 ERP 로 나간 행 — 생성/취소 · 날짜 · 창고 · 수량. */
  const sentAt = async (at: string) => {
    const before = relay.sent.length;
    await tick(at);
    return relay.sent.slice(before).map(({ values }) => [values.CREATE_TYPE, String(values.ISSUE_DT).slice(5, 10), String(values.SL_CD).slice(fx.run.length), values.ISSUE_QTY]);
  };
  const dayMessages = async () => {
    const ids = (await fx.documents()).map(({ id }) => id);
    return prisma.integration_message.findMany({ where: { target_type_code: 'ERP_DAY_DOCUMENT', target_id: { in: ids } }, orderBy: { integration_message_id: 'asc' } });
  };

  beforeAll(async () => {
    await fx.setup();
    plant = await fx.plant('A', '08:00');
    first = await fx.warehouse(plant, 'W1');
    second = await fx.warehouse(plant, 'W2');
    item = await fx.item('X', [first, second]);
    runner = fx.runner();
  });

  afterEach(() => {
    relay.down = undefined;
    relay.reply = undefined;
  });

  afterAll(() => fx.cleanup());

  it('⭐ 하루가 닫히기 전에는 보내지 않고, 닫히면 합친 한 행을 보낸다. 다시 떠도 두 번 보내지 않는다', async () => {
    await fx.adjust(item, first, 3, '2026-11-05T09:00:00');
    const last = await fx.adjust(item, first, 4, '2026-11-06T02:00:00');

    expect(await sentAt('2026-11-06T07:59:00')).toEqual([]);
    expect(await sentAt('2026-11-06T08:00:00')).toEqual([['A', '11-05', 'W1', '7']]);
    // 낱개는 묶음을 따라간다.
    expect(await fx.messageOf(last)).toMatchObject({ status_code: 'PROCESSING', sent_at: expect.any(Date) });
    runner = fx.runner();
    expect(await sentAt('2026-11-06T08:00:10')).toEqual([]);
  });

  it('ERP 가 묶음을 반영하면 든 낱개도 완료되고, 거절하면 묶음만 실패로 남아 거기서 재처리한다', async () => {
    const [document] = await dayMessages();
    const source = (await prisma.erp_day_document_line.findFirstOrThrow({ where: { erp_day_document_id: document.target_id } })).source_message_id;
    const statusOf = async (id: bigint) => (await prisma.integration_message.findUniqueOrThrow({ where: { integration_message_id: id } })).status_code;

    relay.reply = { applied: false, documentNo: null, error: '품목 없음' };
    await tick('2026-11-06T09:00:00');
    expect([await statusOf(document.integration_message_id), await statusOf(source)]).toEqual(['FAILED', 'PROCESSING']);

    await prisma.integration_message.update({ where: { integration_message_id: document.integration_message_id }, data: { status_code: 'PENDING' } });
    relay.reply = { applied: true, documentNo: 'GI1', error: null };
    await tick('2026-11-06T09:00:10');
    expect(relay.updated).toBe(1);
    expect([await statusOf(document.integration_message_id), await statusOf(source)]).toEqual(['DONE', 'DONE']);
  });

  it('⭐ 보낸 뒤 취소하면 다음 날 앞 줄을 취소하고 줄어든 합계를 원래 날짜로 다시 보낸다', async () => {
    await fx.adjust(item, first, 20, '2026-11-08T09:00:00');
    const wrong = await fx.adjust(item, first, 10, '2026-11-08T10:00:00');
    expect(await sentAt('2026-11-09T12:00:00')).toEqual([['A', '11-08', 'W1', '30']]);
    // 보낼 것 없이 회신만 바뀐 회차에도 낱개를 맞춘다.
    relay.reply = { applied: true, documentNo: 'GI2', error: null };
    await tick('2026-11-09T12:00:10');
    expect((await fx.messageOf(wrong)).status_code).toBe('DONE');
    await fx.reverse(wrong, '2026-11-09T13:00:00');

    expect(await sentAt('2026-11-10T07:00:00')).toEqual([]);
    expect(await sentAt('2026-11-10T12:00:00')).toEqual([['C', '11-08', 'W1', '30'], ['A', '11-08', 'W1', '20']]);
  });

  it('묶음에는 든 전표와 취소분이, 낱개에는 자기 몫이 보인다. 그날 등록하고 취소한 전표는 보낸 것이 없다', async () => {
    const [kept, wrong] = [await fx.adjust(item, first, 20, '2026-10-01T09:00:00'), await fx.adjust(item, first, 10, '2026-10-01T10:00:00')];
    const gone = await fx.adjust(item, second, 5, '2026-10-01T11:00:00');
    const goneBack = await fx.reverse(gone, '2026-10-01T12:00:00');
    relay.reply = { applied: true, documentNo: 'GI3', error: null };
    await tick('2026-10-02T12:00:00');
    await tick('2026-10-02T12:00:10');
    relay.reply = undefined;
    const undone = await fx.reverse(wrong, '2026-10-02T13:00:00');
    await tick('2026-10-03T12:00:00');

    const noOf = async (id: bigint) => (await prisma.inventory_transaction.findFirstOrThrow({ where: { inventory_transaction_id: id } })).transaction_no;
    const shown = async (id: bigint) => (await daySources(prisma, id)).map((row) => [row.documentNo, row.qty, row.uomCode, row.isCancellation, row.occurredAt]);
    const [bundle, next] = (await fx.documents()).filter(({ sendDate, values }) => sendDate === '2026-10-01' && String(values.SL_CD).endsWith('W1'));
    expect(await shown(bundle.id)).toEqual([
      [await noOf(kept), 20, 'EA', false, '2026-10-01T02:00:00.000Z'], [await noOf(wrong), 10, 'EA', false, '2026-10-01T03:00:00.000Z'],
    ]);
    expect(await shown(next.id)).toEqual([[await noOf(undone), 10, 'EA', true, '2026-10-02T06:00:00.000Z']]);

    const contents = new SendContentService(prisma);
    const content = async (ledgerId: bigint) => {
      const message = await fx.messageOf(ledgerId);
      const found = (await contents.of([message])).get(message.integration_message_id);
      return [found?.stateCode, found?.isCancellation, found?.reportDate, found?.lines.map((line) => line.qty)];
    };
    expect(await content(wrong)).toEqual(['SENT', false, '2026-10-01', [10]]);
    expect(await content(undone)).toEqual(['READY', true, '2026-10-01', [10]]);
    expect(await content(gone)).toEqual(['NOTHING', false, null, []]);
    expect(await content(goneBack)).toEqual(['NOTHING', false, null, []]);
  });

  it('⭐ 중계 DB 에 못 닿으면 뒤 묶음도 기다렸다 만든 순서대로 나간다', async () => {
    // 한 번에 잡는 수(10)보다 많아야 순서가 드러난다.
    const days = Array.from({ length: 12 }, (_, index) => `2026-10-${index + 10}`);
    for (const [index, day] of days.entries()) await fx.adjust(item, first, index + 1, `${day}T09:00:00`);
    relay.down = new mssql.ConnectionError('끊김', 'ESOCKET');
    expect(await sentAt('2026-11-13T12:00:00')).toEqual([]);
    relay.down = undefined;

    // 앞 묶음은 1분 뒤로 밀렸다 — 바로 이어도 뒤 묶음이 앞지르지 않는다.
    expect(await sentAt('2026-11-13T12:00:10')).toEqual([]);
    expect(await sentAt('2026-11-13T12:02:00')).toEqual(days.map((day, index) => ['A', day.slice(5), 'W1', String(index + 1)]));
  });

  it('실패한 묶음은 다른 전표를 막지 않지만, 같은 전표의 다음 회차는 기다린다', async () => {
    const wrong = await fx.adjust(item, first, 5, '2026-11-14T09:00:00');
    await fx.adjust(item, second, 6, '2026-11-14T09:00:00');
    relay.down = new Error('칸이 넘친다');
    await tick('2026-11-15T12:00:00');
    relay.down = undefined;
    const failed = (await dayMessages()).filter((row) => row.status_code === 'FAILED');
    expect(failed).toHaveLength(2);
    await prisma.integration_message.update({ where: { integration_message_id: failed[1].integration_message_id }, data: { status_code: 'PENDING' } });
    expect(await sentAt('2026-11-15T12:00:10')).toEqual([['A', '11-14', 'W2', '6']]);

    await fx.reverse(wrong, '2026-11-15T13:00:00');
    expect(await sentAt('2026-11-16T12:00:00')).toEqual([]);
    await prisma.integration_message.update({ where: { integration_message_id: failed[0].integration_message_id }, data: { status_code: 'PENDING' } });
    expect(await sentAt('2026-11-16T12:00:10')).toEqual([['A', '11-14', 'W1', '5']]);
    expect(await sentAt('2026-11-16T12:00:20')).toEqual([['C', '11-14', 'W1', '5']]);
  });

  it('⭐ 묶기 전 방식으로 낱개로 보낸 것의 취소는 그 줄만 바로 나간다', async () => {
    const sent = await fx.adjust(item, first, 7, '2026-11-17T09:00:00');
    const { integration_message_id: id, payload, target_id: targetId } = await fx.messageOf(sent);
    const message = { id, interfaceCode: IF_OTHER_ISSUE, targetTypeCode: 'INVENTORY_TRANSACTION', targetId, payload };
    await new OutboundRows(prisma).reserve(id, await otherIssueBuilder(prisma).build(message), () => 0);
    expect(await sentAt('2026-11-17T10:00:00')).toEqual([['A', '11-05', 'W1', '7']]);
    await fx.reverse(sent, '2026-11-17T11:00:00');

    expect(await sentAt('2026-11-18T12:00:00')).toEqual([['C', '11-05', 'W1', '7']]);
  });
});
