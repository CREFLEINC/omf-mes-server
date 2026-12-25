/**
 * ERP 로 보내는 내용 조회(사용자 결정 2026-12-17 · OA FS-540 시험) — 보내기를 끈 서버에서 무엇이 갈지 화면에서 본다.
 * 품목 X(1공정 · BOM 자재 A)의 W/O 를 실제로 마감해 생긴 생산입고·자재 소모 메시지로 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { integration_message } from '@prisma/client';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { IF_OTHER_ISSUE, IF_WO_CLOSE } from '../src/core/outbox';
import { DAY_DOCUMENT_TARGET, dayMessageKey } from '../src/integration/erp/day/day-document';
import { OutboundRows } from '../src/integration/erp/outbound-rows';
import { OTHER_ISSUE, PROD_RSLT } from '../src/integration/erp/rcv-tables';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const PREFIX = 'ESC17';
const ERP_ORDER = `${PREFIX}-ERP-X`;
const AT = (hour: number) => `2026-11-30T0${hour}:00:00.000Z`;

describe('ERP 로 보내는 내용 조회 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let workOrderId: bigint;
  let receipt: integration_message;
  let consumption: integration_message;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX, ['W-06-12']);
    await fx.setup();
    await order({ erp_order_no: ERP_ORDER, erp_operation_no: '1', erp_storage_location_code: 'S510' });
    await finalizedWorkOrder();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 양품 98 · 불량 2, 자재 A 100 을 쓴 W/O 를 최종 마감한다. */
  async function finalizedWorkOrder(): Promise<void> {
    const released = await fx.released('x_10', 100, 1);
    workOrderId = released.workOrderId;
    const lot = await fx.materialLot('A');
    await fx.consume(workOrderId, lot, 100, AT(1)).expect(201);
    await fx.result(workOrderId, released.slots[0].lot_id, 98, AT(2), 2).expect(201);
    expect((await fx.close(workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    expect((await fx.finalize(workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const found = (interfaceCode: string) => prisma.integration_message.findFirstOrThrow({
      where: { interface_code: interfaceCode, target_type_code: 'WORK_ORDER', target_id: workOrderId },
    });
    receipt = await found(IF_WO_CLOSE);
    consumption = await found(IF_OTHER_ISSUE);
  }

  const order = (data: { erp_order_no?: string; erp_operation_no?: string | null; erp_storage_location_code?: string }) =>
    prisma.production_order.updateMany({ where: { production_order_no: `${PREFIX}-PO-X` }, data });
  const content = (message: integration_message, cookie = fx.cookie) =>
    fx.http().get(`/api/integration/messages/${message.integration_message_id}/send-content`).set('Cookie', cookie);
  const sourcesOf = (message: integration_message, cookie = fx.cookie) =>
    fx.http().get(`/api/integration/messages/${message.integration_message_id}/day-sources`).set('Cookie', cookie);
  const list = (query: Record<string, string>) =>
    fx.http().get('/api/integration/messages').query({ statusCode: 'PENDING', ...query }).set('Cookie', fx.cookie);

  it('생산입고 — ERP W/O 번호 · 품목 · 양품 수량 · 입고 창고 · 실적일이 보인다. 불량 2 는 보내지 않는다', async () => {
    const { body } = await content(receipt).expect(200);

    expect(violations('GET /integration/messages/{integrationMessageId}/send-content', body)).toEqual([]);
    expect(body).toMatchObject({
      stateCode: 'READY', blockedReason: null, isCancellation: false, erpOrderNo: ERP_ORDER, itemCode: `${PREFIX}-X`,
      goodQty: 98, defectQty: null, storageLocationCodes: ['S510'], movementTypeCode: null, lineCount: 0, lines: [],
    });
    expect(body.reportDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('자재 소모 — 수불유형 · 나간 창고와 자재별 수량이 보인다', async () => {
    const { body } = await content(consumption).expect(200);

    expect(violations('GET /integration/messages/{integrationMessageId}/send-content', body)).toEqual([]);
    expect(body).toMatchObject({
      stateCode: 'READY', erpOrderNo: ERP_ORDER, movementTypeCode: 'I01', storageLocationCodes: [`${PREFIX}-WH`], goodQty: null, defectQty: null, lineCount: 1,
      lines: [{ itemCode: `${PREFIX}-A`, qty: 100, uomCode: expect.any(String), storageLocationCode: `${PREFIX}-WH` }],
    });
  });

  it('하루 묶음 — 합친 자재 한 줄이 보인다', async () => {
    const { erp_day_document_id: id } = await prisma.erp_day_document.create({
      data: {
        plant_id: fx.wip.ids.plant, send_date: new Date('2026-12-01'), relay_table_name: OTHER_ISSUE.name, document_key: `${PREFIX}|${randomUUID()}`, round_no: 1,
        document_values: { PLANT_CD: `${PREFIX}-PL`, SL_CD: `${PREFIX}-G`, ERP_MOV_TYPE: 'I01', PRODT_ORDER_NO: ERP_ORDER, ISSUE_DT: '2026-12-01 00:00:00' },
        erp_day_document_line: { create: [{ source_message_id: consumption.integration_message_id, item_code: `${PREFIX}-A`, qty: 100 }] },
      },
    });
    const message = await prisma.integration_message.create({
      data: {
        message_key: dayMessageKey(IF_OTHER_ISSUE, id), interface_code: IF_OTHER_ISSUE, direction_code: 'OUTBOUND', target_type_code: DAY_DOCUMENT_TARGET,
        target_id: id, payload: {}, status_code: 'PENDING',
      },
    });

    const { body } = await content(message).expect(200);
    expect(body).toMatchObject({
      stateCode: 'READY', erpOrderNo: ERP_ORDER, movementTypeCode: 'I01', reportDate: '2026-12-01', lineCount: 1,
      lines: [{ itemCode: `${PREFIX}-A`, qty: 100, storageLocationCode: `${PREFIX}-G` }],
    });
    const { work_order_no: workOrderNo } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    const { body: sources } = await sourcesOf(message).expect(200);
    expect(violations('GET /integration/messages/{integrationMessageId}/day-sources', sources)).toEqual([]);
    expect(sources.items).toMatchObject([{ sourceMessageId: Number(consumption.integration_message_id), documentNo: workOrderNo, itemCode: `${PREFIX}-A`, qty: 100 }]);
    await sourcesOf(consumption).expect(400);
    await sourcesOf(message, fx.plainCookie).expect(403);
    const { body: rows } = await list({ size: '20' }).expect(200);
    expect(rows.items.find((row: { integrationMessageId: number }) => row.integrationMessageId === Number(message.integration_message_id)).documentNo).toBe(`DD${id}`);
    await prisma.erp_day_document_line.deleteMany({ where: { erp_day_document_id: id } });
    await prisma.erp_day_document.delete({ where: { erp_day_document_id: id } });
    await prisma.integration_message.delete({ where: { integration_message_id: message.integration_message_id } });
  });

  it('보낼 수 없는 건은 사유와 ERP W/O 번호를 준다', async () => {
    await order({ erp_operation_no: null });
    try {
      const { body } = await content(receipt).expect(200);
      expect(body).toMatchObject({ stateCode: 'BLOCKED', erpOrderNo: ERP_ORDER, itemCode: `${PREFIX}-X`, goodQty: null, lineCount: 0 });
      expect(body.blockedReason).toContain('공정번호');
    } finally {
      await order({ erp_operation_no: '1' });
    }
  });

  it('목록 — includeSendContent 로 물을 때만 요약이 붙고, 다루지 않는 송신은 null 이다', async () => {
    const other = await prisma.integration_message.create({ data: {
      message_key: `${PREFIX}-${fx.run}-GR`, interface_code: 'IF-GR-SEND', direction_code: 'OUTBOUND', target_type_code: 'GOODS_RECEIPT', target_id: 0,
      payload: {}, status_code: 'PENDING',
    } });

    const { body } = await list({ includeSendContent: 'true', size: '20' }).expect(200);

    expect(violations('GET /integration/messages', body)).toEqual([]);
    const rowOf = (id: bigint) => body.items.find((item: { integrationMessageId: number }) => item.integrationMessageId === Number(id));
    expect(rowOf(receipt.integration_message_id).sendContent).toMatchObject({ erpOrderNo: ERP_ORDER, goodQty: 98 });
    expect(rowOf(consumption.integration_message_id).sendContent).toMatchObject({ lineCount: 1 });
    expect(rowOf(consumption.integration_message_id).sendContent).not.toHaveProperty('lines');
    expect(rowOf(other.integration_message_id).sendContent).toBeNull();
    expect((await list({ size: '20' }).expect(200)).body.items[0]).not.toHaveProperty('sendContent');
    expect((await list({ includeSendContent: 'true' }).expect(400)).body.errors).toMatchObject([{ field: 'size', code: 'RANGE' }]);
    await content(other).expect(400);
  });

  it('이미 보낸 건은 지금 자료가 아니라 보낸 값을 보인다 — 불량도 보내던 때의 건은 불량까지', async () => {
    const sent = (type: 'G' | 'B', qty: string) => ({ table: PROD_RSLT, values: {
      PLANT_CD: 'PL13', PRODT_ORDER_NO: ERP_ORDER, OPR_NO: '1', REPORT_DT: '2026-11-30', REPORT_TYPE: type, PROD_QTY_IN_ORDER_UNIT: qty, PROD_QTY_IN_BASE_UNIT: qty,
    } });
    await new OutboundRows(prisma).reserve(receipt.integration_message_id, [sent('G', '77'), sent('B', '3')], () => 0);
    await prisma.integration_message.update({ where: { integration_message_id: receipt.integration_message_id }, data: { status_code: 'DONE' } });

    expect((await content(receipt).expect(200)).body).toMatchObject({ stateCode: 'SENT', goodQty: 77, defectQty: 3, reportDate: '2026-11-30' });
  });

  it('행 없이 끝난 건은 보낼 것이 없던 것이다 — 지금 자료로 다시 만들지 않는다', async () => {
    await prisma.integration_message.update({ where: { integration_message_id: consumption.integration_message_id }, data: { status_code: 'DONE' } });

    expect((await content(consumption).expect(200)).body).toMatchObject({ stateCode: 'NOTHING', erpOrderNo: ERP_ORDER, lineCount: 0 });
  });

  it('권한이 없으면 403', async () => {
    await content(receipt, fx.plainCookie).expect(403);
  });
});

function violations(operation: string, body: unknown): unknown[] {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8')) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/200/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  const validate = ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  return validate(body) ? [] : validate.errors ?? [];
}
