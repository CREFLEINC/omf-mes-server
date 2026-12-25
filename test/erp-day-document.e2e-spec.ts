/** ERP 하루 묶음 한 장 → 중계 표 행(사용자 결정 2026-12-25). 회차마다 무엇을 새로 넣고 무엇을 취소하는가. */
import { randomUUID } from 'node:crypto';

import { IF_OTHER_ISSUE } from '../src/core/outbox';
import { DAY_DOCUMENT_TARGET, dayDocumentRows, dayMessageKey } from '../src/integration/erp/day/day-document';
import { OutboundMessage } from '../src/integration/erp/outbound-builder';
import { OutboundRows, rewriteRejected } from '../src/integration/erp/outbound-rows';
import { OTHER_ISSUE } from '../src/integration/erp/rcv-tables';
import { PrismaService } from '../src/prisma/prisma.service';

describe('ERP 하루 묶음 한 장 (e2e)', () => {
  const run = `EDD-${randomUUID().slice(0, 6)}`;
  const prisma = new PrismaService();
  const rows = new OutboundRows(prisma);
  const values = { PLANT_CD: 'PL11', SL_CD: 'WH1', ERP_MOV_TYPE: 'I90', PRODT_ORDER_NO: null, ISSUE_DT: '2026-11-05 00:00:00', REMARK: 'WO-1 +1' };
  let plantId: bigint;
  let source: bigint;

  beforeAll(async () => {
    await prisma.$connect();
    plantId = (await prisma.plant.findFirstOrThrow()).plant_id;
    source = await queue(`${run}-SOURCE`, 'INVENTORY_TRANSACTION', 1n);
  });

  afterAll(async () => {
    const document = { document_key: { startsWith: run } };
    const ids = (await prisma.erp_day_document.findMany({ where: document })).map((row) => row.erp_day_document_id);
    const message = { target_type_code: DAY_DOCUMENT_TARGET, target_id: { in: ids } };
    await prisma.erp_outbound_row.deleteMany({ where: { integration_message: message, cancels_row_id: { not: null } } });
    await prisma.erp_outbound_row.deleteMany({ where: { integration_message: message } });
    await prisma.erp_day_document_line.deleteMany({ where: { erp_day_document: document } });
    await prisma.erp_day_document.deleteMany({ where: document });
    await prisma.integration_message.deleteMany({ where: { OR: [message, { message_key: { startsWith: run } }] } });
    await prisma.$disconnect();
  });

  async function queue(key: string, targetType: string, targetId: bigint): Promise<bigint> {
    const { integration_message_id: id } = await prisma.integration_message.create({
      data: { message_key: key, interface_code: IF_OTHER_ISSUE, direction_code: 'OUTBOUND', target_type_code: targetType, target_id: targetId, payload: {}, status_code: 'DONE' },
    });
    return id;
  }

  /** 다음 회차 한 장을 만들어 그 행을 예약한다. */
  async function round(key: string, no: number, lines: [string, number][]) {
    const { erp_day_document_id: id } = await prisma.erp_day_document.create({
      data: {
        plant_id: plantId, send_date: new Date('2026-11-05'), relay_table_name: OTHER_ISSUE.name, document_key: `${run}|${key}`, document_values: values, round_no: no,
        erp_day_document_line: { create: lines.map(([itemCode, qty]) => ({ source_message_id: source, item_code: itemCode, qty })) },
      },
    });
    const message: OutboundMessage = {
      id: await queue(dayMessageKey(IF_OTHER_ISSUE, id), DAY_DOCUMENT_TARGET, id),
      interfaceCode: IF_OTHER_ISSUE, targetTypeCode: DAY_DOCUMENT_TARGET, targetId: id, payload: {},
    };
    const drafts = await dayDocumentRows(prisma, message);
    const reserved = await rows.reserve(message.id, drafts, () => 0);
    return { id, message, reserved, sent: reserved.map((row) => [row.values.CREATE_TYPE, row.values.OTHRER_ISSUE_NO, row.values.ITEM_CD, row.values.ISSUE_QTY]) };
  }

  it('⭐ 품목마다 합친 한 행 — 전표 값은 그대로, 전표번호는 묶음 번호다', async () => {
    const first = await round('A', 1, [['Y', 5], ['X', 3], ['X', 4.5]]);

    expect(first.sent).toEqual([['A', `DD${first.id}`, 'X', '7.5'], ['A', `DD${first.id}`, 'Y', '5']]);
    expect(first.reserved[0].values).toMatchObject(values);
  });

  it('⭐ 늘어난 품목은 늘어난 양만 더 보내고, 줄어든 품목은 앞 행을 모두 취소하고 남은 합계를 보낸다', async () => {
    const first = await round('B', 1, [['X', 30], ['Y', 5]]);
    const second = await round('B', 2, [['X', 6], ['Z', 1]]);
    const third = await round('B', 3, [['X', -10]]);
    const fourth = await round('B', 4, [['X', -26], ['Y', 2]]);

    expect(second.sent).toEqual([['A', `DD${second.id}`, 'X', '6'], ['A', `DD${second.id}`, 'Z', '1']]);
    expect(third.sent).toEqual([['C', `DD${first.id}`, 'X', '30'], ['C', `DD${second.id}`, 'X', '6'], ['A', `DD${third.id}`, 'X', '26']]);
    // 남은 양이 0 이면 취소만 간다.
    expect(fourth.sent).toEqual([['C', `DD${third.id}`, 'X', '26'], ['A', `DD${fourth.id}`, 'Y', '2']]);
  });

  it('더한 것과 뺀 것이 같으면 보낼 것이 없다', async () => {
    await round('C', 1, [['X', 30]]);
    expect((await round('C', 2, [['X', 10], ['X', -10]])).sent).toEqual([]);
  });

  it('⭐ ERP 가 거절한 취소 회차를 다시 만들면 처음과 같은 행이 나온다 — 그 자리에서 고쳐 다시 보낸다', async () => {
    await round('D', 1, [['X', 30]]);
    const second = await round('D', 2, [['X', -10]]);
    const rejected = second.reserved.map((row) => ({ ...row, statusCode: 'REJECTED' }));

    expect(rewriteRejected(rejected, await dayDocumentRows(prisma, second.message)).map(({ values: fixed }) => [fixed.CREATE_TYPE, fixed.ISSUE_QTY])).toEqual([
      ['C', '30'], ['A', '20'],
    ]);
  });
});
