/**
 * 재고 직접 등록 엑셀 묶음(omf-all-around#495) — 코드로 보낸 줄을 실제 기준정보로 찾아 줄마다 오류를 돌려주고,
 * 묶음 · 등록 N건 · 결재 요청 1건을 한 트랜잭션으로 만든다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { seedRoute } from './approval-request.fixture';

const LOGIN_ID = 'e2e-sdb-probe';
const APPROVER_ID = 'e2e-sdb-approver';
const PASSWORD = '엑셀-묶음-비밀번호';
const PREFIX = 'SDBE2E';
const ROLE = 'E2E_SDB';
const APPROVER_ROLE = 'E2E_SDB_APPROVER';
const APPROVAL_TYPE = 'STOCK_DIRECT_REGISTRATION';
const MATERIAL_TAB = ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL', 'SEMI_FINISHED'];

interface LineResult {
  index: number;
  itemName: string | null;
  uomCode: string | null;
  lotTypeCode: string | null;
  warehouseName: string | null;
  qtyPerPackage: number | null;
  lotCount: number | null;
  errors: { field: string; code: string }[];
}

describe('재고 직접 등록 엑셀 묶음 — 검사 · 등록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let approverCookie: string[];
  let approverUserId: bigint;
  const routeIds: bigint[] = [];
  let plantId: number;
  let uomCode: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeMasters();
    cookie = await makeUser(LOGIN_ID, ROLE, 'W-01-17');
    approverCookie = await makeUser(APPROVER_ID, APPROVER_ROLE, 'W-CO-09');
    approverUserId = (await prisma.app_user.findUniqueOrThrow({ where: { login_id: APPROVER_ID } })).app_user_id;
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  const line = (over: Record<string, unknown> = {}) => ({
    itemCode: `${PREFIX}-RAW`, warehouseCode: `${PREFIX}-WH`, locationCode: `${PREFIX}-LEAF`, quantity: 10, ...over,
  });

  function validate(body: Record<string, unknown>): request.Test {
    return request(app.getHttpServer())
      .post('/api/inventory/stock-direct-registration-batches:validate')
      .set('Cookie', cookie)
      .send({ plantId, itemTypeCodes: MATERIAL_TAB, ...body });
  }

  const fieldsOf = (result: LineResult) => result.errors.map((error) => `${error.field}:${error.code}`);

  function register(body: Record<string, unknown>, key = randomUUID()): request.Test {
    return request(app.getHttpServer())
      .post('/api/inventory/stock-direct-registration-batches')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key)
      .send({ plantId, itemTypeCodes: MATERIAL_TAB, ...body });
  }

  const leftovers = async () => ({
    batches: await prisma.stock_direct_registration_batch.count({ where: { plant_id: BigInt(plantId) } }),
    rows: await prisma.stock_direct_registration.count({ where: { plant_id: BigInt(plantId) } }),
  });

  it('통과한 줄은 찾은 품목 · 단위 · 창고 · LOT 종류와 포장당 수량을 돌려주고, 아무것도 쓰지 않는다', async () => {
    const before = await prisma.stock_direct_registration.count();
    const response = await validate({ lines: [
      line({ quantity: 10, packageUomCode: uomCode, packageCount: 4 }),
      line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'PRODUCTION', quantity: 3 }),
    ] }).expect(200);

    expect(response.body).toMatchObject({ lineCount: 2, errorLineCount: 0 });
    const [material, semi] = response.body.lines as LineResult[];
    expect(material).toMatchObject({
      index: 0, itemName: '묶음검사원자재', uomCode, lotTypeCode: 'MATERIAL', warehouseName: '묶음검사창고', qtyPerPackage: 2.5, errors: [],
    });
    // 반제품을 생산으로 고르면 공정 투입(WIP)이 아니라 창고에 넣는 생산 LOT 이다.
    expect(semi).toMatchObject({ index: 1, lotTypeCode: 'PRODUCTION', errors: [] });
    expect(await prisma.stock_direct_registration.count()).toBe(before);
  });

  it('줄 오류 — 탭 범위 밖 품목 · 맨 아래가 아닌 위치 · 다른 창고 위치 · 빈 필수 칸 · 나누어떨어지지 않는 포장 · 생산 품목 포장 · 포장 한쪽만', async () => {
    const response = await validate({ lines: [
      line({ itemCode: `${PREFIX}-FG` }),
      line({ locationCode: `${PREFIX}-PARENT` }),
      line({ locationCode: `${PREFIX}-OTHER-LOC` }),
      { quantity: null },
      line({ quantity: 10, packageUomCode: uomCode, packageCount: 3 }),
      line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'PRODUCTION', packageUomCode: uomCode, packageCount: 2 }),
      line({ packageCount: 2 }),
      line({ itemCode: `${PREFIX}-NONE`, warehouseCode: `${PREFIX}-NOWH` }),
    ] }).expect(200);

    const lines = response.body.lines as LineResult[];
    expect(response.body.errorLineCount).toBe(8);
    expect(fieldsOf(lines[0])).toEqual(['itemCode:INVALID']);
    expect(fieldsOf(lines[1])).toEqual(['locationCode:INVALID']);
    expect(fieldsOf(lines[2])).toEqual(['locationCode:INVALID']);
    expect(fieldsOf(lines[3])).toEqual(['itemCode:REQUIRED', 'warehouseCode:REQUIRED', 'locationCode:REQUIRED', 'quantity:REQUIRED']);
    expect(fieldsOf(lines[4])).toEqual(['packageCount:INVALID']);
    expect(fieldsOf(lines[5])).toEqual(['packageUomCode:INVALID']);
    expect(fieldsOf(lines[6])).toEqual(['packageUomCode:REQUIRED']);
    // 창고를 못 찾으면 위치가 그 창고 것인지는 따지지 않는다.
    expect(fieldsOf(lines[7])).toEqual(['itemCode:INVALID', 'warehouseCode:INVALID']);
  });

  it('위치는 별칭으로도 적는다 — 별칭이 먼저이고, 다른 창고의 별칭은 찾지 못한다', async () => {
    const response = await validate({ lines: [
      line({ locationCode: `${PREFIX}-ALIAS-1-03` }),
      line({ locationCode: `${PREFIX}-ALIAS-OTHER` }),
    ] }).expect(200);
    const [byAlias, otherWarehouse] = response.body.lines as LineResult[];
    expect(byAlias.errors).toEqual([]);
    expect(otherWarehouse.errors).toEqual([expect.objectContaining({ field: 'locationCode', code: 'INVALID' })]);
  });

  it('자재창고 자재 줄은 박스 수와 상관없이 LOT 하나이고, 박스마다 번호를 매기는 품목만 박스마다 LOT 이다', async () => {
    const material = { warehouseCode: `${PREFIX}-MWH`, locationCode: `${PREFIX}-MLEAF` };
    const response = await validate({ lines: [
      line({ ...material, itemCode: `${PREFIX}-RAW-LOT`, quantity: 10 }),
      line({ ...material, itemCode: `${PREFIX}-RAW-LOT`, quantity: 4000 }),
      line({ ...material, itemCode: `${PREFIX}-RAW-BOX`, quantity: 10 }),
      line({ ...material, itemCode: `${PREFIX}-RAW-BOX`, quantity: 8 }),
      line({ ...material, quantity: 10 }),
      // 반제품도 자재 LOT 으로 들어오면 품목의 칸을 따르고, 생산 LOT 으로 고르면 나누지 않는다.
      line({ ...material, itemCode: `${PREFIX}-SEMI-BOX`, lotTypeCode: 'MATERIAL', quantity: 10 }),
      line({ ...material, itemCode: `${PREFIX}-SEMI-BOX`, lotTypeCode: 'PRODUCTION', quantity: 10 }),
    ] }).expect(200);
    const lines = response.body.lines as LineResult[];
    expect(lines.map((l) => l.lotCount)).toEqual([1, 1, 3, 2, 1, 3, 1]);
    expect(lines.every((l) => l.errors.length === 0)).toBe(true);
  });

  it('반제품 줄은 LOT 종류를 골라야 하고, 비우면 lotTypeCode 줄 오류다', async () => {
    const response = await validate({ lines: [
      line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'MATERIAL', quantity: 10, packageUomCode: uomCode, packageCount: 4 }),
      line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'PRODUCTION' }),
      line({ itemCode: `${PREFIX}-SEMI` }),
      line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: null }),
    ] }).expect(200);

    const lines = response.body.lines as LineResult[];
    expect(lines.map((result) => [result.lotTypeCode, fieldsOf(result)])).toEqual([
      ['MATERIAL', []], ['PRODUCTION', []], [null, ['lotTypeCode:REQUIRED']], [null, ['lotTypeCode:REQUIRED']],
    ]);
    // 자재 LOT 으로 고른 반제품은 원자재처럼 포장을 받는다.
    expect(lines[0].qtyPerPackage).toBe(2.5);
  });

  it('자재 품목에 생산, 완제품에 자재를 고르면 lotTypeCode 줄 오류다', async () => {
    const response = await validate({ itemTypeCodes: [...MATERIAL_TAB, 'FINISHED'], lines: [
      line({ lotTypeCode: 'PRODUCTION' }),
      line({ itemCode: `${PREFIX}-FG`, lotTypeCode: 'MATERIAL' }),
      line({ lotTypeCode: 'MATERIAL' }),
      line({ itemCode: `${PREFIX}-FG`, lotTypeCode: 'PRODUCTION' }),
      line({ itemCode: `${PREFIX}-FG` }),
    ] }).expect(200);

    const lines = response.body.lines as LineResult[];
    expect(lines.map((result) => [result.lotTypeCode, fieldsOf(result)])).toEqual([
      [null, ['lotTypeCode:INVALID']], [null, ['lotTypeCode:INVALID']], ['MATERIAL', []], ['PRODUCTION', []], ['PRODUCTION', []],
    ]);
  });

  it('생산창고 자재 줄에 포장을 넣으면 lotCount 가 포장 수다 — 다른 창고 · 포장 없는 줄 · 생산 LOT 은 1, 오류 줄은 null', async () => {
    const production = { warehouseCode: `${PREFIX}-PWH`, locationCode: `${PREFIX}-PLEAF` };
    const response = await validate({ lines: [
      line({ ...production, quantity: 1000, packageUomCode: uomCode, packageCount: 40 }),
      line({ quantity: 1000, packageUomCode: uomCode, packageCount: 40 }),
      line({ ...production, quantity: 1000 }),
      line({ ...production, itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'PRODUCTION' }),
      line({ ...production, quantity: 10, packageUomCode: uomCode, packageCount: 3 }),
    ] }).expect(200);

    expect((response.body.lines as LineResult[]).map((result) => result.lotCount)).toEqual([40, 1, 1, 1, null]);
  });

  it('생산창고 자재 줄의 포장 수가 200 을 넘으면 packageCount RANGE 줄 오류 — 다른 창고는 받는다', async () => {
    const response = await validate({ lines: [
      line({ warehouseCode: `${PREFIX}-PWH`, locationCode: `${PREFIX}-PLEAF`, quantity: 201, packageUomCode: uomCode, packageCount: 201 }),
      line({ warehouseCode: `${PREFIX}-PWH`, locationCode: `${PREFIX}-PLEAF`, quantity: 200, packageUomCode: uomCode, packageCount: 200 }),
      line({ quantity: 201, packageUomCode: uomCode, packageCount: 201 }),
    ] }).expect(200);

    const lines = response.body.lines as LineResult[];
    expect(lines.map((result) => [fieldsOf(result), result.lotCount])).toEqual([[['packageCount:RANGE'], null], [[], 200], [[], 1]]);
  });

  it('한 묶음이 만들 LOT 이 5,000개를 넘으면 검사 · 등록 모두 400 lines RANGE 이고 아무것도 남지 않는다', async () => {
    const bags = (n: number) => Array.from({ length: n }, () =>
      line({ warehouseCode: `${PREFIX}-PWH`, locationCode: `${PREFIX}-PLEAF`, quantity: 200, packageUomCode: uomCode, packageCount: 200 }));
    await validate({ lines: bags(25) }).expect(200);
    const refused = await validate({ lines: bags(26) }).expect(400);
    expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'lines', code: 'RANGE' })]);
    await register({ lines: bags(26) }).expect(400);
    expect(await leftovers()).toEqual({ batches: 0, rows: 0 });
  });

  it('5,000줄(옛 본문 한도 2mb 를 넘는 크기)까지 받고 5,001줄은 400 이다', async () => {
    const remarks = '기초 재고 박스 비고'.repeat(20);
    const lines = (n: number) => Array.from({ length: n }, (_, i) => line({ remarks: `${i + 1} ${remarks}` }));
    expect(Buffer.byteLength(JSON.stringify(lines(5000)))).toBeGreaterThan(2 * 1024 * 1024);
    const full = await validate({ lines: lines(5000) }).expect(200);
    expect(full.body).toMatchObject({ lineCount: 5000, errorLineCount: 0 });
    await validate({ lines: lines(5001) }).expect(400);
  });

  it('머리 값이 틀리면 400 — 없는 공장 · 받지 않는 품목 유형 · 모르는 사유', async () => {
    const plant = await validate({ plantId: 999_999_999, lines: [line()] }).expect(400);
    expect(plant.body.errors[0]).toMatchObject({ field: 'plantId', code: 'INVALID' });
    const types = await validate({ itemTypeCodes: ['RAW_MATERIAL', 'DEV'], lines: [line()] }).expect(400);
    expect(types.body.errors[0]).toMatchObject({ field: 'itemTypeCodes', code: 'INVALID' });
    await validate({ reasonCode: 'NO_SUCH_REASON', lines: [line()] }).expect(400);
  });

  it('결재선이 없으면 400 ROUTE_NOT_FOUND 이고 묶음 · 등록이 하나도 남지 않는다', async () => {
    const response = await register({ lines: [line(), line()] }).expect(400);
    expect(response.body.errors[0]).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
    expect(await leftovers()).toEqual({ batches: 0, rows: 0 });
  });

  it('한 줄이라도 틀리면 400 — 오류 칸은 lines[i].칸 이고 아무것도 남지 않는다', async () => {
    routeIds.push(await seedRoute(prisma, APPROVAL_TYPE, [approverUserId]));
    const response = await register({ lines: [line(), line({ locationCode: `${PREFIX}-PARENT` })] }).expect(400);
    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lines[1].locationCode', code: 'INVALID' })]);
    expect(await leftovers()).toEqual({ batches: 0, rows: 0 });
  });

  it('⭐ 묶음 하나 · 등록 N건 · 결재 요청 하나 — 줄은 처리 이력에 묶음 번호 · 묶음 결재 상태로 보이고, 결재함 이름은 「재고 직접 등록 · 묶음번호 (N줄)」', async () => {
    const created = await register({
      remarks: '기초 재고', lines: [line({ quantity: 10, packageUomCode: uomCode, packageCount: 4 }), line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'PRODUCTION', quantity: 3 })],
    }).expect(201);
    expect(created.body).toMatchObject({
      batchNo: expect.stringMatching(/^SDB-/), plantId, itemTypeCodes: MATERIAL_TAB, reasonCode: 'OPENING_STOCK',
      lineCount: 2, statusCode: 'PENDING', approvalStatusCode: 'PENDING', canDecide: false, postedAt: null,
    });
    const batchId: number = created.body.stockDirectRegistrationBatchId;

    const requests = await prisma.approval_request.findMany({ where: { target_type_code: 'STOCK_DIRECT_REGISTRATION_BATCH', target_id: BigInt(batchId) } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ approval_type_code: APPROVAL_TYPE, approval_request_id: BigInt(created.body.approvalRequestId) });

    const list = await request(app.getHttpServer()).get('/api/inventory/stock-direct-registrations')
      .query({ stockDirectRegistrationBatchId: batchId, sort: 'createdAt,asc' }).set('Cookie', cookie).expect(200);
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items[0]).toMatchObject({
      stockDirectRegistrationBatchId: batchId, batchNo: created.body.batchNo, lotTypeCode: 'MATERIAL', quantity: 10,
      packageCount: 4, qtyPerPackage: 2.5, statusCode: 'REGISTERED', approvalStatusCode: 'PENDING', approvalRequestId: created.body.approvalRequestId,
    });
    expect(list.body.items[1]).toMatchObject({ lotTypeCode: 'PRODUCTION', quantity: 3 });
    expect(list.body.statusCounts).toEqual({ PENDING: 2, REJECTED: 0, POSTED: 0 });

    const approval = await request(app.getHttpServer()).get(`/api/app/approval-requests/${created.body.approvalRequestId}`)
      .set('Cookie', cookie).expect(200);
    expect(approval.body.request.target.displayName).toBe(`재고 직접 등록 · ${created.body.batchNo} (2줄)`);
  });

  async function decide(approvalRequestId: number, action: 'approve' | 'reject', expected = 200): Promise<request.Response> {
    const current = await request(app.getHttpServer())
      .get(`/api/app/approval-requests/${approvalRequestId}`).set('Cookie', approverCookie).expect(200);
    return request(app.getHttpServer())
      .post(`/api/app/approval-requests/${approvalRequestId}:${action}`)
      .set('Cookie', approverCookie).set('Idempotency-Key', randomUUID()).set('If-Match', current.headers.etag as string)
      .send(action === 'reject' ? { comment: '수량 확인' } : {})
      .expect(expected);
  }

  const batchRows = (batchId: number) => prisma.stock_direct_registration.findMany({
    where: { stock_direct_registration_batch_id: BigInt(batchId) }, orderBy: { stock_direct_registration_id: 'asc' },
  });

  it('⭐ 저장이 실패하면 묶음과 등록 줄이 남지 않고, 같은 키로 다시 보내면 한 번만 등록한다', async () => {
    if (routeIds.length === 0) routeIds.push(await seedRoute(prisma, APPROVAL_TYPE, [approverUserId]));
    const key = randomUUID();

    await expectOnceAfterFailure(prisma, () => register({ lines: [line(), line()], reasonCode: 'OPENING_STOCK' }, key), 201, leftovers);
  });

  it('묶음 승인은 줄마다 LOT·검사 생략 기록·원장·잔고를 한 건 등록 반영과 똑같이 남긴다', async () => {
    const created = await register({ lines: [line({ quantity: 10, packageUomCode: uomCode, packageCount: 4 }), line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'PRODUCTION', quantity: 3 })] })
      .expect(201);
    const registered = await batchRows(created.body.stockDirectRegistrationBatchId);
    await decide(created.body.approvalRequestId, 'approve');

    const batch = await request(app.getHttpServer())
      .get(`/api/inventory/stock-direct-registration-batches/${created.body.stockDirectRegistrationBatchId}`).set('Cookie', cookie).expect(200);
    expect(batch.body).toMatchObject({ statusCode: 'POSTED', approvalStatusCode: 'APPROVED', postedAt: expect.any(String) });

    const rows = await batchRows(created.body.stockDirectRegistrationBatchId);
    expect(rows.map((row) => row.status_code)).toEqual(['POSTED', 'POSTED']);
    const lots = await prisma.lot.findMany({ where: { lot_id: { in: rows.map((row) => row.lot_id as bigint) } }, orderBy: { lot_id: 'asc' } });
    expect(lots.map((lot) => [lot.lot_type_code, lot.initial_qty.toNumber(), lot.source_type_code])).toEqual([
      ['MATERIAL', 10, APPROVAL_TYPE], ['PRODUCTION', 3, APPROVAL_TYPE],
    ]);
    expect(lots[0]).toMatchObject({ package_count: 4 });
    expect(lots[0].qty_per_package?.toNumber()).toBe(2.5);
    const balances = await prisma.inventory_balance.findMany({ where: { lot_id: { in: lots.map((lot) => lot.lot_id) } } });
    expect(balances.map((balance) => balance.on_hand_qty.toNumber()).sort()).toEqual([10, 3].sort());
    const skipped = await prisma.inspection_request.findMany({ where: { lot_id: { in: lots.map((lot) => lot.lot_id) } }, orderBy: { lot_id: 'asc' } });
    expect(skipped.map((inspection) => [inspection.status_code, inspection.skip_basis_code, inspection.inspection_type_code, inspection.inspection_request_no]))
      .toEqual([['SKIPPED', 'DEFAULT', 'IQC', rows[0].inspection_request_no], ['SKIPPED', 'DEFAULT', 'PQC', rows[1].inspection_request_no]]);
    // 한 건 반영처럼 정상 · 보류 없이 서고, 생산 LOT 만 실적 반영(ACTIVE)으로 태어난다.
    expect(lots.map((lot) => [lot.status_code, lot.source_id, lot.completed_at?.toISOString() ?? null])).toEqual([
      ['NORMAL', rows[0].stock_direct_registration_id, null], ['NORMAL', rows[1].stock_direct_registration_id, batch.body.postedAt],
    ]);
    expect(lots[1].lifecycle_status_code).toBe('ACTIVE');
    expect(await prisma.lot_hold.count({ where: { lot_id: { in: lots.map((lot) => lot.lot_id) } } })).toBe(0);
    // 원장은 등록 한 건에 거래 한 건 — 거래 번호 · 멱등 키 · 원천이 등록이다.
    const ledger = await prisma.inventory_transaction.findMany({
      where: { source_document_type_code: APPROVAL_TYPE, source_document_id: { in: rows.map((row) => row.stock_direct_registration_id) } },
      include: { inventory_transaction_line: true }, orderBy: { source_document_id: 'asc' },
    });
    expect(ledger.map((tx) => [tx.transaction_no, tx.idempotency_key, tx.transaction_type_code, tx.inventory_transaction_line.length]))
      .toEqual(rows.map((row) => [row.registration_no, `${APPROVAL_TYPE}:${row.registration_no}`, APPROVAL_TYPE, 1]));
    expect(ledger.map((tx) => [tx.inventory_transaction_line[0].lot_id, Number(tx.inventory_transaction_line[0].to_qty_after_transaction)]))
      .toEqual([[lots[0].lot_id, 10], [lots[1].lot_id, 3]]);
    expect(rows.map((row) => [row.lot_id, row.posted_at?.toISOString(), row.posted_by, row.version_no])).toEqual([
      [lots[0].lot_id, batch.body.postedAt, approverUserId, registered[0].version_no + 1],
      [lots[1].lot_id, batch.body.postedAt, approverUserId, registered[1].version_no + 1],
    ]);
  });

  it('⭐ 묶음 승인 — 생산창고 자재 줄은 봉지마다 LOT, 다른 창고 줄은 LOT 하나이고 등록의 LOT 칸은 첫 LOT 이다', async () => {
    const created = await register({ lines: [
      line({ warehouseCode: `${PREFIX}-PWH`, locationCode: `${PREFIX}-PLEAF`, quantity: 100, packageUomCode: uomCode, packageCount: 4 }),
      line({ quantity: 10, packageUomCode: uomCode, packageCount: 4 }),
    ] }).expect(201);
    await decide(created.body.approvalRequestId, 'approve');

    const rows = await batchRows(created.body.stockDirectRegistrationBatchId);
    const lotsOf = (row: (typeof rows)[number]) => prisma.lot.findMany({
      where: { source_type_code: APPROVAL_TYPE, source_id: row.stock_direct_registration_id }, orderBy: { lot_id: 'asc' },
    });
    const [bags, single] = [await lotsOf(rows[0]), await lotsOf(rows[1])];
    expect(bags.map((lot) => [lot.initial_qty.toNumber(), lot.package_count])).toEqual([[25, 1], [25, 1], [25, 1], [25, 1]]);
    expect(single.map((lot) => [lot.initial_qty.toNumber(), lot.package_count])).toEqual([[10, 4]]);
    expect(rows.map((row) => row.lot_id)).toEqual([bags[0].lot_id, single[0].lot_id]);
    const onHand = await prisma.inventory_balance.aggregate({ where: { lot_id: { in: bags.map((lot) => lot.lot_id) } }, _sum: { on_hand_qty: true } });
    expect(onHand._sum.on_hand_qty?.toNumber()).toBe(100);
    expect(await prisma.inspection_request.count({ where: { lot_id: { in: [...bags, ...single].map((lot) => lot.lot_id) } } })).toBe(5);
  });

  it('⭐ 묶음 승인 — 자재창고 LOT 에 박스 수와 소포장을 적는다. 소포장으로 안 나누어떨어지면 포장만 비운다', async () => {
    const material = { warehouseCode: `${PREFIX}-MWH`, locationCode: `${PREFIX}-MLEAF` };
    const created = await register({ lines: [
      line({ ...material, itemCode: `${PREFIX}-RAW-LOT`, quantity: 10 }),
      line({ ...material, itemCode: `${PREFIX}-RAW-LOT`, quantity: 9 }),
      line({ ...material, itemCode: `${PREFIX}-RAW-BOX`, quantity: 10 }),
    ] }).expect(201);
    await decide(created.body.approvalRequestId, 'approve');

    const rows = await batchRows(created.body.stockDirectRegistrationBatchId);
    const lots = await Promise.all(rows.map((row) => prisma.lot.findMany({
      where: { source_type_code: APPROVAL_TYPE, source_id: row.stock_direct_registration_id }, orderBy: { lot_id: 'asc' },
    })));
    // [LOT 수량, 박스 수, 박스당, 소포장 수, 소포장당]
    expect(lots.map((made) => made.map((lot) => [
      lot.initial_qty.toNumber(), lot.box_count, lot.qty_per_box?.toNumber(), lot.package_count, lot.qty_per_package?.toNumber(),
    ]))).toEqual([
      [[10, 3, 4, 5, 2]],
      [[9, 3, 4, null, undefined]],
      [[4, 1, 4, 2, 2], [4, 1, 4, 2, 2], [2, 1, 4, 1, 2]],
    ]);
  });

  it('결재 중 품목·창고·위치를 못 쓰게 되면 그 등록번호를 붙여 승인째 되돌린다', async () => {
    const created = await register({ lines: [line(), line({ locationCode: `${PREFIX}-SPARE` })] }).expect(201);
    const batchId: number = created.body.stockDirectRegistrationBatchId;
    const rows = await batchRows(batchId);
    const spare = await prisma.location.findFirstOrThrow({ where: { location_code: `${PREFIX}-SPARE` } });
    const refusedBy = async (registrationNo: string, change: () => Promise<unknown>, undo: () => Promise<unknown>) => {
      await change();
      try {
        const refused = await decide(created.body.approvalRequestId, 'approve', 400);
        expect(refused.body.errors[0].message).toMatch(new RegExp(`^${registrationNo}: `));
      } finally {
        await undo();
      }
    };

    // 결재 중에 둘째 줄의 위치를 끈다 · 둘째 줄 위치 밑에 하위가 생긴다 · 품목을 끈다 · 창고를 끈다.
    await refusedBy(rows[1].registration_no,
      () => prisma.location.update({ where: { location_id: spare.location_id }, data: { is_active: false } }),
      () => prisma.location.update({ where: { location_id: spare.location_id }, data: { is_active: true } }));
    const child = `${PREFIX}-SPARE-CHILD`;
    await refusedBy(rows[1].registration_no,
      () => prisma.location.create({ data: {
        warehouse_id: spare.warehouse_id, parent_location_id: spare.location_id, location_code: child, location_name: child,
      } }),
      () => prisma.location.deleteMany({ where: { location_code: child } }));
    await refusedBy(rows[0].registration_no,
      () => prisma.item.updateMany({ where: { item_code: `${PREFIX}-RAW` }, data: { is_active: false } }),
      () => prisma.item.updateMany({ where: { item_code: `${PREFIX}-RAW` }, data: { is_active: true } }));
    await refusedBy(rows[0].registration_no,
      () => prisma.warehouse.updateMany({ where: { warehouse_code: `${PREFIX}-WH` }, data: { is_active: false } }),
      () => prisma.warehouse.updateMany({ where: { warehouse_code: `${PREFIX}-WH` }, data: { is_active: true } }));

    expect((await batchRows(batchId)).map((row) => [row.status_code, row.lot_id])).toEqual([['REGISTERED', null], ['REGISTERED', null]]);
    expect(await prisma.lot.count({ where: { source_id: { in: rows.map((row) => row.stock_direct_registration_id) }, source_type_code: APPROVAL_TYPE } }))
      .toBe(0);
    const approval = await prisma.approval_request.findUniqueOrThrow({ where: { approval_request_id: BigInt(created.body.approvalRequestId) } });
    expect(approval.status_code).toBe('PENDING');
    // 되돌린 뒤에는 그대로 승인된다.
    await decide(created.body.approvalRequestId, 'approve');
    expect((await batchRows(batchId)).map((row) => row.status_code)).toEqual(['POSTED', 'POSTED']);
  });

  it('자재 LOT 으로 고른 반제품 줄은 승인하면 포장을 단 자재 LOT · IQC 검사 생략 기록을 남긴다', async () => {
    const created = await register({ lines: [
      line({ itemCode: `${PREFIX}-SEMI`, lotTypeCode: 'MATERIAL', quantity: 10, packageUomCode: uomCode, packageCount: 4 }),
    ] }).expect(201);
    await decide(created.body.approvalRequestId, 'approve');

    const [row] = await batchRows(created.body.stockDirectRegistrationBatchId);
    expect([row.status_code, row.lot_type_code]).toEqual(['POSTED', 'MATERIAL']);
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: row.lot_id as bigint }, include: { item: true } });
    expect([lot.item.item_type_code, lot.lot_type_code, lot.package_count, lot.qty_per_package?.toNumber(), lot.completed_at, lot.lifecycle_status_code])
      .toEqual(['SEMI_FINISHED', 'MATERIAL', 4, 2.5, null, null]);
    const skipped = await prisma.inspection_request.findMany({ where: { lot_id: lot.lot_id } });
    expect(skipped.map((inspection) => [inspection.status_code, inspection.inspection_type_code])).toEqual([['SKIPPED', 'IQC']]);
    const balance = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lot.lot_id } });
    expect(balance.on_hand_qty.toNumber()).toBe(10);
  });

  it('반려되면 어떤 줄도 반영하지 않고 묶음은 반려로 보인다', async () => {
    const created = await register({ lines: [line(), line()] }).expect(201);
    await decide(created.body.approvalRequestId, 'reject');

    const batch = await request(app.getHttpServer())
      .get(`/api/inventory/stock-direct-registration-batches/${created.body.stockDirectRegistrationBatchId}`).set('Cookie', cookie).expect(200);
    expect(batch.body).toMatchObject({ statusCode: 'REJECTED', approvalStatusCode: 'REJECTED', postedAt: null });
    expect((await batchRows(created.body.stockDirectRegistrationBatchId)).map((row) => [row.status_code, row.lot_id]))
      .toEqual([['REGISTERED', null], ['REGISTERED', null]]);
  });

  it('묶음에 든 등록은 한 건씩 고쳐 다시 상신할 수 없다 — 400 STATE_LOCKED', async () => {
    const created = await register({ lines: [line()] }).expect(201);
    const [row] = await prisma.stock_direct_registration.findMany({
      where: { stock_direct_registration_batch_id: BigInt(created.body.stockDirectRegistrationBatchId) },
    });
    const current = await request(app.getHttpServer())
      .get(`/api/inventory/stock-direct-registrations/${row.stock_direct_registration_id}`).set('Cookie', cookie).expect(200);
    const response = await request(app.getHttpServer())
      .put(`/api/inventory/stock-direct-registrations/${row.stock_direct_registration_id}`)
      .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', current.headers.etag as string)
      .send({ lotTypeCode: 'MATERIAL', itemId: Number(row.item_id), warehouseId: Number(row.warehouse_id),
        locationId: Number(row.location_id), quantity: 5, reasonCode: 'OPENING_STOCK' })
      .expect(400);
    // 묶음 줄은 자기 결재 요청이 없어 「반려된 등록만」 규칙으로도 막힌다 — 새 파일로 올리라는 문구가 나와야 한다.
    expect(response.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: expect.stringContaining('새 파일로') });
  });

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '묶음검사법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '묶음검사사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '묶음검사공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    plantId = Number(plant.plant_id);
    const warehouse = (code: string, name: string, type = 'RAW') => prisma.warehouse.create({ data: {
      plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: code, warehouse_name: name,
      warehouse_type_code: type, management_level_code: 'LOCATION',
    } });
    const main = await warehouse(`${PREFIX}-WH`, '묶음검사창고');
    const production = await prisma.warehouse.create({ data: {
      plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-PWH`, warehouse_name: '묶음검사생산창고',
      warehouse_type_code: 'PRODUCTION', management_level_code: 'LOCATION',
    } });
    const other = await warehouse(`${PREFIX}-WH2`, '묶음검사다른창고');
    const location = (warehouseId: bigint, code: string, parent: bigint | null = null, alias: string | null = null) => prisma.location.create({ data: {
      warehouse_id: warehouseId, location_code: code, location_name: code, location_type_code: 'BIN', parent_location_id: parent, alias_name: alias,
    } });
    const parent = await location(main.warehouse_id, `${PREFIX}-PARENT`);
    await location(main.warehouse_id, `${PREFIX}-CHILD`, parent.location_id);
    await location(main.warehouse_id, `${PREFIX}-LEAF`);
    await location(main.warehouse_id, `${PREFIX}-SPARE`, null, `${PREFIX}-ALIAS-1-03`);
    await location(other.warehouse_id, `${PREFIX}-OTHER-LOC`, null, `${PREFIX}-ALIAS-OTHER`);
    await location(production.warehouse_id, `${PREFIX}-PLEAF`);
    const material = await warehouse(`${PREFIX}-MWH`, '묶음검사자재창고', 'MATERIAL');
    await location(material.warehouse_id, `${PREFIX}-MLEAF`);

    const uom = await prisma.uom.findFirstOrThrow();
    uomCode = uom.uom_code;
    const item = (code: string, name: string, type: string) => prisma.item.create({ data: {
      item_code: code, item_name: name, item_type_code: type, base_uom_id: uom.uom_id, lot_controlled: true, negative_stock_allowed: false,
    } });
    await item(`${PREFIX}-RAW`, '묶음검사원자재', 'RAW_MATERIAL');
    for (const [code, name, boxNumbered, type] of [
      ['RAW-LOT', '묶음검사박스원자재', false, 'RAW_MATERIAL'], ['RAW-BOX', '묶음검사박스번호원자재', true, 'RAW_MATERIAL'],
      ['SEMI-BOX', '묶음검사박스번호반제품', true, 'SEMI_FINISHED'],
    ] as const) await prisma.item.create({ data: {
      item_code: `${PREFIX}-${code}`, item_name: name, box_numbered: boxNumbered, item_type_code: type, base_uom_id: uom.uom_id, lot_controlled: true,
      negative_stock_allowed: false, default_lot_storage_uom_id: uom.uom_id, default_production_lot_size: 4, default_package_uom_id: uom.uom_id, default_package_count: 2,
    } });
    await item(`${PREFIX}-SEMI`, '묶음검사반제품', 'SEMI_FINISHED');
    await item(`${PREFIX}-FG`, '묶음검사제품', 'FINISHED');
  }

  async function makeUser(loginId: string, roleCode: string, permission: string): Promise<string[]> {
    const user = await prisma.app_user.create({ data: { login_id: loginId, user_name: loginId, status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: roleCode, role_name: roleCode } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** 우리 접두어 · 우리 계정이 남긴 것만 지운다. */
  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const owners = `SELECT app_user_id FROM app.app_user WHERE login_id IN ('${LOGIN_ID}', '${APPROVER_ID}')`;
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.inventory_balance WHERE plant_id IN (${plants})`);
    // 재고원장 줄은 트리거가 DELETE 를 막는다 — 한 건 등록 스위트와 같은 TRUNCATE 로 비운다.
    await prisma.$executeRawUnsafe(`TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`);
    await prisma.$executeRawUnsafe(
      `DELETE FROM quality.inspection_request WHERE lot_id IN (SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants}))`,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.stock_direct_registration WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.stock_direct_registration_batch WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(`DELETE FROM trace.lot WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(
      `DELETE FROM app.approval_step WHERE approval_request_id IN
        (SELECT approval_request_id FROM app.approval_request WHERE requested_by IN (${owners}))`,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM app.approval_request WHERE requested_by IN (${owners})`);
    const ourRoutes = await prisma.$queryRawUnsafe<{ approval_route_id: bigint }[]>(
      `SELECT DISTINCT approval_route_id FROM app.approval_route_step WHERE approver_user_id IN (${owners})`,
    );
    routeIds.push(...ourRoutes.map((route) => route.approval_route_id));
    await prisma.$executeRawUnsafe(`DELETE FROM app.approval_route_step WHERE approver_user_id IN (${owners})`);
    if (routeIds.length > 0) {
      await prisma.approval_route.deleteMany({ where: { approval_route_id: { in: routeIds } } });
      routeIds.length = 0;
    }
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%' AND parent_location_id IS NOT NULL`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`);
    for (const loginId of [LOGIN_ID, APPROVER_ID]) {
      const target = await prisma.app_user.findUnique({ where: { login_id: loginId } });
      if (!target) continue;
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.notification.deleteMany({ where: { recipient_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    for (const code of [ROLE, APPROVER_ROLE]) {
      const role = await prisma.role.findUnique({ where: { role_code: code } });
      if (!role) continue;
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
