/**
 * 공정 인계 3건 — 조회 2건(I-25 PR ①) + 확정 등록 1건(PR ②).
 *
 * ⭐ 조회가 보는 인계는 **직접 INSERT** 한다(PR ① 픽스처). 등록이 만드는 인계는 **실제 쓰기**로
 *    만들고 «조회로» 되읽는다 — PR ① 이 남긴 숙제(Minor-3)가 그 자리다: `received_at` 을 채운
 *    행이 0 이라 「헤더 8칸」 경로가 안 돌았다. ⛔ 그 행을 픽스처로 위조하지 않는다.
 * ⭐ 등록은 **별도 W/O 쌍**(woC→woD)을 쓴다 — 조회 픽스처(woA·woB)에 섞이면 PR ① 의 배열
 *    단언이 실행 순서에 매인다.
 * ⭐ 응답은 키 집합이 아니라 **`toEqual` 로 값까지** 못박는다 — 계약이 int64 로만 선언해
 *    「어느 물리 칸에서 왔나」를 ajv 가 못 본다(§7-1 ⓑ · PR ① 리뷰).
 * ⛔ `TRUNCATE` 를 쓰지 않는다 — 원장 행을 한 건도 만들지 않는다(I-25 §4-1 ⛔ 없는 것).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-oh-probe';
const PASSWORD = 'OH-공정인계-비밀번호';
const PREFIX = 'OHE2E';
const HANDOVERS = '/api/production/operation-handovers';
const T1 = '2026-09-08T01:00:00.000Z';
const T2 = '2026-09-08T03:00:00.000Z';
/** `statusCode` 는 `x-no-code-key` 다 — 서버가 대조하지 않는 자유 문자다(§1-5). */
const STATUS_MAIN = 'HANDED_OVER';
const STATUS_OTHER = 'CUSTOM_STATUS';
/** 등록 전용 — 조회 픽스처의 두 시각(T1·T2)과 «다른» 날짜다(채번 기간 키가 이 날짜다). */
// ⭐ «과거» 시각으로 고정한다. 실행 날짜와 같아지면 「채번 기간 키가 handedOverAt 에서
//    온다」를 지켜보는 단언이 서버시각 변이를 못 잡는다(PR #440 리뷰 Minor-2).
const HANDED_OVER_AT = '2026-09-01T04:05:06.000Z';
/** `mdm.worker` 에 실재해야 한다 — 없는 사번은 400 `INVALID` 갈래다(§4-1 ①). */
const WORKER_NO = `${PREFIX}-W1`;

function validator(operation: string, status = 200): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/production-02생산실행.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${status}/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('공정 인계 3건 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];

  let woAId: number;
  let woBId: number;
  /** 등록 전용 — 등록은 닫혔다(409 · 피처 016). 본문을 채우는 W/O 쌍이다. */
  let woCId: number;
  let woDId: number;
  let lotAId: number;
  let lotBId: number;
  let uomId: number;
  /** ho1·ho2 동률(T1) · ho3 다른 시각(T2) · ho4 반대 방향(from↔to) · ho5 다른 statusCode. */
  let ho1Id: number;
  let ho2Id: number;
  let ho3Id: number;
  let ho4Id: number;
  let ho5Id: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    // 자가 치유 — 앞 회차가 죽어 남긴 행을 먼저 지운다.
    await cleanup();
    await makeFixtures();
    cookie = await login(LOGIN_ID, null, []);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('목록 200 + 응답 키 집합(헤더 7칸 · receivedAt 은 전 행 NULL 이라 빠진다 · 라인 4칸)', async () => {
    const response = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}&statusCode=${STATUS_MAIN}`)
      .set('Cookie', cookie)
      .expect(200);

    expect(validator('GET /production/operation-handovers')(response.body)).toBe(true);
    const [item] = response.body.items;
    // `version_no`·감사 4칸(created_at·created_by·updated_at·updated_by)이 새면 ajv 는 못 잡는다
    // (additionalProperties 미선언) — 통째 단언이 유일한 그물이다.
    expect(Object.keys(item).sort()).toEqual([
      'fromWorkOrderId',
      'handedOverAt',
      'handoverNo',
      'lines',
      'operationHandoverId',
      'statusCode',
      'toWorkOrderId',
    ]);
    // `line_no`·`receivedQty`·위치 두 칸이 새면 마찬가지로 ajv 가 못 잡는다.
    expect(Object.keys(item.lines[0]).sort()).toEqual([
      'handoverQty',
      'lotId',
      'operationHandoverLineId',
      'uomId',
    ]);
  });

  it('⭐ 정렬 — handed_over_at desc + operation_handover_id desc(동률 두 행 포함 배열 통째)', async () => {
    const response = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}&statusCode=${STATUS_MAIN}`)
      .set('Cookie', cookie)
      .expect(200);

    // ho3(T2) 가 먼저, T1 동률(ho1·ho2)은 PK desc 로 ho2 가 ho1 보다 앞선다.
    expect(response.body.items.map((item: { operationHandoverId: number }) => item.operationHandoverId)).toEqual([
      ho3Id,
      ho2Id,
      ho1Id,
    ]);
  });

  it('⭐ fromWorkOrderId·toWorkOrderId 필터가 방향을 가른다(반대 방향 행이 안 섞인다)', async () => {
    const fromA = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}`)
      .set('Cookie', cookie)
      .expect(200);
    const fromIds = fromA.body.items.map((item: { operationHandoverId: number }) => item.operationHandoverId);
    expect(fromIds).toEqual(expect.arrayContaining([ho1Id, ho2Id, ho3Id, ho5Id]));
    // ho4 는 from=woB·to=woA 다 — fromWorkOrderId=woA 로는 안 잡힌다.
    expect(fromIds).not.toContain(ho4Id);

    const toA = await request(app.getHttpServer())
      .get(`${HANDOVERS}?toWorkOrderId=${woAId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(toA.body.items.map((item: { operationHandoverId: number }) => item.operationHandoverId)).toEqual([
      ho4Id,
    ]);
  });

  it('⭐ statusCode 필터 — 문자 그대로 건다(x-no-code-key)', async () => {
    const other = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}&statusCode=${STATUS_OTHER}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(other.body.items.map((item: { operationHandoverId: number }) => item.operationHandoverId)).toEqual([
      ho5Id,
    ]);

    // 필터를 지우면 ho5(다른 status)가 섞인다 — 이 행이 없으면 상수 하나뿐이라 필터 제거가 초록이 된다.
    const unfiltered = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(unfiltered.body.items.map((item: { operationHandoverId: number }) => item.operationHandoverId)).toEqual(
      expect.arrayContaining([ho5Id]),
    );
  });

  it('목록이 handedOverFrom 이상 handedOverTo 미만 반개구간으로 걸러진다', async () => {
    const response = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}&handedOverFrom=${T1}&handedOverTo=${T2}`)
      .set('Cookie', cookie)
      .expect(200);

    // gte T1 — T1 행(ho1·ho2·ho5)은 포함. lt T2 — T2 정각의 ho3 는 제외(반개구간 · L-3).
    const ids = response.body.items.map((item: { operationHandoverId: number }) => item.operationHandoverId);
    expect(new Set(ids)).toEqual(new Set([ho1Id, ho2Id, ho5Id]));
    expect(ids).not.toContain(ho3Id);
  });

  it('page=2&size=1 — items 1건 + page.total 이 필터 기준. 상한 없는 size 는 200 으로 잘린다', async () => {
    // fromWorkOrderId=woA 전체 4건: 정렬 [ho3, ho5, ho2, ho1](T2 먼저 · T1 동률은 PK desc).
    const page1 = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}&page=1&size=1`)
      .set('Cookie', cookie)
      .expect(200);
    expect(page1.body.page).toMatchObject({ page: 1, size: 1, total: 4 });
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.items[0].operationHandoverId).toBe(ho3Id);

    const page2 = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}&page=2&size=1`)
      .set('Cookie', cookie)
      .expect(200);
    expect(page2.body.page).toMatchObject({ page: 2, size: 1, total: 4 });
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].operationHandoverId).toBe(ho5Id);

    // 계약이 이 목록에 상한을 선언하지 않았다 — 가드는 통과시키고 `pageRequest` 가 자른다(§1-2).
    const uncapped = await request(app.getHttpServer())
      .get(`${HANDOVERS}?fromWorkOrderId=${woAId}&size=1000`)
      .set('Cookie', cookie)
      .expect(200);
    expect(uncapped.body.page.size).toBe(200);
    expect(uncapped.body.items.length).toBeLessThanOrEqual(200);
  });

  it('상세 200 · 라인이 line_no 오름차순 · 없는 id 는 404', async () => {
    const response = await request(app.getHttpServer())
      .get(`${HANDOVERS}/${ho3Id}`)
      .set('Cookie', cookie)
      .expect(200);

    expect(validator('GET /production/operation-handovers/{operationHandoverId}')(response.body)).toBe(true);
    // ho3 는 line_no 2 를 «먼저» 심었다 — 저장 순서가 아니라 line_no 로 정렬한다.
    expect(response.body.lines.map((line: { lotId: number }) => line.lotId)).toEqual([lotAId, lotBId]);
    expect(response.body).toMatchObject({ operationHandoverId: ho3Id, fromWorkOrderId: woAId, toWorkOrderId: woBId });

    await request(app.getHttpServer()).get(`${HANDOVERS}/999999999`).set('Cookie', cookie).expect(404);
  });

  /**
   * `POST /production/operation-handovers` — I-25 PR ②. 계약이 이 하나에만 403 을 선언하므로
   * 조회 전용 `cookie` 대신 이 describe 전용 세션 둘을 쓴다(① 의 `login()` 을 고치지 않는다).
   */
  describe('POST /production/operation-handovers', () => {
    const POST_LOGIN_ID = 'e2e-oh-post';
    const POST_ROLE = 'E2E_OH_POST';
    const NO_PERM_LOGIN_ID = 'e2e-oh-post-np';
    const NO_PERM_ROLE = 'E2E_OH_POST_NP';

    let postCookie: string[];
    let noPermCookie: string[];
    let created: request.Response;

    interface PostOptions {
      key?: string;
      cookie?: string[];
      workerNo?: string | null;
      ifMatch?: string;
    }

    function post(payload: object, options: PostOptions = {}) {
      const call = request(app.getHttpServer())
        .post(HANDOVERS)
        .set('Cookie', options.cookie ?? postCookie)
        .set('Idempotency-Key', options.key ?? randomUUID());
      if (options.workerNo !== null) call.set('X-Worker-No', options.workerNo ?? WORKER_NO);
      if (options.ifMatch !== undefined) call.set('If-Match', options.ifMatch);
      return call.send(payload);
    }

    /** 수량을 **소수**로 둔다 — 계약이 `type: number` 라 정수만 쓰면 Decimal→number 가 안 보인다. */
    function handoverBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        fromWorkOrderId: woCId,
        toWorkOrderId: woDId,
        handedOverAt: HANDED_OVER_AT,
        lines: [
          { lotId: lotAId, handoverQty: 12.5, uomId },
          { lotId: lotBId, handoverQty: 7.25, uomId },
        ],
        ...overrides,
      };
    }

    beforeAll(async () => {
      postCookie = await login(POST_LOGIN_ID, POST_ROLE, ['M-02-01']);
      noPermCookie = await login(NO_PERM_LOGIN_ID, NO_PERM_ROLE, []);
      created = await post(handoverBody());
    });

    afterAll(async () => {
      for (const loginId of [POST_LOGIN_ID, NO_PERM_LOGIN_ID]) {
        const target = await prisma.app_user.findUnique({ where: { login_id: loginId } });
        if (!target) continue;
        await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
        await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
        await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
        await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
      }
      for (const roleCode of [POST_ROLE, NO_PERM_ROLE]) {
        await prisma.role_permission.deleteMany({ where: { role: { role_code: roleCode } } });
        await prisma.role.deleteMany({ where: { role_code: roleCode } });
      }
    });

    /*
     * ⭐ 피처 016(omf-all-around#359) 부터 등록을 닫았다 — 공정 인계는 POP 자재 투입의 반제품 투입으로 바뀌었다(R-7).
     *    옛 PR ② 의 201 경로 시험(응답 8칸·위치·채번·400 갈래·멱등 두 벌)은 닫힌 경로라 지웠다. 조회는 위 블록이 그대로 본다.
     */
    it('US2-8·Q16·FR-014 — 등록은 409 HANDOVER_RETIRED 이고 인계를 만들지 않는다', async () => {
      const before = await prisma.operation_handover.count();

      const response = await post(handoverBody()).expect(409);

      expect(response.body).toMatchObject({ code: 'HANDOVER_RETIRED', conflictCause: 'user', message: '공정 인계는 반제품 투입으로 바뀌었습니다.' });
      expect(validator('POST /production/operation-handovers', 409)(response.body)).toBe(true);
      expect(created.status).toBe(409);
      expect(await prisma.operation_handover.count()).toBe(before);
    });

    it('US2-8 — 같은 Idempotency-Key 재전송도 같은 409 다', async () => {
      const key = randomUUID();
      const first = await post(handoverBody(), { key }).expect(409);
      const again = await post(handoverBody(), { key }).expect(409);
      expect(again.body).toEqual(first.body);
    });

    it('무권한 사용자는 403', async () => {
      // ⭐ `derived-permissions.ts:230` 의 `['M-02-01']` 이 살아 있음을 증명한다 — 권한 거절이 409 보다 먼저다.
      await post(handoverBody(), { cookie: noPermCookie }).expect(403);
    });
  });

  async function makeFixtures(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: {
        legal_entity_code: `${PREFIX}-LE`,
        legal_entity_name: '공정인계검사법인',
        country_code: 'VN',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    const unit = await prisma.business_unit.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        business_unit_code: `${PREFIX}-BU`,
        business_unit_name: '공정인계검사사업부',
      },
    });
    const plant = await prisma.plant.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        plant_code: `${PREFIX}-P`,
        plant_name: '공정인계검사공장',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    const uom = await prisma.uom.findFirstOrThrow();
    uomId = Number(uom.uom_id);
    const item = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-IT`,
        item_name: '공정인계검사품목',
        item_type_code: 'FINISHED_GOODS',
        base_uom_id: uom.uom_id,
        lot_controlled: true,
      },
    });
    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH`,
        warehouse_name: '공정인계검사창고',
        warehouse_type_code: 'WIP',
        management_level_code: 'LOCATION',
      },
    });
    const locationA = await prisma.location.create({
      data: {
        warehouse_id: warehouse.warehouse_id,
        location_code: `${PREFIX}-LOC-A`,
        location_name: '공정인계검사위치A',
        location_type_code: 'BIN',
      },
    });
    const locationB = await prisma.location.create({
      data: {
        warehouse_id: warehouse.warehouse_id,
        location_code: `${PREFIX}-LOC-B`,
        location_name: '공정인계검사위치B',
        location_type_code: 'BIN',
      },
    });
    const process = await prisma.process.create({
      data: { plant_id: plant.plant_id, process_code: `${PREFIX}-PR`, process_name: '사출공정', process_type_code: 'MOLDING' },
    });
    const routing = await prisma.routing.create({
      data: { item_id: item.item_id, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'ACTIVE' },
    });
    const operation = await prisma.routing_operation.create({
      data: { routing_id: routing.routing_id, operation_seq: 10, process_id: process.process_id, operation_name: '사출' },
    });
    const bom = await prisma.bom.create({
      data: {
        parent_item_id: item.item_id,
        bom_code: `${PREFIX}-BOM`,
        bom_version: 1,
        status_code: 'ACTIVE',
        effective_from: new Date('2026-01-01T00:00:00.000Z'),
        base_qty: 1,
        base_uom_id: uom.uom_id,
      },
    });
    const order = await prisma.production_order.create({
      data: {
        production_order_no: `${PREFIX}-PO`,
        business_unit_id: unit.business_unit_id,
        plant_id: plant.plant_id,
        item_id: item.item_id,
        order_qty: 100,
        uom_id: uom.uom_id,
        status_code: 'CONFIRMED',
      },
    });
    const plan = await prisma.production_plan.create({
      data: {
        production_order_id: order.production_order_id,
        plan_no: `${PREFIX}-PP`,
        plan_date: new Date('2026-09-08T00:00:00.000Z'),
        planned_qty: 100,
        uom_id: uom.uom_id,
        bom_id: bom.bom_id,
        routing_id: routing.routing_id,
        status_code: 'CONFIRMED',
      },
    });
    const workOrder = async (suffix: string, defaultWipLocationId: bigint | null = null) =>
      prisma.work_order.create({
        data: {
          work_order_no: `${PREFIX}-${suffix}`,
          production_plan_id: plan.production_plan_id,
          routing_operation_id: operation.routing_operation_id,
          item_id: item.item_id,
          order_qty: 100,
          uom_id: uom.uom_id,
          status_code: 'IN_PROGRESS',
          default_wip_location_id: defaultWipLocationId,
        },
      });
    const woA = await workOrder('WOA');
    woAId = Number(woA.work_order_id);
    const woB = await workOrder('WOB');
    woBId = Number(woB.work_order_id);
    // 등록 전용 쌍 — 두 기본 WIP 위치를 **서로 다르게** 둔다(뒤바뀜 변이를 값이 잡는다 · §7-1 ⓑ).
    woCId = Number((await workOrder('WOC', locationA.location_id)).work_order_id);
    woDId = Number((await workOrder('WOD', locationB.location_id)).work_order_id);

    await prisma.worker.create({
      data: {
        worker_no: WORKER_NO,
        worker_name: '공정인계검사작업자',
        business_unit_id: unit.business_unit_id,
        plant_id: plant.plant_id,
        status_code: 'EMPLOYED',
      },
    });

    const lot = async (suffix: string) =>
      prisma.lot.create({
        data: {
          lot_no: `${PREFIX}-LOT-${suffix}`,
          item_id: item.item_id,
          lot_type_code: 'WIP',
          plant_id: plant.plant_id,
          initial_qty: 100,
          uom_id: uom.uom_id,
          source_type_code: 'WORK_ORDER',
          source_id: woA.work_order_id,
          status_code: 'NORMAL',
        },
      });
    const lotA = await lot('A');
    lotAId = Number(lotA.lot_id);
    const lotB = await lot('B');
    lotBId = Number(lotB.lot_id);

    const handover = async (
      suffix: string,
      fromWorkOrderId: bigint,
      toWorkOrderId: bigint,
      handedOverAt: string,
      statusCode: string,
      lines: { lineNo: number; lotId: bigint; qty: number }[],
    ) =>
      prisma.operation_handover.create({
        data: {
          handover_no: `${PREFIX}-HO-${suffix}`,
          from_work_order_id: fromWorkOrderId,
          to_work_order_id: toWorkOrderId,
          status_code: statusCode,
          handed_over_at: new Date(handedOverAt),
          operation_handover_line: {
            create: lines.map((line) => ({
              line_no: line.lineNo,
              source_lot_id: line.lotId,
              handover_qty: line.qty,
              uom_id: uom.uom_id,
              source_location_id: locationA.location_id,
              destination_location_id: locationB.location_id,
            })),
          },
        },
      });

    ho1Id = Number(
      (await handover('1', woA.work_order_id, woB.work_order_id, T1, STATUS_MAIN, [
        { lineNo: 1, lotId: lotA.lot_id, qty: 10 },
      ])).operation_handover_id,
    );
    ho2Id = Number(
      (await handover('2', woA.work_order_id, woB.work_order_id, T1, STATUS_MAIN, [
        { lineNo: 1, lotId: lotB.lot_id, qty: 20 },
      ])).operation_handover_id,
    );
    // ⭐ line_no 를 «역순»으로 심는다 — 상세가 저장 순서가 아니라 line_no 로 정렬함을 증명한다.
    ho3Id = Number(
      (await handover('3', woA.work_order_id, woB.work_order_id, T2, STATUS_MAIN, [
        { lineNo: 2, lotId: lotB.lot_id, qty: 15 },
        { lineNo: 1, lotId: lotA.lot_id, qty: 5 },
      ])).operation_handover_id,
    );
    // 반대 방향 — from↔to 를 바꿔 fromWorkOrderId 필터가 방향을 가르는지 본다.
    ho4Id = Number(
      (await handover('4', woB.work_order_id, woA.work_order_id, T1, STATUS_MAIN, [
        { lineNo: 1, lotId: lotA.lot_id, qty: 1 },
      ])).operation_handover_id,
    );
    ho5Id = Number(
      (await handover('5', woA.work_order_id, woB.work_order_id, T1, STATUS_OTHER, [
        { lineNo: 1, lotId: lotA.lot_id, qty: 1 },
      ])).operation_handover_id,
    );
  }

  /** 역할 코드가 널이면 역할을 안 붙인다(조회 전용 세션). */
  async function login(loginId: string, roleCode: string | null, permissions: string[]): Promise<string[]> {
    const user = await prisma.app_user.create({
      data: { login_id: loginId, user_name: '공정인계검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    if (roleCode !== null) {
      const role = await prisma.role.create({ data: { role_code: roleCode, role_name: '공정인계검사용' } });
      await prisma.role_permission.createMany({
        data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })),
      });
      await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    }
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** 만든 행을 FK 역순으로 지운다(⛔ TRUNCATE 금지). */
  async function cleanup(): Promise<void> {
    const orderScope = { production_plan: { plan_no: { startsWith: PREFIX } } };
    // ⭐ 등록이 만든 인계의 번호는 `OH-{YYYYMMDD}-{SEQ4}` 라 PREFIX 가 아니다 — W/O 축으로 되짚는다.
    const handoverWhere = {
      OR: [
        { handover_no: { startsWith: PREFIX } },
        {
          work_order_operation_handover_from_work_order_idTowork_order: {
            work_order_no: { startsWith: PREFIX },
          },
        },
      ],
    };
    await prisma.operation_handover_line.deleteMany({ where: { operation_handover: handoverWhere } });
    await prisma.operation_handover.deleteMany({ where: handoverWhere });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await prisma.lot.deleteMany({ where: { lot_no: { startsWith: PREFIX } } });
    await prisma.work_order.deleteMany({ where: orderScope });
    await prisma.production_plan.deleteMany({ where: { plan_no: { startsWith: PREFIX } } });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
    await prisma.bom.deleteMany({ where: { bom_code: { startsWith: PREFIX } } });
    await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: PREFIX } } } });
    await prisma.routing.deleteMany({ where: { routing_code: { startsWith: PREFIX } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.location.deleteMany({ where: { location_code: { startsWith: PREFIX } } });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
    const user = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (!user) return;
    await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
    await prisma.user_credential.deleteMany({ where: { app_user_id: user.app_user_id } });
    await prisma.app_user.delete({ where: { app_user_id: user.app_user_id } });
  }
});
