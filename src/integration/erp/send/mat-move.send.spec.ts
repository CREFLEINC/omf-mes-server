import { Prisma } from '@prisma/client';

import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundMessage } from '../outbound-builder';
import { ReservedRow } from '../outbound-rows';
import { matMoveBuilder } from './mat-move.send';

const D = (value: number): Prisma.Decimal => new Prisma.Decimal(value);
const warehouse = (id: bigint, type: string, plant = 'PL11') => ({
  warehouse_id: id, warehouse_code: `WH${id}`, warehouse_type_code: type, plant: { plant_code: plant },
});
const MATERIAL = warehouse(31n, 'MATERIAL');
const PRODUCTION = warehouse(21n, 'PRODUCTION');
const DEFECT = warehouse(41n, 'DEFECT');
const WIP = warehouse(51n, 'IN_PROCESS');

type Row = Record<string, unknown>;

function line(item: string, qty: number, from: Row | null, to: Row | null, changes: Row = {}): Row {
  return {
    qty: D(qty),
    uom_id: 1n,
    item: { item_code: item, base_uom_id: 1n },
    warehouse_inventory_transaction_line_from_warehouse_idTowarehouse: from,
    warehouse_inventory_transaction_line_to_warehouse_idTowarehouse: to,
    ...changes,
  };
}

function fake(ledgerChanges: Row = {}, sent: ReservedRow[] = [], reinstatedFor: string | null = null): PrismaService {
  const ledger = {
    transaction_no: 'ST-20261211-0001',
    transaction_type_code: 'STOCK_TRANSFER',
    // 하노이 2026-12-11 01:30:05 — UTC 로는 아직 10일이다.
    occurred_at: new Date('2026-12-10T18:30:05.000Z'),
    source_document_type_code: 'STOCK_TRANSFER',
    source_document_id: 7n,
    reversal_of_transaction_id: null,
    plant: { plant_code: 'PL11', timezone_code: 'Asia/Ho_Chi_Minh' },
    _count: { reversed_by_transactions: 0 },
    inventory_transaction_line: [
      line('RESIN-1', 2.5, MATERIAL, PRODUCTION),
      line('RESIN-1', 1.5, MATERIAL, PRODUCTION),
      line('LABEL-1', 10, MATERIAL, PRODUCTION),
    ],
    ...ledgerChanges,
  };
  return {
    inventory_transaction: { findUniqueOrThrow: async () => ledger },
    // 받은 양만 보내는 이동의 수령 · 도착이 아니다(`sentWarehouses`) — 그 이동은 erp-move-day e2e 가 본다.
    $queryRaw: async () => [],
    stock_transfer: { findUnique: async () => ({ disposition_decision_id: reinstatedFor === null ? null : 5n }) },
    disposition_decision: { findUnique: async () => ({ nonconformance: { inspection_request: { inspection_type_code: reinstatedFor } } }) },
    erp_outbound_row: {
      findMany: async () =>
        sent.map((row) => ({
          erp_outbound_row_id: row.id, integration_message_id: row.messageId, relay_table_name: row.tableName,
          relay_key: row.relayKey, row_values: row.values, status_code: row.statusCode, relay_inf_id: row.relayInfId,
          erp_document_no: row.erpDocumentNo, erp_error_message: row.erpErrorMessage,
        })),
    },
  } as unknown as PrismaService;
}

const MESSAGE: OutboundMessage = {
  id: 1n,
  interfaceCode: 'IF-MAT-MOVE-SEND',
  targetTypeCode: 'INVENTORY_TRANSACTION',
  targetId: 4200n,
  payload: { businessDate: '2026-12-11' },
};
const build = (ledger: Row = {}, sent: ReservedRow[] = []) => matMoveBuilder(fake(ledger, sent)).build(MESSAGE);
const lines = (...rows: Row[]) => ({ inventory_transaction_line: rows });
const shape = (rows: Awaited<ReturnType<typeof build>>) =>
  rows.map((row) => [row.values.MAT_MOVE_NO, row.values.FROM_SL_CD, row.values.TO_SL_CD, row.values.ITEM_CD, row.values.MOVE_QTY, row.values.ERP_MOV_TYPE]);

describe('matMoveBuilder', () => {
  it('자재창고 → 생산창고는 T02 — 같은 품목의 여러 LOT 은 한 행으로 합치고, 이동 일시는 공장 현지 시각', async () => {
    const rows = await build();

    expect(shape(rows)).toEqual([
      ['MM4200-1', 'WH31', 'WH21', 'RESIN-1', '4', 'T02'],
      ['MM4200-1', 'WH31', 'WH21', 'LABEL-1', '10', 'T02'],
    ]);
    expect(rows[0].table.name).toBe('T_IF_RCV_MAT_MOVE_KO324');
    expect(rows[0].values).toEqual({
      PLANT_CD: 'PL11',
      MAT_MOVE_NO: 'MM4200-1',
      ITEM_CD: 'RESIN-1',
      MOVE_TYPE: '1',
      MOVE_DT: '2026-12-11 01:30:05',
      FROM_SL_CD: 'WH31',
      LOT_NO: '',
      LOT_SUB_NO: 0,
      TO_PLANT_CD: 'PL11',
      TO_SL_CD: 'WH21',
      TO_ITEM_CD: '',
      MOVE_QTY: '4',
      ERP_MOV_TYPE: 'T02',
    });
  });

  it('그 밖의 창고 간 이동은 T01 — 출발·도착 창고가 다르면 전표를 나눈다', async () => {
    const rows = await build(lines(line('RESIN-1', 3, PRODUCTION, MATERIAL), line('RESIN-1', 2, DEFECT, PRODUCTION)));

    expect(shape(rows)).toEqual([
      ['MM4200-1', 'WH21', 'WH31', 'RESIN-1', '3', 'T01'],
      ['MM4200-2', 'WH41', 'WH21', 'RESIN-1', '2', 'T01'],
    ]);
  });

  it('재등록 이동 — 수입검사 불합격분은 구매입고가 나간 적이 없어 보내지 않고, 그 밖의 부적합은 T01', async () => {
    const reinstate = (inspectionType: string) => matMoveBuilder(fake(lines(line('RESIN-1', 2, DEFECT, MATERIAL)), [], inspectionType)).build(MESSAGE);
    expect(await reinstate('IQC')).toEqual([]);
    expect(shape(await reinstate('OQC'))).toEqual([['MM4200-1', 'WH41', 'WH31', 'RESIN-1', '2', 'T01']]);
  });

  it('공장이 다른 창고로 가면 창고 유형과 무관하게 T21 — 도착 공장은 도착 창고의 공장이다', async () => {
    const rows = await build(lines(
      line('RESIN-1', 3, MATERIAL, warehouse(61n, 'MATERIAL', 'PL13')),
      line('RESIN-1', 2, MATERIAL, warehouse(62n, 'PRODUCTION', 'PL13')),
    ));

    expect(rows.map((row) => [row.values.PLANT_CD, row.values.TO_PLANT_CD, row.values.TO_SL_CD, row.values.ERP_MOV_TYPE])).toEqual([
      ['PL11', 'PL13', 'WH61', 'T21'],
      ['PL11', 'PL13', 'WH62', 'T21'],
    ]);
  });

  it('같은 창고 안의 이동·재공창고에서 나간 것·입출고만 한 줄은 보낼 행 없이 끝난다', async () => {
    expect(
      await build(
        lines(
          line('RESIN-1', 3, MATERIAL, MATERIAL),
          line('SEMI-1', 3, WIP, PRODUCTION),
          line('RESIN-1', 3, MATERIAL, null),
          line('RESIN-1', 3, null, MATERIAL),
        ),
      ),
    ).toEqual([]);
  });

  it('품목 기본단위가 아닌 줄이 있으면 실패로 남긴다', async () => {
    await expect(build(lines(line('RESIN-1', 2, MATERIAL, PRODUCTION, { uom_id: 2n })))).rejects.toThrow(
      '원장 ST-20261211-0001 의 단위가 품목 기본단위와 달라 환산이 필요하다',
    );
  });

  it('되돌린 거래는 원 거래가 넣은 행마다 취소 행(C) — 원 거래는 되돌려졌으면 보내지 않는다', async () => {
    const sent: ReservedRow = {
      id: 77n, messageId: 3n, tableName: 'T_IF_RCV_MAT_MOVE_KO324', relayKey: 'PL11|MM4000-1|RESIN-1|A',
      values: { PLANT_CD: 'PL11', MAT_MOVE_NO: 'MM4000-1', ITEM_CD: 'RESIN-1', CREATE_TYPE: 'A' },
      statusCode: 'INSERTED', relayInfId: 9n, erpDocumentNo: null, erpErrorMessage: null,
    };

    const rows = await build({ reversal_of_transaction_id: 4000n }, [sent]);

    expect(rows).toEqual([{ table: expect.objectContaining({ name: 'T_IF_RCV_MAT_MOVE_KO324' }), values: sent.values, cancels: sent }]);
    expect(await build({ _count: { reversed_by_transactions: 1 } })).toEqual([]);
  });
});
