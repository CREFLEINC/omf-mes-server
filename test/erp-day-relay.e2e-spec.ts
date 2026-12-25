/** ERP 하루 묶음 — 실제 중계 표에 들어가는 모양(사용자 결정 2026-12-25). 원본과 같은 사본 표에 넣는다(`erp-relay.fixture.ts`). */
import { randomUUID } from 'node:crypto';
import * as mssql from 'mssql';

import { PostingEndpoint } from '../src/core/inventory-posting';
import { IF_WO_CLOSE } from '../src/core/outbox';
import { dayDocumentNo } from '../src/integration/erp/day/day-document';
import { ErpSendRunner } from '../src/integration/erp/erp-send.runner';
import { OutboundBuilder } from '../src/integration/erp/outbound-builder';
import { MAT_MOVE, OTHER_ISSUE, PROD_RSLT, RcvTable } from '../src/integration/erp/rcv-tables';
import { RelayClient, RelayInsert } from '../src/integration/erp/relay-client';
import { matMoveBuilder } from '../src/integration/erp/send/mat-move.send';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { RELAY, connectSa, createCopy, describeRelay, dropCopy } from './erp-relay.fixture';
import { ErpDayFixture } from './support/erp-day-fixture';

const TABLES = [PROD_RSLT, MAT_MOVE, OTHER_ISSUE];
const copyOf = (table: RcvTable): RcvTable => ({ ...table, name: `E2E_DAY_${table.name}` });
const onCopies = (rows: readonly RelayInsert[]) => rows.map((row) => ({ ...row, table: copyOf(row.table) }));

/** 묶음은 원본 표 이름을 적어 두므로 넣고 읽는 자리에서만 사본으로 돌린다. */
class CopyRelay extends RelayClient {
  insertRows = (rows: readonly RelayInsert[]) => super.insertRows(onCopies(rows));
  updateRows = (rows: readonly RelayInsert[]) => super.updateRows(onCopies(rows));
  lastIfSeq: RelayClient['lastIfSeq'] = (table, values) => super.lastIfSeq(copyOf(table), values);
  documentExists: RelayClient['documentExists'] = (table, values) => super.documentExists(copyOf(table), values);
  replies: RelayClient['replies'] = (table, rows) => super.replies(copyOf(table), rows);
}

describeRelay('ERP 하루 묶음 (e2e · 중계 DB)', () => {
  const fx = new ErpDayFixture(`R${randomUUID().slice(0, 2).toUpperCase()}`);
  const { prisma } = fx;
  const relay = new CopyRelay(RELAY);
  let sa: mssql.ConnectionPool;
  let runner: ErpSendRunner;
  let material: PostingEndpoint;
  let production: PostingEndpoint;
  let item: bigint;
  /** W/O 마감 송신이 바뀔 생산입고 행 — 송신 대상 id → W/O 번호. */
  const workOrderNos = new Map<bigint, string>();

  const hundredMade: OutboundBuilder = {
    interfaceCode: IF_WO_CLOSE,
    build: async ({ targetId }) => [{
      table: PROD_RSLT, itemCode: `${fx.run}X`,
      values: {
        PLANT_CD: `${fx.run}A`, PRODT_ORDER_NO: `${fx.run}-ERP`, OPR_NO: '010', REPORT_DT: '2026-10-05', REPORT_TYPE: 'G', PROD_QTY_IN_ORDER_UNIT: '100',
        PROD_QTY_IN_BASE_UNIT: '100', SHIFT_CD: 'D', LOT_NO: '', LOT_SUB_NO: 0, INPUT_TYPE: 'D', REMARK: workOrderNos.get(targetId) ?? '',
      },
    }],
  };
  const rowsOf = async (table: RcvTable, columns: string) =>
    (await sa.request().query<Record<string, unknown>>(`SELECT ${columns} FROM dbo.${copyOf(table).name} ORDER BY MES_INF_ID`)).recordset;
  const tick = (at: string) => runner.tick(new Date(`${at}+07:00`));
  const at = async (ledgerId: bigint, time: string) => {
    await fx.madeAt(ledgerId, time);
    return ledgerId;
  };

  beforeAll(async () => {
    sa = await connectSa();
    for (const table of TABLES) await createCopy(sa, copyOf(table).name, table.name);
    await fx.setup();
    const plant = await fx.plant('A', '08:00');
    material = await fx.warehouse(plant, 'MAT');
    production = await fx.warehouse(plant, 'PRD', 'PRODUCTION');
    item = await fx.item('X', [material, production]);
    const builders = [hundredMade, matMoveBuilder(prisma), otherIssueBuilder(prisma)];
    runner = new ErpSendRunner(true, prisma, fx.lease, relay, builders, TABLES, async () => 0, undefined, fx.collector(builders));
  });

  afterAll(async () => {
    await fx.cleanup();
    await relay.close();
    for (const table of TABLES) await dropCopy(sa, copyOf(table).name);
    await sa?.close();
  });

  it('⭐ 생산입고 · 창고 이동 · 기타출고가 합친 한 줄씩 들어가고, ERP 가 반영한 뒤 취소하면 취소 행과 줄어든 줄이 들어간다', async () => {
    for (const no of ['WO-20261005-0001', 'WO-20261005-0002']) {
      const ledgerId = await fx.adjust(item, production, 1, '2026-10-05T09:00:00');
      workOrderNos.set(ledgerId, no);
      await prisma.integration_message.updateMany({ where: { target_type_code: 'INVENTORY_TRANSACTION', target_id: ledgerId }, data: { interface_code: IF_WO_CLOSE } });
    }
    const wrong = await at(await fx.post('STOCK_TRANSFER', item, { from: material, to: production }, 10), '2026-10-05T10:00:00');
    await at(await fx.post('STOCK_TRANSFER', item, { from: material, to: production }, 5), '2026-10-06T02:00:00');
    await fx.adjust(item, production, 3, '2026-10-05T11:00:00');
    await fx.adjust(item, production, 4, '2026-10-05T12:00:00');

    await tick('2026-10-06T08:00:00');

    expect(await rowsOf(PROD_RSLT, 'CREATE_TYPE, IF_SEQ, REPORT_DT, PROD_QTY_IN_ORDER_UNIT, PROD_QTY_IN_BASE_UNIT, REMARK, ERP_APPLY_FLAG')).toEqual([
      { CREATE_TYPE: 'A', IF_SEQ: 1, REPORT_DT: '2026-10-05', PROD_QTY_IN_ORDER_UNIT: 200, PROD_QTY_IN_BASE_UNIT: 200, REMARK: 'WO-20261005-0001 +1', ERP_APPLY_FLAG: 'N' },
    ]);
    const day = new Date('2026-10-05T00:00:00.000Z');
    const [, move, issue] = await fx.documents();
    const MOVE = 'CREATE_TYPE, MAT_MOVE_NO, MOVE_DT, MOVE_QTY';
    const sent = { CREATE_TYPE: 'A', MAT_MOVE_NO: dayDocumentNo(move.id), MOVE_DT: day, MOVE_QTY: 15 };
    expect(await rowsOf(MAT_MOVE, MOVE)).toEqual([sent]);
    expect(await rowsOf(OTHER_ISSUE, 'CREATE_TYPE, OTHRER_ISSUE_NO, ISSUE_DT, ISSUE_QTY')).toEqual([
      { CREATE_TYPE: 'A', OTHRER_ISSUE_NO: dayDocumentNo(issue.id), ISSUE_DT: day, ISSUE_QTY: 7 },
    ]);

    await sa.request().query(`UPDATE dbo.${copyOf(MAT_MOVE).name} SET ERP_APPLY_FLAG = 'Y', ITEM_DOCUMENT_NO = 'MV1'`);
    await tick('2026-10-06T08:00:10');
    expect((await fx.messageOf(wrong)).status_code).toBe('DONE');

    await fx.reverse(wrong, '2026-10-06T10:00:00');
    await tick('2026-10-07T08:00:00');
    const next = (await fx.documents()).at(-1);
    expect(await rowsOf(MAT_MOVE, MOVE)).toEqual([
      sent, { ...sent, CREATE_TYPE: 'C' }, { ...sent, MAT_MOVE_NO: dayDocumentNo(next?.id ?? 0n), MOVE_QTY: 5 },
    ]);
  });
});
