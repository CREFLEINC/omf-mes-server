/**
 * 공장간 이동 도착 검사의 조회(사용자 결정 2026-12-25) — 받는 공장의 수입검사 화면이 도착 검사를 입하 LOT 검사와 같은 목록 · 상세로 본다.
 * 도착 검사는 입하 LOT 이 아니라 LOT 묶음을 가리키므로, 공장 · 공급사 · LOT 조건과 표시 칸을 따로 푼다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'TAIV';
const REQUESTS = '/api/quality/inspection-requests';
type Row = Record<string, unknown>;

describe('공장간 이동 도착 검사 조회 (e2e)', () => {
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

  const get = (path: string) => request(app.getHttpServer()).get(path).set('Cookie', fx.cookie);
  const listed = async (query: string): Promise<Row[]> =>
    ((await get(`${REQUESTS}?inspectionTypeCode=IQC&itemId=${String(fx.ids.item)}&pageSize=100&${query}`).expect(200)).body as { items: Row[] }).items;
  const idsOf = (rows: Row[]) => rows.map((row) => row.inspectionRequestId);
  const transferOf = async (requestId: number) => (await prisma.inspection_request.findUniqueOrThrow({
    where: { inspection_request_id: BigInt(requestId) }, select: { inspection_request_no: true, stock_transfer: { select: { stock_transfer_id: true, stock_transfer_no: true } } },
  }));
  const draft = (requestId: number, lotIds: number[], verdict: 'ACCEPTED' | 'REJECTED' | 'HELD') =>
    fx.session(request(app.getHttpServer()).post('/api/quality/inspection-results')).send({
      inspectionRequestId: requestId, heldQty: verdict === 'HELD' ? lotIds.length * 10 : 0, uomId: Number(fx.ids.ea), inspectedAt: new Date().toISOString(), statusCode: 'DRAFT', inspectedQty: lotIds.length * 10,
      acceptedQty: verdict === 'ACCEPTED' ? lotIds.length * 10 : 0, rejectedQty: verdict === 'REJECTED' ? lotIds.length * 10 : 0, overallJudgmentCode: verdict, matchedLotIds: lotIds,
    }).expect(201);

  it('⭐ 수입검사 목록에서 받는 공장 · 원래 공급사 · LOT 으로 걸러지고, 줄에 이동 번호와 LOT 수가 나온다', async () => {
    const { inbound, arrival } = await fx.arrivedAtOtherPlant(3, 2);
    const far = await fx.otherPlant();
    const transfer = await transferOf(arrival.requestId);
    const supplier = await prisma.partner.findUniqueOrThrow({ where: { partner_id: inbound.supplierId } });

    // 받는 공장에는 도착 검사만, 보낸 공장에는 원래 입하 검사만 보인다 — LOT 이 넘어갔어도 입하 검사는 보낸 공장의 것이다.
    const atFar = await listed(`plantId=${String(far.plantId)}`);
    expect(idsOf(atFar)).toEqual([arrival.requestId]);
    expect(idsOf(await listed(`plantId=${String(fx.ids.plant)}`))).toContain(inbound.requestId);
    expect(idsOf(await listed(`plantId=${String(fx.ids.plant)}`))).not.toContain(arrival.requestId);
    expect(atFar[0]).toMatchObject({
      targetTypeCode: 'TRANSFER_ARRIVAL', stockTransferId: Number(transfer.stock_transfer?.stock_transfer_id), stockTransferNo: transfer.stock_transfer?.stock_transfer_no,
      fromPlantName: `${PREFIX} 공장`, lotCount: 2, previewJudgmentCode: null, confirmCycle: 1,
      supplierId: Number(inbound.supplierId), supplierCode: supplier.partner_code, supplierName: supplier.partner_name,
    });
    expect(atFar[0]).not.toHaveProperty('inboundLotId');

    expect(idsOf(await listed(`supplierId=${String(inbound.supplierId)}`)).sort()).toEqual([inbound.requestId, arrival.requestId].sort());
    // 넘어온 LOT 으로는 두 검사가 다 잡히고, 보낸 공장에 남은 LOT 으로는 원래 입하 검사만 잡힌다.
    expect(idsOf(await listed(`lotId=${String(arrival.lots[0].lotId)}`)).sort()).toEqual([inbound.requestId, arrival.requestId].sort());
    expect(idsOf(await listed(`lotId=${String(inbound.lots[2].lotId)}`))).toEqual([inbound.requestId]);
  });

  it('⭐ 상세에 이동 번호와 LOT별 판정이 나오고, 지금 결과로 확정하면 나올 판정이 목록과 같다', async () => {
    // 같은 입하 LOT 의 LOT 하나는 보낸 공장에 남긴다 — 상세에는 이 도착으로 받은 둘만 나와야 한다.
    const { arrival } = await fx.arrivedAtOtherPlant(3, 2);
    const [first, second] = arrival.lots.map((lot) => lot.lotId);
    await draft(arrival.requestId, [first], 'REJECTED');
    const transfer = await transferOf(arrival.requestId);

    const detail = (await get(`${REQUESTS}/${String(arrival.requestId)}`).expect(200)).body as Row & { lots: Row[]; results: Row[]; lotJudgments: Row[] };

    expect(detail).toMatchObject({ stockTransferNo: transfer.stock_transfer?.stock_transfer_no, lotCount: 2, previewJudgmentCode: 'REJECTED', nextResultSeqNo: 2, nonconformanceNo: null });
    expect(detail.lots.map((lot) => [lot.lotId, lot.lotQty, lot.statusCode, lot.goodsReceived])).toEqual([[first, 10, 'INSPECTION_PENDING', false], [second, 10, 'INSPECTION_PENDING', false]]);
    expect(detail.results).toEqual([expect.objectContaining({ seqNo: 1, overallJudgmentCode: 'REJECTED', matchedLotIds: [first] })]);
    expect(detail.lotJudgments.map((row) => [row.lotId, row.judgmentCode])).toEqual([[first, 'REJECTED'], [second, null]]);
    // 입하 LOT 검사의 칸은 싣지 않는다 — 도착 검사에는 입하 LOT 도 발주 배정도 없다.
    for (const key of ['inboundLotId', 'poAllocations', 'unallocatedQty', 'inboundLotVersionNo']) expect(detail).not.toHaveProperty(key);
    const [row] = await listed(`inspectionRequestId=${String(arrival.requestId)}&lotId=${String(first)}&plantId=${String((await fx.otherPlant()).plantId)}`);
    expect(row.previewJudgmentCode).toBe('REJECTED');
  });

  it('⭐ 쓰다 남은 LOT 이 넘어오면 상세의 LOT 수량은 도착한 수량이고 처음 포장은 내지 않는다 — 통째로 온 LOT 은 그대로다', async () => {
    const inbound = await fx.closedInbound(2);
    await fx.judge(inbound, 'ACCEPTED');
    for (const lot of inbound.lots) await fx.putaway(lot.lotId, fx.ids.normalLocation);
    await fx.finalize(inbound.inboundLotId);
    const [used, whole] = inbound.lots;
    await prisma.lot.updateMany({ where: { lot_id: { in: [BigInt(used.lotId), BigInt(whole.lotId)] } }, data: { package_uom_id: fx.ids.ea, package_count: 2, qty_per_package: 5 } });
    // 10 가운데 3 을 보낸 공장에서 쓰고 남은 7 을 넘긴다.
    await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(used.lotId), reasonCode: 'IQC_FAIL' }, [[used, 3]], 201, { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation });
    const sent = (await fx.sendToOtherPlant([used, whole], 201, [7, 10])).body as { stockTransfer: { stockTransferId: number } };
    const arrived = (await fx.arrive(sent.stockTransfer.stockTransferId)).body as { inspectionRequests: { inspectionRequestId: number }[] };

    const detail = (await get(`${REQUESTS}/${String(arrived.inspectionRequests[0].inspectionRequestId)}`).expect(200)).body as { lots: { lotId: number; lotQty: number; package: unknown }[] };

    const byLot = new Map(detail.lots.map((lot) => [lot.lotId, lot]));
    expect(byLot.get(used.lotId)).toMatchObject({ lotQty: 7, package: null });
    expect(byLot.get(whole.lotId)).toMatchObject({ lotQty: 10, package: { count: 2, qtyPerPackage: 5 } });
  });

  it('검사 이력의 넘어온 문서가 이동 전표이고, 첫 줄에 도착한 LOT 수와 수량이 나온다', async () => {
    const { arrival } = await fx.arrivedAtOtherPlant(2);
    const transfer = await transferOf(arrival.requestId);

    const history = (await get(`${REQUESTS}/${String(arrival.requestId)}/history`).expect(200)).body as { source: Row; requestEvents: Row[] };

    expect(history.source).toMatchObject({ targetTypeCode: 'TRANSFER_ARRIVAL', documentNo: transfer.stock_transfer?.stock_transfer_no });
    expect(history.requestEvents[0]).toMatchObject({ eventCode: 'REQUESTED', detail: '공장간 이동 도착 — 자재 관리 LOT 2개 · 20 EA' });
  });

  it('⭐ 불합격으로 선 부적합에 검사 번호 · 원래 공급사 · LOT별 불합격 결과가 나온다', async () => {
    const { inbound, arrival } = await fx.arrivedAtOtherPlant(2);
    await fx.judge(arrival, 'REJECTED');
    const nc = await prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
    const supplier = await prisma.partner.findUniqueOrThrow({ where: { partner_id: inbound.supplierId } });

    const view = (await get(`/api/quality/nonconformances/${String(nc.nonconformance_id)}`).expect(200)).body as Row & { lots: Row[] };

    expect(view).toMatchObject({
      inspectionRequestId: arrival.requestId, inspectionRequestNo: (await transferOf(arrival.requestId)).inspection_request_no,
      inboundLotId: null, supplierName: supplier.partner_name, unmatchedResults: [],
    });
    expect(view.lots.map((lot) => [lot.lotId, lot.rejectedResultCount])).toEqual(arrival.lots.map((lot) => [lot.lotId, 1]));
  });

  it('⭐ 도착 검사 결과의 불량 기록은 그 도착의 LOT 에만 달리고, 받는 공장의 IQC 공정으로 선다', async () => {
    const { inbound, arrival } = await fx.arrivedAtOtherPlant(3, 2);
    const far = await fx.otherPlant();
    const defectCodeId = Number(await fx.defectCode());
    await draft(arrival.requestId, [arrival.lots[0].lotId], 'REJECTED');
    const result = await prisma.inspection_result.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
    const send = (lotId?: number) => fx.session(request(app.getHttpServer()).post('/api/quality/defect-records')).send({
      sourceCode: 'IQC', defectCodeId, defectQty: 1, uomId: Number(fx.ids.ea), detectedAt: new Date().toISOString(), inspectionResultId: Number(result.inspection_result_id),
      ...(lotId === undefined ? {} : { lotId }),
    });

    const created = await send().expect(201);

    expect(created.body.lotId).toBe(arrival.lots[0].lotId);
    const iqcProcess = await prisma.process.findUniqueOrThrow({ where: { plant_id_process_code: { plant_id: far.plantId, process_code: 'IQC' } } });
    expect(created.body).toMatchObject({ occurrenceProcessId: Number(iqcProcess.process_id), detectionProcessId: Number(iqcProcess.process_id) });
    // 같은 입하 LOT 이지만 보낸 공장에 남은 LOT 은 이 도착 검사의 LOT 이 아니다.
    const refused = await send(inbound.lots[2].lotId).expect(400);
    expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID' })]);
  });

  it('⭐ 대시보드 검사 집계가 도착 검사를 받는 공장의 것으로 센다', async () => {
    const { inbound, arrival } = await fx.arrivedAtOtherPlant(2);
    const far = await fx.otherPlant();
    // LOT 하나는 보류, 뒤 결과로 다른 LOT 은 합격 — 검사의 종합 판정은 보류다(마지막 결과의 판정이 아니다).
    await draft(arrival.requestId, [arrival.lots[0].lotId], 'HELD');
    await draft(arrival.requestId, [arrival.lots[1].lotId], 'ACCEPTED');
    const { version_no: versionNo } = await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
    await fx.session(request(app.getHttpServer()).post(`${REQUESTS}/${String(arrival.requestId)}:confirm`)).send({ versionNo }).expect(200);
    const held = async (plantId: bigint) => ((await get('/api/app/dashboard-quality-lots').query({ plantId: String(plantId), status: 'INSPECTION_HELD', inspectionType: 'IQC' }).expect(200))
      .body as { items: { lotNo: string; counterpartName: string | null }[] }).items;
    const lotNo = (await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(arrival.lots[0].lotId) } })).lot_no;
    const supplier = await prisma.partner.findUniqueOrThrow({ where: { partner_id: inbound.supplierId } });

    // 보류로 확정된 도착 검사 한 건 — 받는 공장에만 잡히고, 상대처는 그 LOT 의 원래 공급사다.
    expect((await held(far.plantId)).filter((row) => row.lotNo === lotNo)).toEqual([expect.objectContaining({ counterpartName: supplier.partner_name })]);
    expect((await held(fx.ids.plant)).filter((row) => row.lotNo === lotNo)).toEqual([]);
  });

  it('확정을 취소하고 다시 검사한 도착 검사는 받는 공장의 IQC 재검사 수량에 든다', async () => {
    const far = await fx.otherPlant();
    const reinspected = async () => ((await get('/api/app/dashboard-summary').query({ plantId: String(far.plantId) }).expect(200))
      .body as { quality: { iqc: { fullReinspect: { inputQty: number } } } }).quality.iqc.fullReinspect.inputQty;
    const { arrival } = await fx.arrivedAtOtherPlant(1);
    await fx.judge(arrival, 'REJECTED');
    await fx.cancelConfirm(arrival.requestId);
    const before = await reinspected();

    await fx.judge(arrival, 'ACCEPTED', true);

    expect(await reinspected()).toBe(before + 10);
  });

  it('⭐ 도착 검사에 올린 파일은 그 도착의 LOT 에만 연결하고, 연결을 바꿀 수 있다', async () => {
    const { inbound, arrival } = await fx.arrivedAtOtherPlant(3, 2);
    const [first, second] = arrival.lots.map((lot) => lot.lotId);
    const uploader = await prisma.app_user.findFirstOrThrow({ where: { login_id: `${PREFIX}-ALL` } });
    const file = await prisma.attachment.create({ data: {
      target_type_code: 'INSPECTION_REQUEST', target_id: BigInt(arrival.requestId), file_name: `${PREFIX}-report.pdf`, storage_key: `${PREFIX}/report.pdf`,
      mime_type: 'application/pdf', file_size: 10n, uploaded_by: uploader.app_user_id,
    } });
    const link = (lotIds: number[]) => fx.session(request(app.getHttpServer()).post(`/api/app/attachments/${String(file.attachment_id)}:link-lots`)).send({ lotIds });

    // 같은 입하 LOT 이지만 보낸 공장에 남은 LOT 에는 붙이지 못한다.
    expect((await link([inbound.lots[2].lotId]).expect(400)).body.errors).toEqual([expect.objectContaining({ field: 'lotIds' })]);
    const linked = (await link([first]).expect(200)).body as { items: { attachmentId: number; targetId: number }[] };
    expect(linked.items.map((item) => item.targetId)).toEqual([first]);

    const relinked = await fx.session(request(app.getHttpServer()).post('/api/app/attachments:relink-lots'))
      .send({ inspectionRequestId: arrival.requestId, attachmentIds: linked.items.map((item) => item.attachmentId), lotIds: [second] }).expect(200);

    expect((relinked.body as { items: { targetId: number }[] }).items.map((item) => item.targetId)).toEqual([second]);
  });

  it('도착 검사도 검사 전에는 검사 기준을 최신으로 바꿀 수 있는 대상이다', async () => {
    const { arrival } = await fx.arrivedAtOtherPlant(1);

    const view = (await get(`${REQUESTS}/${String(arrival.requestId)}/plan-update`).expect(200)).body as Row;

    // 기준이 이미 최신이라 바꿀 것은 없다 — 「입하 자재의 검사 대기 건만」으로 막히지 않는다.
    expect(view).toMatchObject({ available: false, blockedReason: null });
    expect(view.latestVersionId).toBe(view.currentVersionId);
  });
});
