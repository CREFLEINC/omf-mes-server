/**
 * 묶음 라벨 목록 `GET /logistics/goods-issue-bundles`(POP P-01-02 · 사용자 결정 2026-12-23) — 대차 한 대로 보낸 출고의 품목마다 라벨 한 장.
 * 출고·분할 LOT 은 직접 넣는다 — 출고 확정 자체는 `logistics-picking-issue.e2e-spec.ts` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { MR_PREFIX, MaterialReturnFixture, TerminalSession, type ItemKey } from './support/material-return-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const LOGISTICS = 'logistics-01자재창고.json';
const BUNDLES = 'GET /logistics/goods-issue-bundles';

interface Bundle {
  goodsIssueId: number; qty: number; lots: { lotNo: string; qty: number }[]; labelLineId: number; labelLineNo: number;
  item: { itemId: number }; sourceWarehouse: { warehouseId: number }; labelIssue: { issueCount: number; lastPrintOutcomeCode: string | null } | null;
}
interface Line { lotId: bigint; qty: number; item?: ItemKey }

describe('묶음 라벨 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialReturnFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialReturnFixture(app, prisma);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  async function list(goodsIssueId: bigint, query: object = {}, session: TerminalSession = fx.warehousePop): Promise<Bundle[]> {
    const response = await fx.as(fx.http().get('/api/logistics/goods-issue-bundles').query({ plantId: Number(session.plantId), size: 200, ...query }), session).expect(200);
    expect(contractValidator(LOGISTICS, BUNDLES)(response.body)).toBe(true);
    return (response.body.items as Bundle[]).filter((row) => row.goodsIssueId === Number(goodsIssueId));
  }

  const splitRows = async (lotIds: bigint[], labelState = 'UNPRINTED'): Promise<string[]> => {
    const response = await fx.as(fx.http().get('/api/logistics/split-material-lots').query({ plantId: Number(fx.ids.plant), size: 200, labelState }), fx.warehousePop).expect(200);
    return (response.body.items as { lotId: number; rowKind: string }[]).filter((row) => lotIds.includes(BigInt(row.lotId))).map((row) => row.rowKind);
  };

  /** 자재 창고에서 생산 창고로 보낸 출고 한 건 — 줄 번호는 넣은 순서다. */
  async function send(lines: Line[], over: { bundled?: boolean; status?: string; cancelledAt?: Date } = {}) {
    const issue = await prisma.goods_issue.create({ data: {
      goods_issue_no: `${MR_PREFIX}-${fx.run}-BGI-${fx.next()}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER',
      source_document_id: 1n, source_warehouse_id: fx.ids.material, issued_at: new Date(), status_code: over.status ?? 'POSTED',
      cancelled_at: over.cancelledAt ?? null, bundled: over.bundled ?? true, destination_type_code: 'LOCATION', destination_id: fx.ids.whole3,
      goods_issue_line: { create: lines.map((line, index) => ({
        line_no: index + 1, item_id: fx.item(line.item ?? 'A'), lot_id: line.lotId, issue_qty: line.qty, uom_id: fx.ids.uom, source_location_id: fx.ids.m01,
      })) },
    }, include: { goods_issue_line: { orderBy: { line_no: 'asc' } } } });
    return { id: issue.goods_issue_id, lineIds: issue.goods_issue_line.map((line) => Number(line.goods_issue_line_id)) };
  }

  /** 라벨이 붙은 5개들이 박스에서 2개를 떼어 보낸 상태 — 박스에는 3개가 남았다. */
  async function openedBox(bundled: boolean) {
    const box = await fx.lot('A');
    await stock(box.lotId, 3);
    await label(box.lotId, 1, new Date(Date.now() - 60_000));
    const piece = await fx.lot('A', { parentLotId: box.lotId, source: ['GOODS_ISSUE_SPLIT', 1n] });
    const issue = await send([{ lotId: piece.lotId, qty: 2 }], { bundled });
    await prisma.lot.update({ where: { lot_id: piece.lotId }, data: { source_id: BigInt(issue.lineIds[0]), initial_qty: 2 } });
    return { box: box.lotId, piece: piece.lotId, issue };
  }

  const label = (lotId: bigint, seq: number, at: Date, failure?: string) => prisma.document_issue_log.create({ data: {
    document_type_code: 'MATERIAL_LOT_LABEL', target_type_code: 'LOT', target_id: lotId, lot_id: lotId, issue_seq: seq, issued_at: at,
    reissue_reason_code: seq === 1 ? null : 'DAMAGED', issued_worker_id: fx.pop.workerId, print_outcome_code: failure === undefined ? 'SUCCEEDED' : 'FAILED',
    print_failure_reason: failure ?? null, print_reported_at: new Date(), print_reported_worker_id: fx.pop.workerId,
  } });

  const stock = (lotId: bigint, qty: number, at = { warehouse_id: fx.ids.material, location_id: fx.ids.m01 }) => prisma.inventory_balance.create({ data: {
    legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: fx.ids.plant, ...at,
    item_id: fx.ids.itemA, lot_id: lotId, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWN', on_hand_qty: qty, uom_id: fx.ids.uom,
  } });

  it('한 출고에 두 품목을 실으면 품목마다 한 줄 — 박스 7개 32개가 합쳐지고 라벨 대상은 그 품목의 첫 줄이다', async () => {
    const b = await fx.lot('B');
    const boxes = await Promise.all(Array.from({ length: 7 }, () => fx.lot('A')));
    const issue = await send([{ lotId: b.lotId, qty: 10, item: 'B' }, ...boxes.map((box, index) => ({ lotId: box.lotId, qty: index === 6 ? 2 : 5 }))]);

    const rows = await list(issue.id);
    expect(rows.map((row) => [row.item.itemId, row.qty, row.lots.map((lot) => lot.qty), row.labelLineId, row.labelLineNo])).toEqual([
      [Number(fx.ids.itemB), 10, [10], issue.lineIds[0], 1],
      [Number(fx.ids.itemA), 32, [5, 5, 5, 5, 5, 5, 2], issue.lineIds[1], 2],
    ]);
    expect(rows[1]).toMatchObject({ destination: { systemRoleCode: 'WAREHOUSE_WHOLE' }, labelIssue: null });
  });

  it('POP 이 라벨을 찍으면 대기에서 빠지고, 인쇄가 실패하면 다시 나오고, 다시 찍으면 찍음으로 간다', async () => {
    const issue = await send([{ lotId: (await fx.lot('A')).lotId, qty: 5 }]);
    const post = (path: string, body: object) => fx.as(fx.http().post(`/api/app/document-issues${path}`), fx.warehousePop).set('Idempotency-Key', randomUUID()).send(body);
    const print = async (reason?: string): Promise<number> => (await post('', {
      documentTypeCode: 'GOODS_ISSUE_QR', targets: [{ targetTypeCode: 'GOODS_ISSUE_LINE', targetId: issue.lineIds[0] }],
      ...(reason === undefined ? {} : { reissueReasonCode: reason }),
    }).expect(201)).body.items[0].documentIssueLogId;

    expect(await list(issue.id)).toHaveLength(1);
    const logId = await print();
    expect(await list(issue.id)).toEqual([]);
    await post(`/${logId}:report-print`, { outcome: 'FAILED', failureReason: '용지 걸림' }).expect(200);
    expect(await list(issue.id)).toEqual([expect.objectContaining({ labelIssue: expect.objectContaining({ issueCount: 1, lastPrintOutcomeCode: 'FAILED' }) })]);
    expect(await list(issue.id, { labelState: 'PRINTED' })).toEqual([]);

    await print('DAMAGED');
    expect(await list(issue.id)).toEqual([]);
    expect(await list(issue.id, { labelState: 'PRINTED' })).toEqual([expect.objectContaining({ labelIssue: expect.objectContaining({ issueCount: 2 }) })]);
  });

  it('보통 출고와 취소 중이거나 취소한 출고는 나오지 않는다', async () => {
    const lot = await fx.lot('A');
    for (const over of [{ bundled: false }, { status: 'CANCEL_REQUESTED' }, { status: 'CANCELLED', cancelledAt: new Date() }]) {
      expect(await list((await send([{ lotId: lot.lotId, qty: 5 }], over)).id)).toEqual([]);
    }
  });

  it('창고가 지정된 POP 은 자기 창고 출고만 보고, 다른 공장 단말에는 나오지 않는다', async () => {
    const issue = await send([{ lotId: (await fx.lot('A')).lotId, qty: 5 }]);
    expect(await list(issue.id, { warehouseId: Number(fx.ids.material) })).toHaveLength(1);
    expect(await list(issue.id, { warehouseId: Number(fx.ids.g) })).toEqual([]);
    expect(await list(issue.id, {}, fx.pop)).toEqual([]);
    // 창고가 없는 단말은 공장으로만 갈린다.
    expect(await list(issue.id, {}, await fx.terminal('POP5', 'POP', fx.ids.plant, null))).toHaveLength(1);
    expect(await list(issue.id, {}, await fx.terminal('POP6', 'POP', fx.ids.plant2, null))).toEqual([]);
  });

  describe('분할 LOT 라벨 목록', () => {
    it('묶음으로 보낸 낱개는 빠지고 상자에 남은 3개는 그대로 나온다 — 보통 출고는 둘 다 나온다', async () => {
      const plain = await openedBox(false);
      expect(await splitRows([plain.piece, plain.box])).toEqual(['SPLIT', 'REMAINING_PARENT']);
      const cart = await openedBox(true);
      expect(await splitRows([cart.piece, cart.box])).toEqual(['REMAINING_PARENT']);
    });

    it('나누고 남은 박스도 묶음으로 보냈으면 도착한 뒤에 나오지 않는다 — 보통 출고면 나온다', async () => {
      const sendRest = async (bundled: boolean): Promise<bigint> => {
        const { box, piece } = await openedBox(bundled);
        await prisma.lot.update({ where: { lot_id: piece }, data: { created_at: new Date(Date.now() - 30_000) } });
        await send([{ lotId: box, qty: 3 }], { bundled });
        await prisma.inventory_balance.updateMany({ where: { lot_id: box }, data: { on_hand_qty: 0 } });
        await stock(box, 3, { warehouse_id: fx.ids.g, location_id: fx.ids.s01 });
        return box;
      };
      expect(await splitRows([await sendRest(true)])).toEqual([]);
      expect(await splitRows([await sendRest(false)])).toEqual(['REMAINING_PARENT']);
    });

    it('제 라벨을 쓰는 LOT 은 묶음으로 보냈어도 숨기지 않는다 — 이미 찍은 낱개, 도착한 뒤 뜯은 박스', async () => {
      const printed = await openedBox(true);
      await label(printed.piece, 1, new Date());
      expect(await splitRows([printed.piece], 'PRINTED')).toEqual(['SPLIT']);

      // 묶음으로 온 박스를 생산 창고에서 뜯고 남은 수량으로 다시 찍다가 인쇄에 실패했다.
      const box = await fx.lot('A');
      await label(box.lotId, 1, new Date(Date.now() - 60_000));
      const arrived = await send([{ lotId: box.lotId, qty: 5 }]);
      // 출고 시각은 이 PC 의 시계, 나눈 시각은 DB 의 시계다 — 몇 ms 차이로 순서가 뒤집히지 않게 벌린다.
      await prisma.goods_issue.update({ where: { goods_issue_id: arrived.id }, data: { issued_at: new Date(Date.now() - 30_000) } });
      await stock(box.lotId, 3, { warehouse_id: fx.ids.g, location_id: fx.ids.s01 });
      await fx.lot('A', { parentLotId: box.lotId, source: ['GOODS_ISSUE_SPLIT', BigInt(arrived.lineIds[0])] });
      await label(box.lotId, 2, new Date(Date.now() + 60_000), '용지 걸림');
      expect(await splitRows([box.lotId])).toEqual(['REMAINING_PARENT']);
    });

    it('출고를 취소하거나, 보낸 창고로 되돌아오거나, 반납하면 낱개 라벨이 다시 필요하다', async () => {
      const cancelled = await openedBox(true);
      await prisma.goods_issue.update({ where: { goods_issue_id: cancelled.issue.id }, data: { status_code: 'CANCELLED', cancelled_at: new Date() } });
      const sentBack = await openedBox(true);
      await stock(sentBack.piece, 2);
      const returned = await openedBox(true);
      const { workOrderId } = await fx.workOrder();
      await fx.issue(returned.piece, 2, workOrderId);
      expect(await splitRows([returned.piece])).toEqual([]);
      await fx.receive([{ lotId: returned.piece, returnQty: 1 }]).expect(201);

      for (const { piece } of [cancelled, sentBack, returned]) expect(await splitRows([piece])).toEqual(['SPLIT']);
    });
  });
});
