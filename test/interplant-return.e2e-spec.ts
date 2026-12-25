/**
 * 공장간 반송(사용자 결정 2026-12-25) — 다른 공장에서 받아 도착 검사에서 불합격한 자재를 「반품」 처분으로 보낸 공장의 불량창고에 돌려보낸다.
 * 준비물의 `plant` 가 보낸 공장, `otherPlant()` 가 받는(도착 검사를 한) 공장이다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { OutboxService } from '../src/core/outbox';
import { MoveDayCloser } from '../src/integration/erp/move-day/move-day-close';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'IPRT';

describe('공장간 반송 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, PREFIX);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 반송 반출까지 끝낸 상태 — 돌려주는 것은 반송 전표 id 다. */
  const returned = async (lotCount: number) => {
    const decided = await fx.returnDecided(lotCount);
    const sent = await fx.returnToSender(decided.decisionId, decided.arrival.lots);
    return { ...decided, returnTransferId: (sent.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId };
  };
  const DAY_MS = 86_400_000;
  /** 반송이 보낸 공장에 도착한 상태 — `home` 이 보낸 공장에 선 「돌아온 불량」 부적합이다. */
  const returnedHome = async (lotCount: number) => {
    const sent = await returned(lotCount);
    await fx.arrive(sent.returnTransferId);
    const home = await prisma.nonconformance.findFirstOrThrow({ where: { return_stock_transfer_id: BigInt(sent.returnTransferId) } });
    return { ...sent, home };
  };

  const returnsOf = (decisionId: number) => prisma.stock_transfer.findMany({ where: { return_decision_id: BigInt(decisionId) }, include: { stock_transfer_line: true } });

  describe('반송 반출', () => {
    it('⭐ 반품 처분의 LOT 을 보낸 공장 불량창고로 반송한다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(2);
      const far = await fx.otherPlant();
      const mark = await fx.erpMark();

      const sent = await fx.returnToSender(decisionId, arrival.lots);

      const [transfer] = await returnsOf(decisionId);
      expect(sent.body.stockTransfer).toEqual(expect.objectContaining({ stockTransferId: Number(transfer.stock_transfer_id), transferTypeCode: 'INTERPLANT_RETURN' }));
      expect(transfer.stock_transfer_line.map((line) => Number(line.lot_id)).sort()).toEqual(arrival.lots.map((lot) => lot.lotId).sort());
      // 반출 때도 도착 때도 ERP 로 보내지 않는다 — 하루 합산이 줍는 표시도 없다.
      expect(transfer.erp_move_daily).toBe(false);
      expect(await fx.erpRowsSince(mark)).toEqual([]);
      for (const lot of arrival.lots) {
        // 받는 공장 창고에서 빠져 보낸 공장 불량창고에 「이동 중」으로 서 있다. 도착 전이라 LOT 은 아직 받는 공장 소속이고 불량 그대로다.
        const balances = await prisma.inventory_balance.findMany({ where: { lot_id: BigInt(lot.lotId), on_hand_qty: { gt: 0 } } });
        expect(balances.map((row) => [row.warehouse_id, row.inventory_status_code, row.on_hand_qty.toNumber()])).toEqual([[fx.ids.defect, 'IN_TRANSIT', 10]]);
        expect(await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) }, select: { plant_id: true, status_code: true } }))
          .toEqual({ plant_id: far.plantId, status_code: 'DEFECTIVE' });
      }
    });

    it('다른 부적합의 LOT 이나 일부 수량은 400 이다', async () => {
      const mine = await fx.returnDecided(1);
      const other = await fx.returnDecided(1);

      const foreign = await fx.returnToSender(mine.decisionId, other.arrival.lots, 400);
      const partial = await fx.returnToSender(mine.decisionId, mine.arrival.lots, 400, {}, 4);

      expect(foreign.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', message: '이 반품 처분의 LOT 이 아닙니다.' })]);
      expect(partial.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].requestedQty', code: 'INVALID' })]);
      expect(await returnsOf(mine.decisionId)).toEqual([]);
    });

    it('받는 곳이 보낸 공장의 불량창고가 아니면 400 이다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(1);

      // 보낸 공장의 일반 창고 — 불합격 자재가 쓸 수 있는 재고 자리에 선다.
      const toNormal = await fx.returnToSender(decisionId, arrival.lots, 400, { toWarehouseId: Number(fx.ids.normal), toLocationId: fx.ids.normalLocation });

      expect(toNormal.body.errors).toEqual([expect.objectContaining({ field: 'toWarehouseId', message: '반송은 보낸 공장의 불량창고로만 보냅니다.' })]);
      expect(await returnsOf(decisionId)).toEqual([]);
    });

    it('반품 처분 없이는 반송하지 못하고, 반송이 아닌 이동에는 반품 처분을 싣지 못한다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(1);
      // 외부 공급사 입하의 반품 처분 — 돌려보낼 곳이 공급사다.
      const supplier = await fx.rejected(1);
      const supplierReturn = (await fx.decide(supplier.nonconformanceId, 'RETURN', 10)).body.dispositionDecisionId as number;

      const missing = await fx.returnToSender(null, arrival.lots, 400);
      const wrongKind = await fx.returnToSender(supplierReturn, arrival.lots, 400);
      const notReturn = await fx.returnToSender(decisionId, arrival.lots, 400, { transferTypeCode: 'NORMAL' });

      expect(missing.body.errors).toEqual([expect.objectContaining({ field: 'returnDecisionId', code: 'REQUIRED' })]);
      expect(wrongKind.body.errors).toEqual([expect.objectContaining({ field: 'returnDecisionId', message: '공장간 이동 도착 검사의 반품 처분이 아닙니다.' })]);
      expect(notReturn.body.errors).toEqual([expect.objectContaining({ field: 'returnDecisionId', message: '반송이 아닌 이동에는 반품 처분을 싣지 않습니다.' })]);
      expect(await returnsOf(decisionId)).toEqual([]);
    });

    it('⭐ 반송은 보낸 창고 PDA 가 반출 취소하지 못한다 — 반품 처분과 이어져 있다', async () => {
      const { arrival, returnTransferId } = await returned(1);
      const far = await fx.otherPlant();
      const terminal = await prisma.terminal.create({
        data: { terminal_code: `${PREFIX}-PDAF`, plant_id: far.plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: far.warehouseId },
      });
      await prisma.worker.create({ data: { worker_no: `${PREFIX}-WF`, worker_name: '받는 공장 작업자', business_unit_id: fx.ids.unit, plant_id: far.plantId, status_code: 'EMPLOYED' } });
      const token = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(far.plantId) });
      const transfer = await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: BigInt(returnTransferId) } });

      const cancelable = await request(app.getHttpServer()).get('/api/logistics/stock-transfers').query({ dispatchCancelableOnly: 'true', size: 100 }).set('Authorization', `Bearer ${token}`);
      const res = await request(app.getHttpServer()).post(`/api/logistics/stock-transfers/${String(returnTransferId)}:cancel`)
        .set('Authorization', `Bearer ${token}`).set('X-Worker-No', `${PREFIX}-WF`).set('Idempotency-Key', randomUUID())
        .send({ versionNo: transfer.version_no, cancelReason: '잘못 보냄' });
      // 준비물의 정리가 창고를 단말보다 먼저 지운다.
      await prisma.terminal.update({ where: { terminal_id: terminal.terminal_id }, data: { warehouse_id: null } });

      // 취소할 이동 목록에도 나오지 않는다.
      expect([cancelable.status, (cancelable.body as { items: unknown[] }).items]).toEqual([200, []]);
      expect([res.status, (res.body as { errors: { code: string }[] }).errors.map((error) => error.code)]).toEqual([400, ['TYPE_NOT_CANCELABLE']]);
      const balances = await prisma.inventory_balance.findMany({ where: { lot_id: BigInt(arrival.lots[0].lotId), on_hand_qty: { gt: 0 } } });
      expect(balances.map((row) => [row.warehouse_id, row.inventory_status_code, row.on_hand_qty.toNumber()])).toEqual([[fx.ids.defect, 'IN_TRANSIT', 10]]);
    });

    it('⭐ 반송을 받는 쪽이 받기 전에 보낸 창고로 되돌려도 ERP 재고이동이 나가지 않는다 — 반출 때 보낸 적이 없다', async () => {
      const { arrival, decisionId } = await returned(1);
      const [transfer] = await returnsOf(decisionId);
      const far = await fx.otherPlant();
      const mark = await fx.erpMark();

      await fx.session(request(app.getHttpServer()).post('/api/logistics/warehouse-movements/differences:resolve')).send({
        documentTypeCode: 'STOCK_TRANSFER', documentLineId: Number(transfer.stock_transfer_line[0].stock_transfer_line_id), versionNo: transfer.version_no,
        resolutionCode: 'RETURN_TO_SENDER', qty: 10, reason: `${PREFIX} 잘못 보낸 반송`, businessDate: fx.day, occurredAt: new Date().toISOString(),
      }).expect(201);

      const balances = await prisma.inventory_balance.findMany({ where: { lot_id: BigInt(arrival.lots[0].lotId), on_hand_qty: { gt: 0 } } });
      expect(balances.map((row) => [row.warehouse_id, row.on_hand_qty.toNumber()])).toEqual([[far.warehouseId, 10]]);
      expect(await fx.erpRowsSince(mark)).toEqual([]);
    });

    it('같은 LOT 을 두 번 반송하지 못한다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(2);
      await fx.returnToSender(decisionId, [arrival.lots[0]]);

      const again = await fx.returnToSender(decisionId, [arrival.lots[0]], 400);
      // 같은 처분의 남은 LOT 은 따로 보낼 수 있다.
      await fx.returnToSender(decisionId, [arrival.lots[1]]);

      expect(again.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', message: '이미 반송한 LOT 입니다.' })]);
      expect(await returnsOf(decisionId)).toHaveLength(2);
    });
  });

  describe('반송 도착', () => {
    it('⭐ 반송 도착하면 LOT 이 보낸 공장 소속이 되고 수입검사 의뢰가 서지 않는다', async () => {
      const { arrival, returnTransferId } = await returned(2);
      const lotIds = arrival.lots.map((lot) => BigInt(lot.lotId));

      const arrived = await fx.arrive(returnTransferId);

      expect(arrived.body.stockTransfer).toEqual(expect.objectContaining({ statusCode: 'POSTED', transferTypeCode: 'INTERPLANT_RETURN' }));
      // 받는 공장의 도착 검사가 이미 불합격으로 판정했다 — 돌아온 자재를 다시 검사 대기로 묶지 않는다.
      expect(arrived.body.inspectionRequests ?? []).toEqual([]);
      expect(await prisma.inspection_request.count({ where: { stock_transfer_id: BigInt(returnTransferId) } })).toBe(0);
      const lots = await prisma.lot.findMany({ where: { lot_id: { in: lotIds } }, select: { plant_id: true, status_code: true } });
      expect(lots).toEqual(lotIds.map(() => ({ plant_id: fx.ids.plant, status_code: 'DEFECTIVE' })));
    });

    it('불량창고에 불량 · 보류 재고로 들어온다', async () => {
      const { arrival, returnTransferId } = await returned(1);

      await fx.arrive(returnTransferId);

      // 받는 공장 일반 창고에서는 「정상」 잔액이었다 — 그대로 옮기면 불량창고에 쓸 수 있는 재고가 선다.
      const balances = await prisma.inventory_balance.findMany({ where: { lot_id: BigInt(arrival.lots[0].lotId), on_hand_qty: { gt: 0 } } });
      expect(balances.map((row) => [row.warehouse_id, row.quality_status_code, row.inventory_status_code, row.on_hand_qty.toNumber()]))
        .toEqual([[fx.ids.defect, 'DEFECTIVE', 'ON_HOLD', 10]]);
    });

    it('반송은 ERP 하루 합산에 실리지 않는다', async () => {
      const { arrival, returnTransferId } = await returned(1);
      const mark = await fx.erpMark();
      await fx.arrive(returnTransferId);

      await new MoveDayCloser(prisma, app.get(OutboxService)).close(new Date(Date.now() + 2 * DAY_MS));

      const lines = await prisma.stock_transfer_line.findMany({ where: { lot_id: BigInt(arrival.lots[0].lotId) }, include: { stock_transfer: true } });
      const receiptLineOf = (isReturn: boolean) => lines.find((line) => (line.stock_transfer.return_decision_id !== null) === isReturn)?.receipt_transaction_line_id as bigint;
      const sentMoves = async (lineId: bigint) => {
        const line = await prisma.inventory_transaction_line.findFirstOrThrow({ where: { inventory_transaction_line_id: lineId } });
        return prisma.integration_message.count({ where: { interface_code: 'IF-MAT-MOVE-SEND', target_type_code: 'INVENTORY_TRANSACTION', target_id: line.inventory_transaction_id } });
      };
      // 견줄 것: 처음 넘어올 때의 도착은 ERP 재고이동으로 나간다. 반송의 도착은 나가지 않는다.
      expect(await sentMoves(receiptLineOf(false))).toBe(1);
      expect(await sentMoves(receiptLineOf(true))).toBe(0);
      expect(await prisma.erp_move_day_line.count({ where: { inventory_transaction_line_id: receiptLineOf(true) } })).toBe(0);
      expect(await fx.erpRowsSince(mark)).toEqual([]);
    });
  });

  describe('돌아온 불량', () => {
    it('⭐ 반송이 보낸 공장에 도착한 뒤에도 받는 공장의 도착 검사 상세는 그 확정이 만든 부적합을 가리킨다', async () => {
      const { arrival, nonconformanceId, home } = await returnedHome(1);
      const origin = await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: nonconformanceId } });
      expect(home.inspection_request_id).toBe(BigInt(arrival.requestId));

      const detail = (await fx.http.get(`/api/quality/inspection-requests/${String(arrival.requestId)}`).set('Cookie', fx.cookie).expect(200)).body as Record<string, unknown>;

      expect(detail).toMatchObject({ nonconformanceId: Number(nonconformanceId), nonconformanceNo: origin.nonconformance_no });
    });

    it('⭐ 반송 도착하면 보낸 공장에 받은 LOT 을 담은 판정 대기 부적합이 하나 선다', async () => {
      const { arrival, nonconformanceId, returnTransferId } = await returned(2);
      const origin = await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: nonconformanceId } });

      // 둘째 줄은 받지 않는다 — 받지 않은 LOT 은 받는 공장 소속 그대로 이동 중에 남고 부적합에도 담기지 않는다.
      await fx.arrive(returnTransferId, [10, 0]);

      const homes = await prisma.nonconformance.findMany({ where: { return_stock_transfer_id: BigInt(returnTransferId) }, include: { nonconformance_lot: true } });
      expect(homes).toHaveLength(1);
      const [home] = homes;
      expect(home.status_code).toBe('PENDING_DECISION');
      // 불량을 찾은 검사는 받는 공장의 도착 검사다 — 그 의뢰를 물려받고, 원래 부적합 번호를 설명에 남긴다. 선별로 생긴 부적합은 아니다.
      expect(home.inspection_request_id).toBe(BigInt(arrival.requestId));
      expect(home.source_nonconformance_id).toBeNull();
      expect(home.description).toBe(`공장간 반송(${origin.nonconformance_no}) — ${origin.description}`);
      expect(home.nonconformance_lot.map((row) => [Number(row.lot_id), row.affected_qty.toNumber()])).toEqual([[arrival.lots[0].lotId, 10]]);
      // 받는 공장의 반품 처분이 닫은 수입검사 대기 보류를 다시 건다 — 공급사 입하에서 불합격해 불량창고에 있는 LOT 과 같은 모양이다.
      const openHolds = (lotId: number) => prisma.lot_hold.findMany({ where: { lot_id: BigInt(lotId), released_at: null }, select: { reason_code: true } });
      expect(await openHolds(arrival.lots[0].lotId)).toEqual([{ reason_code: 'INCOMING_INSPECTION_WAIT' }]);
      expect(await openHolds(arrival.lots[1].lotId)).toEqual([]);
      // 받는 공장의 원래 부적합은 그대로 닫혀 있다.
      expect(origin.status_code).toBe('DECIDED');
    });

    it('폐기하면 폐기 출고까지 가고 ERP 로 나가지 않는다', async () => {
      const { arrival, home } = await returnedHome(1);
      const [lot] = arrival.lots;
      const mark = await fx.erpMark();

      const scrap = (await fx.decide(home.nonconformance_id, 'SCRAP', 10)).body.dispositionDecisionId as number;
      await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[lot, 10]]);

      expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) } })).status_code).toBe('SCRAPPED');
      expect(await prisma.lot_hold.count({ where: { lot_id: BigInt(lot.lotId), released_at: null } })).toBe(0);
      expect(await fx.stockOf(lot.lotId)).toEqual([]);
      // ERP 는 이 자재가 받는 공장에 있다고 안다(반송을 올리지 않았다) — 보낸 공장의 폐기(I96)를 올리면 없는 재고를 뺀다.
      expect(await fx.erpRowsSince(mark)).toEqual([]);
    });

    it('공급사 반품하면 P/O 받은 수량은 그대로다', async () => {
      const { inbound, arrival, home } = await returnedHome(1);
      const [lot] = arrival.lots;
      const receivedQty = async () => (await prisma.purchase_order_line.findUniqueOrThrow({ where: { purchase_order_line_id: inbound.orderLineId } })).received_qty.toNumber();
      const before = await receivedQty();
      const mark = await fx.erpMark();

      const decisionId = (await fx.decide(home.nonconformance_id, 'RETURN', 10)).body.dispositionDecisionId as number;
      await fx.supplierReturn(inbound, [[lot, 10]], { decisionId });

      expect(await fx.stockOf(lot.lotId)).toEqual([]);
      // 입고 마감(구매입고 송신)이 끝난 자재다 — ERP 가 받은 것으로 아는 수량을 MES 만 되돌리지 않는다.
      expect(await receivedQty()).toBe(before);
      expect(await fx.inboundLotDetail(inbound.inboundLotId)).toMatchObject({ returnedQty: 0, unallocatedQty: 0 });
      expect(await fx.erpRowsSince(mark)).toEqual([]);
    });

    it('정상으로 처분하면 재고 재등록으로 일반 창고에 돌아온다 — ERP 로 나가지 않는다', async () => {
      const { arrival, home } = await returnedHome(1);
      const [lot] = arrival.lots;
      const mark = await fx.erpMark();

      const decisionId = (await fx.decide(home.nonconformance_id, 'NORMAL', 10)).body.dispositionDecisionId as number;
      await fx.reinstate(lot.lotId, decisionId, 10, 201, 'RETEST_PASS');

      expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) } })).status_code).toBe('NORMAL');
      expect(await fx.stockOf(lot.lotId)).toEqual([['normal', 'NORMAL', 10]]);
      expect(await prisma.lot_hold.count({ where: { lot_id: BigInt(lot.lotId), released_at: null } })).toBe(0);
      expect(await fx.erpRowsSince(mark)).toEqual([]);
    });

    it('재작업 · 선별 · 특채는 400 이고, 공급사에서 받지 않은 자재는 반품도 400 이다', async () => {
      const { arrival, home } = await returnedHome(1);
      const [lot] = arrival.lots;
      const only = '다른 공장에서 돌아온 불량은 폐기, 반품, 정상으로만 처분합니다.';

      const rework = await fx.decide(home.nonconformance_id, 'REWORK', 10, 400);
      const sort = await fx.session(fx.http.post(`/api/quality/nonconformances/${String(home.nonconformance_id)}/disposition-decisions`))
        .set('If-Match', `W/"${String(home.version_no)}"`).send({ dispositionTypeCode: 'SORT', lotIds: [lot.lotId], goodQty: 8, defectQty: 2, reason: '선별' }).expect(400);
      const concession = await fx.session(fx.http.post('/api/quality/concessions'))
        .send({ nonconformanceId: Number(home.nonconformance_id), lotId: lot.lotId, approvedQty: 10, uomId: Number(fx.ids.ea), validFrom: fx.day, reason: '특채' }).expect(400);
      // 입하를 거치지 않은 LOT(직접 등록 · 생산품)이 넘어갔다 돌아온 경우 — 돌려보낼 공급사가 없다.
      await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { inbound_lot_id: null } });
      const noSupplier = await fx.decide(home.nonconformance_id, 'RETURN', 10, 400);

      expect(rework.body.errors).toEqual([expect.objectContaining({ field: 'dispositionTypeCode', message: only })]);
      expect(sort.body.errors).toEqual([expect.objectContaining({ field: 'dispositionTypeCode' })]);
      expect(concession.body.errors).toEqual([expect.objectContaining({ field: 'nonconformanceId', message: only })]);
      expect(noSupplier.body.errors).toEqual([expect.objectContaining({ field: 'dispositionTypeCode', message: '공급사에서 받은 자재가 아니라 반품할 수 없습니다.' })]);
      expect(await prisma.disposition_decision.count({ where: { nonconformance_id: home.nonconformance_id } })).toBe(0);
    });
  });

  describe('조회', () => {
    const get = async (path: string) => (await fx.http.get(`/api${path}`).set('Cookie', fx.cookie).expect(200)).body;
    const decisionOf = (decisionId: number) => get(`/quality/disposition-decisions/${String(decisionId)}`);
    const pendingIds = async (nonconformanceId: number | bigint) =>
      ((await get(`/quality/disposition-decisions?actionPending=true&nonconformanceId=${String(nonconformanceId)}`)).items as { dispositionDecisionId: number }[])
        .map((row) => row.dispositionDecisionId);

    it('⭐ 반송이 다 도착하면 받는 공장의 반품 처분이 완료로 보인다', async () => {
      const decided = await fx.returnDecided(2);
      // 반송 전 — 반송으로 내보낼 반품이고, 아직 할 일이 남았다.
      expect(await decisionOf(decided.decisionId)).toMatchObject({ returnMethodCode: 'INTERPLANT_RETURN', followUpStatusCode: 'NOT_STARTED', followUpQty: 0, disposalRequested: false });
      expect(await pendingIds(decided.nonconformanceId)).toEqual([decided.decisionId]);

      const sent = await fx.returnToSender(decided.decisionId, decided.arrival.lots);
      const returnTransferId = (sent.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId;
      // 반출했다 — 받는 공장이 할 일은 끝났지만 보낸 공장에 닿기 전이라 진행은 그대로다.
      expect(await decisionOf(decided.decisionId)).toMatchObject({ followUpStatusCode: 'NOT_STARTED', followUpQty: 0, disposalRequested: true });
      expect(await pendingIds(decided.nonconformanceId)).toEqual([]);

      await fx.arrive(returnTransferId);
      expect(await decisionOf(decided.decisionId)).toMatchObject({ returnMethodCode: 'INTERPLANT_RETURN', followUpStatusCode: 'COMPLETED', followUpQty: 20 });
    });

    it('돌아온 불량의 반품 처분은 공급사 반품으로 보인다', async () => {
      const { home } = await returnedHome(1);
      const decision = await fx.decide(home.nonconformance_id, 'RETURN', 10);

      expect(await decisionOf((decision.body as { dispositionDecisionId: number }).dispositionDecisionId))
        .toMatchObject({ returnMethodCode: 'SUPPLIER_RETURN', followUpStatusCode: 'NOT_STARTED', disposalRequested: false });
    });

    it('⭐ 돌아온 불량은 판정 의뢰 목록(이 공장의 검사 건에 묶이지 않은 부적합)에 나온다', async () => {
      const { home, nonconformanceId } = await returnedHome(1);

      const listed = (await fx.session(fx.http.get('/api/quality/nonconformances')).query({
        withoutInspectionRequestOnly: true, itemId: Number(fx.ids.item), size: 100,
        openedFrom: new Date(Date.now() - DAY_MS).toISOString(), openedTo: new Date(Date.now() + DAY_MS).toISOString(),
      }).expect(200)).body.items as { nonconformanceId: number }[];

      // 받는 공장에서 검사해 선 원래 부적합은 검사 화면에서 처분한다 — 이 목록에 안 나온다.
      const ids = listed.map((row) => row.nonconformanceId);
      expect(ids).toContain(Number(home.nonconformance_id));
      expect(ids).not.toContain(Number(nonconformanceId));
    });

    it('⭐ 돌아온 불량 건에 반송 전표와 원래 건이 보이고, 반송 전표에 돌아온 불량 건이 보인다', async () => {
      const { arrival, decisionId, nonconformanceId, returnTransferId } = await returned(1);
      const lotId = BigInt(arrival.lots[0].lotId);
      const rejectedNotices = () => prisma.notification_event.findMany({
        where: { event_type_code: 'IQC_INSPECTION_REJECTED', aggregate_type_code: 'LOT', aggregate_id: lotId }, orderBy: { notification_event_id: 'asc' },
      });
      const noticesBefore = (await rejectedNotices()).length;
      // 도착 전 — 반송 전표에 반품 처분만 보인다.
      expect((await get(`/logistics/stock-transfers/${String(returnTransferId)}`)).stockTransfer)
        .toMatchObject({ transferTypeCode: 'INTERPLANT_RETURN', returnDecisionId: decisionId, returnNonconformanceId: null, returnNonconformanceNo: null });

      const arrived = (await fx.arrive(returnTransferId)).body as { stockTransfer: Record<string, unknown> };

      const home = await prisma.nonconformance.findFirstOrThrow({ where: { return_stock_transfer_id: BigInt(returnTransferId) } });
      const origin = await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: nonconformanceId } });
      const transfer = await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: BigInt(returnTransferId) } });
      const link = { returnDecisionId: decisionId, returnNonconformanceId: Number(home.nonconformance_id), returnNonconformanceNo: home.nonconformance_no };
      expect(arrived.stockTransfer).toMatchObject(link);
      expect((await get(`/logistics/stock-transfers/${String(returnTransferId)}`)).stockTransfer).toMatchObject(link);
      expect(((await get(`/logistics/stock-transfers?transferTypeCode=INTERPLANT_RETURN`)).items as { stockTransferId: number }[])
        .find((row) => row.stockTransferId === returnTransferId)).toMatchObject(link);

      expect(await get(`/quality/nonconformances/${String(home.nonconformance_id)}`)).toMatchObject({
        returnStockTransferId: returnTransferId, returnStockTransferNo: transfer.stock_transfer_no,
        returnedFromNonconformanceId: Number(origin.nonconformance_id), returnedFromNonconformanceNo: origin.nonconformance_no,
        sortedFromNonconformanceId: null,
      });
      // 받는 공장의 원래 건은 돌아온 불량이 아니다.
      expect(await get(`/quality/nonconformances/${String(origin.nonconformance_id)}`))
        .toMatchObject({ returnStockTransferId: null, returnStockTransferNo: null, returnedFromNonconformanceId: null, returnedFromNonconformanceNo: null });
      // 보낸 공장의 담당자에게 불합격 자재가 돌아왔다고 알린다.
      const notices = await rejectedNotices();
      expect(notices).toHaveLength(noticesBefore + 1);
      expect(notices[notices.length - 1].payload).toMatchObject({ receipt_no: transfer.stock_transfer_no, lot_no: arrival.lots[0].lotNo });
    });
  });
});
