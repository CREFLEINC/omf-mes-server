import { Prisma } from '@prisma/client';

import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundMessage } from '../outbound-builder';
import { ReservedRow } from '../outbound-rows';
import { otherIssueBuilder } from './other-issue.send';

const D = (value: number): Prisma.Decimal => new Prisma.Decimal(value);
const WH21 = { warehouse_id: 21n, warehouse_code: 'WH21', warehouse_type_code: 'PRODUCTION', plant: { plant_code: 'PL11' } };
const WH31 = { warehouse_id: 31n, warehouse_code: 'WH31', warehouse_type_code: 'MATERIAL', plant: { plant_code: 'PL11' } };
const WIP = { warehouse_id: 51n, warehouse_code: 'WH51', warehouse_type_code: 'IN_PROCESS', plant: { plant_code: 'PL11' } };

type Row = Record<string, unknown>;

function line(item: string, qty: number, from: Row | null, changes: Row = {}): Row {
  return {
    qty: D(qty),
    uom_id: 1n,
    item: { item_code: item, base_uom_id: 1n },
    warehouse_inventory_transaction_line_from_warehouse_idTowarehouse: from,
    warehouse_inventory_transaction_line_to_warehouse_idTowarehouse: null,
    ...changes,
  };
}

function shortage(item: string, qty: number, warehouse: Row, uomId = 1n): Row {
  return { shortage_qty: D(qty), uom_id: uomId, item: { item_code: item, base_uom_id: 1n }, warehouse };
}

interface World {
  ledger?: Row;
  goodsIssue?: Row;
  picking?: Row;
  request?: Row;
  result?: Row;
  closeAdjustment?: Row;
  adjustment?: Row;
  transmission?: Row;
  order?: Row | null;
  sent?: ReservedRow[];
  /** 처분을 원천으로 한 폐기의 그 부적합 검사 유형. */
  inspectionType?: string;
  /** 출고 때 소모를 이미 보낸 W/O 인가(`sentPerIssue`) — 기본은 보냈다. */
  perIssue?: boolean;
}

function fake(world: World = {}): { prisma: PrismaService; sentKeys: string[] } {
  const sentKeys: string[] = [];
  const ledger = {
    transaction_no: 'GI-20261211-0001',
    transaction_type_code: 'GOODS_ISSUE',
    // 하노이 2026-12-11 01:30:05 — UTC 로는 아직 10일이다.
    occurred_at: new Date('2026-12-10T18:30:05.000Z'),
    source_document_type_code: 'GOODS_ISSUE',
    source_document_id: 7n,
    reversal_of_transaction_id: null,
    plant: { plant_code: 'PL11', timezone_code: 'Asia/Ho_Chi_Minh' },
    _count: { reversed_by_transactions: 0 },
    inventory_transaction_line: [line('RESIN-1', 2.5, WH21), line('RESIN-1', 1.5, WH21), line('LABEL-1', 10, WH21)],
    ...world.ledger,
  };
  const order = world.order === undefined ? { erp_order_no: 'PD2612000001', status_code: 'CONFIRMED' } : world.order;
  const prisma = {
    $queryRaw: async () => (world.perIssue === false ? [] : [{ work_order_id: 100n }]),
    inventory_transaction: { findUniqueOrThrow: async () => ledger },
    goods_issue: {
      findUniqueOrThrow: async () => ({
        issue_type_code: 'PRODUCTION', destination_type_code: null, source_document_type_code: 'PICKING_ORDER', source_document_id: 8n,
        ...world.goodsIssue,
      }),
    },
    picking_order: {
      findUniqueOrThrow: async () => ({ source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: 9n, ...world.picking }),
    },
    material_issue_request: { findUniqueOrThrow: async () => ({ work_order_id: 100n, ...world.request }) },
    production_result: { findUniqueOrThrow: async () => ({ work_order_id: 101n, ...world.result }) },
    work_order_close_adjustment: { findUniqueOrThrow: async () => ({ work_order_id: 102n, ...world.closeAdjustment }) },
    inventory_adjustment: { findUniqueOrThrow: async () => ({ reason_code: 'COUNT_VARIANCE', ...world.adjustment }) },
    disposition_decision: { findUnique: async () => ({ nonconformance: { inspection_request: { inspection_type_code: world.inspectionType } } }) },
    tracking_transmission: {
      findUniqueOrThrow: async () => ({
        work_order: { work_order_id: 103n, work_order_no: 'WO-20261222-0001' },
        plant: { timezone_code: 'Asia/Ho_Chi_Minh' },
        tracking_transmission_shortage: [shortage('PCB-1', 650, WH21), shortage('SCREW-1', 1.5, WH21), shortage('SCREW-1', 2, WH31)],
        ...world.transmission,
      }),
    },
    work_order: {
      findUniqueOrThrow: async () => ({ production_plan: order === null ? null : { production_order: order } }),
    },
    erp_outbound_row: {
      findMany: async (args: { where: { integration_message: { message_key: { in: string[] } } } }) => {
        sentKeys.push(...args.where.integration_message.message_key.in);
        return (world.sent ?? []).map((row) => ({
          erp_outbound_row_id: row.id, integration_message_id: row.messageId, relay_table_name: row.tableName,
          relay_key: row.relayKey, row_values: row.values, status_code: row.statusCode, relay_inf_id: row.relayInfId,
          erp_document_no: row.erpDocumentNo, erp_error_message: row.erpErrorMessage,
        }));
      },
    },
  } as unknown as PrismaService;
  return { prisma, sentKeys };
}

const MESSAGE: OutboundMessage = {
  id: 1n,
  interfaceCode: 'IF-OTHER-ISSUE-SEND',
  targetTypeCode: 'INVENTORY_TRANSACTION',
  targetId: 4100n,
  payload: { businessDate: '2026-12-11' },
};
const build = (world: World = {}) => otherIssueBuilder(fake(world).prisma).build(MESSAGE);
const SHORTAGE: OutboundMessage = {
  id: 2n, interfaceCode: 'IF-OTHER-ISSUE-SEND', targetTypeCode: 'TRACKING_SHORTAGE', targetId: 77n, payload: { occurredAt: '2026-12-21T18:30:05.000Z' },
};
const buildShortage = (world: World = {}) => otherIssueBuilder(fake(world).prisma).build(SHORTAGE);
const shape = (rows: Awaited<ReturnType<typeof build>>) =>
  rows.map((row) => [row.values.OTHRER_ISSUE_NO, row.values.SL_CD, row.values.ITEM_CD, row.values.ISSUE_QTY, row.values.ERP_MOV_TYPE, row.values.PRODT_ORDER_NO]);

describe('otherIssueBuilder', () => {
  it('W/O 출고는 I01 과 ERP W/O 번호 — 같은 품목의 여러 LOT 은 한 행으로 합치고, 출고 일시는 공장 현지 시각', async () => {
    const rows = await build();

    expect(shape(rows)).toEqual([
      ['MI4100-1', 'WH21', 'RESIN-1', '4', 'I01', 'PD2612000001'],
      ['MI4100-1', 'WH21', 'LABEL-1', '10', 'I01', 'PD2612000001'],
    ]);
    expect(rows[0].table.name).toBe('T_IF_RCV_OTHER_ISSUE_KO324');
    expect(rows[0].values).toEqual({
      PLANT_CD: 'PL11',
      OTHRER_ISSUE_NO: 'MI4100-1',
      ITEM_CD: 'RESIN-1',
      MOVE_TYPE: '',
      SL_CD: 'WH21',
      LOT_NO: '',
      LOT_SUB_NO: 0,
      ISSUE_DT: '2026-12-11 01:30:05',
      ISSUE_QTY: '4',
      PRODT_ORDER_NO: 'PD2612000001',
      COST_CD: null,
      REMARK: 'GI-20261211-0001',
      ERP_MOV_TYPE: 'I01',
    });
  });

  it('창고가 다르면 전표를 나눈다 — 키에 창고가 없어 한 전표에 같은 품목이 두 번 들어갈 수 없다', async () => {
    const rows = await build({ ledger: { inventory_transaction_line: [line('RESIN-1', 2, WH21), line('RESIN-1', 3, WH31)] } });

    expect(shape(rows).map((row) => row.slice(0, 4))).toEqual([
      ['MI4100-1', 'WH21', 'RESIN-1', '2'],
      ['MI4100-2', 'WH31', 'RESIN-1', '3'],
    ]);
  });

  it('flowtrack 백플러시(실적이 원천인 생산 출고)도 I01 — 그 실적의 W/O 로 ERP W/O 를 찾는다', async () => {
    const rows = await build({ goodsIssue: { source_document_type_code: 'PRODUCTION_RESULT', source_document_id: 55n } });

    expect(shape(rows)[0].slice(4)).toEqual(['I01', 'PD2612000001']);
  });

  it('flowtrack 부족분 — 차감 창고에서 품목마다 I01 · 그 W/O 의 ERP W/O 번호', async () => {
    const rows = await buildShortage();

    expect(shape(rows)).toEqual([
      ['MF77-1', 'WH21', 'PCB-1', '650', 'I01', 'PD2612000001'],
      ['MF77-1', 'WH21', 'SCREW-1', '1.5', 'I01', 'PD2612000001'],
      ['MF77-2', 'WH31', 'SCREW-1', '2', 'I01', 'PD2612000001'],
    ]);
    expect(rows[0].values).toMatchObject({ PLANT_CD: 'PL11', ISSUE_DT: '2026-12-22 01:30:05', REMARK: 'WO-20261222-0001', MOVE_TYPE: '', COST_CD: null });
    // 재공창고에서 못 뺀 몫은 백플러시 출고처럼 보내지 않는다.
    expect(await buildShortage({ transmission: { tracking_transmission_shortage: [shortage('PCB-1', 1, WIP)] } })).toEqual([]);
  });

  it('부족분 — ERP W/O 가 없으면 보내지 않는다', async () => {
    expect(await buildShortage({ order: null })).toEqual([]);
    expect(await buildShortage({ order: { erp_order_no: null, status_code: 'CONFIRMED' } })).toEqual([]);
  });

  it('부족분 — 기본단위가 아니면 실패로 남긴다', async () => {
    await expect(buildShortage({ transmission: { tracking_transmission_shortage: [shortage('PCB-1', 1, WH21, 2n)] } })).rejects.toThrow(
      'W/O WO-20261222-0001 의 자재 차감 부족분 단위가 품목 기본단위와 달라 환산이 필요하다',
    );
  });

  it('출고 때 보낸 적 없는 W/O 의 피킹 출고는 보내지 않는다(최종 마감 때 보낸다) — 백플러시 I01 · 마감 채움 I03 은 그대로', async () => {
    expect(await build({ perIssue: false })).toEqual([]);
    const backflush = await build({ perIssue: false, goodsIssue: { source_document_type_code: 'PRODUCTION_RESULT', source_document_id: 55n } });
    const fill = await build({ perIssue: false, ledger: { transaction_type_code: 'CLOSE_FILL', source_document_type_code: 'WORK_ORDER_CLOSE_ADJUSTMENT' } });

    expect(shape(backflush)[0].slice(4)).toEqual(['I01', 'PD2612000001']);
    expect(shape(fill)[0].slice(4)).toEqual(['I03', 'PD2612000001']);
  });

  it('W/O 마감 채움은 I03 과 ERP W/O 번호', async () => {
    const rows = await build({ ledger: { transaction_type_code: 'CLOSE_FILL', source_document_type_code: 'WORK_ORDER_CLOSE_ADJUSTMENT' } });

    expect(shape(rows)[0].slice(4)).toEqual(['I03', 'PD2612000001']);
  });

  it('폐기(도착지 없음·폐기장)는 I96 — 거래처로 나간 기타출고는 보내지 않는다', async () => {
    for (const destination of [null, 'DISPOSAL_SITE']) {
      const rows = await build({ goodsIssue: { issue_type_code: 'OTHER', destination_type_code: destination } });
      expect(shape(rows)[0].slice(4)).toEqual(['I96', null]);
    }
    expect(await build({ goodsIssue: { issue_type_code: 'OTHER', destination_type_code: 'PARTNER' } })).toEqual([]);
  });

  it('처분을 원천으로 한 폐기 — 수입검사 불합격분은 구매입고가 나간 적이 없어 보내지 않고, 그 밖의 부적합은 I96', async () => {
    const scrap = (inspectionType: string) => build({
      goodsIssue: { issue_type_code: 'OTHER', destination_type_code: null, source_document_type_code: 'DISPOSITION_DECISION', source_document_id: 5n }, inspectionType,
    });
    expect(await scrap('IQC')).toEqual([]);
    expect(shape(await scrap('OQC'))[0].slice(4)).toEqual(['I96', null]);
  });

  it('재고조정 감소 — 정기 실사 차이는 I91, 그 밖의 사유는 I90', async () => {
    const adjust = (reason: string) =>
      build({ ledger: { transaction_type_code: 'INVENTORY_ADJUSTMENT', source_document_type_code: 'INVENTORY_ADJUSTMENT' }, adjustment: { reason_code: reason } });

    expect(shape(await adjust('COUNT_VARIANCE'))[0].slice(4)).toEqual(['I91', null]);
    expect(shape(await adjust('TRANSPORT_DAMAGE'))[0].slice(4)).toEqual(['I90', null]);
  });

  it('출하·공급사 반품·재공창고에서 나간 것은 보낼 행 없이 끝난다', async () => {
    expect(await build({ goodsIssue: { issue_type_code: 'SHIPMENT' } })).toEqual([]);
    expect(await build({ goodsIssue: { issue_type_code: 'SUPPLIER_RETURN' } })).toEqual([]);
    expect(await build({ ledger: { inventory_transaction_line: [line('SEMI-1', 3, WIP)] } })).toEqual([]);
  });

  it('ERP W/O 없는 W/O 의 소모는 보낼 행 없이 끝나고, ERP W/O 가 취소됐으면 실패로 남긴다', async () => {
    expect(await build({ order: null })).toEqual([]);
    expect(await build({ order: { erp_order_no: null, status_code: 'CONFIRMED' } })).toEqual([]);
    await expect(build({ order: { erp_order_no: 'PD2612000001', status_code: 'CANCELLED' } })).rejects.toThrow(
      'ERP W/O PD2612000001 가 취소되어 자재 소모 송신을 보류했습니다.',
    );
  });

  it('품목 기본단위가 아닌 줄이 있으면 실패로 남긴다', async () => {
    await expect(build({ ledger: { inventory_transaction_line: [line('RESIN-1', 2, WH21, { uom_id: 2n })] } })).rejects.toThrow(
      '원장 GI-20261211-0001 의 단위가 품목 기본단위와 달라 환산이 필요하다',
    );
  });

  it('되돌린 거래는 원 거래가 넣은 행마다 취소 행(C) — 원 거래는 되돌려졌으면 보내지 않는다', async () => {
    const sent: ReservedRow = {
      id: 77n, messageId: 3n, tableName: 'T_IF_RCV_OTHER_ISSUE_KO324', relayKey: 'PL11|MI4000-1|RESIN-1|A',
      values: { PLANT_CD: 'PL11', OTHRER_ISSUE_NO: 'MI4000-1', ITEM_CD: 'RESIN-1', CREATE_TYPE: 'A' },
      statusCode: 'INSERTED', relayInfId: 9n, erpDocumentNo: null, erpErrorMessage: null,
    };
    const { prisma, sentKeys } = fake({ ledger: { reversal_of_transaction_id: 4000n }, sent: [sent] });

    const rows = await otherIssueBuilder(prisma).build(MESSAGE);

    expect(sentKeys).toEqual(['IF-OTHER-ISSUE-SEND:4000', 'IF-OTHER-ISSUE-SEND:4000:MES-LINK']);
    expect(rows).toEqual([{ table: expect.objectContaining({ name: 'T_IF_RCV_OTHER_ISSUE_KO324' }), values: sent.values, cancels: sent }]);
    expect(await build({ ledger: { _count: { reversed_by_transactions: 1 } } })).toEqual([]);
  });

  it('메시지에 영업일이 없으면 원장을 찾지 못해 실패로 남긴다', async () => {
    await expect(otherIssueBuilder(fake().prisma).build({ ...MESSAGE, payload: {} })).rejects.toThrow('원장 4100 의 영업일이 메시지에 없다');
  });
});
