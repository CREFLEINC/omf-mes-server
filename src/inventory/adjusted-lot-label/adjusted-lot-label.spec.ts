import { Prisma } from '@prisma/client';

import type { DocumentIssueWriteService } from '../../app/document-issue/document-issue-write.service';
import type { DocumentIssueWriteContext } from '../../app/document-issue/document-issue-write-context';
import { ContractException } from '../../common/errors';
import { AdjustedLotLabelIssueService, remarksOf } from './adjusted-lot-label-issue.service';
import {
  AdjustedLotLabelQueryService,
  AdjustedLotRow,
  adjustedLotLabelView,
  adjustedLotsSql,
} from './adjusted-lot-label-query.service';
import type { PrismaService } from '../../prisma/prisma.service';

const row = (over: Partial<AdjustedLotRow> = {}): AdjustedLotRow => ({
  lot_id: 500n, lot_no: 'L-500', lot_type_code: 'MATERIAL',
  item_id: 9n, item_code: 'F534202801', item_name: '자재', uom_code: 'EA',
  qty: new Prisma.Decimal(320), locations: 'S230-A01',
  adjusted_at: new Date('2026-12-04T03:00:00Z'), inventory_adjustment_no: 'IA-1', inventory_count_id: null,
  reason_code: 'TRANSPORT_DAMAGE', reason_name: '운반 파손',
  posted_at: new Date('2026-12-04T03:00:01Z'),
  last_issue_seq: 1, last_outcome: 'SUCCEEDED', last_issued_at: new Date('2026-12-01T00:00:00Z'),
  printed_issued_at: new Date('2026-12-01T00:00:00Z'), printed_own: false,
  pending: true,
  ...over,
});

describe('수량 변경 라벨 목록 한 줄(omf-all-around#408)', () => {
  const none = { suppliers: new Map(), workOrders: new Map(), previous: new Map() };

  it('자재 LOT 은 자재 LOT 라벨, 지금 창고 재고·예전 라벨 수량·조정 사유를 싣는다', () => {
    const view = adjustedLotLabelView(row(), {
      ...none,
      suppliers: new Map([[500n, { code: 'SUP1', name: '공급사' }]]),
      previous: new Map([[500n, new Prisma.Decimal(500)]]),
    });
    expect(view).toMatchObject({
      lotId: 500, documentTypeCode: 'MATERIAL_LOT_LABEL', qty: 320, previousQty: 500, locationCode: 'S230-A01',
      adjustment: { inventoryAdjustmentNo: 'IA-1', reasonCode: 'TRANSPORT_DAMAGE', reasonName: '운반 파손', fromCount: false },
      supplier: { supplierCode: 'SUP1', supplierName: '공급사' }, workOrderNo: null,
      labelIssue: { lastIssueSeq: 1, lastPrintOutcomeCode: 'SUCCEEDED' },
    });
  });

  it('생산·반제품 LOT 은 생산 LOT 라벨이고, 라벨이 없으면 예전 수량·발행이 비어 있다', () => {
    const view = adjustedLotLabelView(row({ lot_type_code: 'WIP', last_issued_at: null, last_issue_seq: null, inventory_count_id: 3n }), {
      ...none, workOrders: new Map([[500n, 'WO-1']]),
    });
    expect(view).toMatchObject({ documentTypeCode: 'PRODUCTION_LOT_LABEL', previousQty: null, labelIssue: null, workOrderNo: 'WO-1', adjustment: { fromCount: true } });
  });

  it('출력 이력 비고에 실제 조정 사유와 조정 번호를 남긴다 — 실사 차이 조정은 「실사」를 붙인다', () => {
    expect(remarksOf(row())).toBe('수량 변경 라벨 · 운반 파손 · IA-1');
    expect(remarksOf(row({ inventory_count_id: 3n, reason_name: '정기 실사 차이 조정' }))).toBe('수량 변경 라벨 · 실사 · 정기 실사 차이 조정 · IA-1');
    expect(remarksOf(row({ reason_name: null }))).toBe('수량 변경 라벨 · TRANSPORT_DAMAGE · IA-1');
  });
});

describe('수량 변경 라벨 발행(omf-all-around#408)', () => {
  const context = { key: 'k', fingerprint: 'f', successStatus: 201, workerNo: '901545', terminalId: 21n } as DocumentIssueWriteContext;
  const scope = { plantId: 1n, warehouseId: 12n };
  const setup = (found: AdjustedLotRow[], stock: Prisma.Decimal | null = null) => {
    const issueWithin = jest.fn(async () => ({ items: [{ documentIssueLogId: 77, issueSeq: 2 }], issuedCount: 1 }));
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce(found)
        .mockResolvedValueOnce([{ qty: stock }]),
    } as unknown as Prisma.TransactionClient;
    const service = new AdjustedLotLabelIssueService({ issueWithin } as unknown as DocumentIssueWriteService);
    return { service, tx, issueWithin };
  };

  it('출력 대기 LOT 은 서버 사유 STOCK_ADJUSTMENT 와 조정 비고로 내고, 지금 창고 재고를 돌려준다', async () => {
    const { service, tx, issueWithin } = setup([row()]);
    await expect(service.issueWithin(tx, 500, { printerName: 'P1' }, scope, context)).resolves.toEqual({
      documentIssueLogId: 77, documentTypeCode: 'MATERIAL_LOT_LABEL', issueSeq: 2, lotNo: 'L-500', qty: 320,
    });
    expect(issueWithin).toHaveBeenCalledWith(tx, {
      documentTypeCode: 'MATERIAL_LOT_LABEL',
      targets: [{ targetTypeCode: 'LOT', targetId: 500, lotId: 500 }],
      reissueReasonCode: 'STOCK_ADJUSTMENT', printerName: 'P1', remarks: '수량 변경 라벨 · 운반 파손 · IA-1',
    }, context, { systemReissueReason: 'STOCK_ADJUSTMENT', terminalScopeChecked: true });
  });

  it('출력 완료 LOT 은 사람이 고른 사유가 있어야 다시 낸다', async () => {
    await expect(setup([row({ pending: false })]).service.issueWithin(setup([]).tx, 500, {}, scope, context)).rejects.toBeInstanceOf(ContractException);
    const { service, tx, issueWithin } = setup([row({ pending: false, lot_type_code: 'PRODUCTION' })]);
    await service.issueWithin(tx, 500, { reissueReasonCode: 'DAMAGED' }, scope, context);
    expect(issueWithin).toHaveBeenCalledWith(tx, expect.objectContaining({ documentTypeCode: 'PRODUCTION_LOT_LABEL', reissueReasonCode: 'DAMAGED' }),
      context, { terminalScopeChecked: true });
  });

  it('이 창고 재고가 0 이거나 조정된 LOT 이 아니면 내지 않는다', async () => {
    const empty = setup([], new Prisma.Decimal(0));
    await expect(empty.service.issueWithin(empty.tx, 500, {}, scope, context)).rejects.toMatchObject({
      response: { errors: [expect.objectContaining({ code: 'STATE_LOCKED', message: '재고가 없어 출력하지 않았습니다.' })] },
    });
    const other = setup([], new Prisma.Decimal(5));
    await expect(other.service.issueWithin(other.tx, 500, {}, scope, context)).rejects.toMatchObject({
      response: { errors: [expect.objectContaining({ code: 'INVALID' })] },
    });
    expect(empty.issueWithin).not.toHaveBeenCalled();
  });
});

describe('예전 라벨 수량(omf-all-around#408)', () => {
  it('사유를 골라 다시 찍은 이 화면 라벨도 그때 창고 재고로 다시 센다 — 처음 입고 라벨 수량으로 돌아가지 않는다', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ lot_id: 500n, delta: new Prisma.Decimal(-10) }]);
    const service = new AdjustedLotLabelQueryService({ $queryRaw: queryRaw } as unknown as PrismaService);
    const previousQtyOf = (service as unknown as {
      previousQtyOf: (rows: AdjustedLotRow[], warehouseId: bigint) => Promise<Map<bigint, Prisma.Decimal>>;
    }).previousQtyOf.bind(service);

    const previous = await previousQtyOf([row({ qty: new Prisma.Decimal(460), printed_own: true })], 12n);

    expect(previous.get(500n)?.toNumber()).toBe(470);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe('실사로 다시 맞춘 조정 뒤 수량 변경 라벨(omf-all-around#451)', () => {
  it('LOT 마다 가장 나중에 원장에 반영된 조정 하나를 싣고, 그 뒤 라벨이 없으면 출력 대기다', () => {
    const sql = adjustedLotsSql(1n, 12n);
    const text = sql.strings.join('?');

    // 반영(POSTED)만 본다 — 등록 · 반려 전표의 수량을 고쳐도 반영 전에는 줄이 서지 않는다.
    expect(text).toContain("a.status_code = 'POSTED'");
    expect(text).toContain('ORDER BY al.lot_id, COALESCE(t.created_at, a.updated_at) DESC');
    expect(text).toContain('x.last_issued_at < adj.posted_at');
    // 수량은 조정 수량이 아니라 지금 창고 재고 합이다 — 다시 맞춘 전표를 반영하면 실사 수량이 된다.
    expect(text).toContain('SUM(b.on_hand_qty) AS qty');
  });

  it('이 화면 라벨을 찍은 뒤 남은 차이 조정이 또 반영되면 예전 수량은 그때 재고, 수량은 지금 재고다', async () => {
    // 495 로 반영 → 라벨 → 다시 세어 493, 새 조정 -2 반영. 라벨 뒤 원장 증감 -2.
    const queryRaw = jest.fn().mockResolvedValue([{ lot_id: 500n, delta: new Prisma.Decimal(-2) }]);
    const service = new AdjustedLotLabelQueryService({ $queryRaw: queryRaw } as unknown as PrismaService);
    const previousQtyOf = (service as unknown as {
      previousQtyOf: (rows: AdjustedLotRow[], warehouseId: bigint) => Promise<Map<bigint, Prisma.Decimal>>;
    }).previousQtyOf.bind(service);
    const latest = row({ qty: new Prisma.Decimal(493), printed_own: true, inventory_adjustment_no: 'IA-NEW', inventory_count_id: 3n });

    const previous = await previousQtyOf([latest], 12n);
    const view = adjustedLotLabelView(latest, { suppliers: new Map(), workOrders: new Map(), previous });

    expect(view).toMatchObject({ qty: 493, previousQty: 495, adjustment: { inventoryAdjustmentNo: 'IA-NEW', fromCount: true } });
  });
});
