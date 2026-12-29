/**
 * 입하 LOT 자동 최종 마감 러너(client#3172 · 사용자 결정 2026-12-29) — 끝난 다음 날 시스템이 최종 마감한다. 앱의 러너는 global-setup 이
 * 끄고, 시험이 러너를 직접 만들어 `tick(now)` 로 시각을 움직인다. 끝난 시각은 DB 시계라 날짜는 실제 오늘(하노이) 기준이다.
 */
import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { PERMISSIONS } from '../src/common/permissions/permissions';
import { addDays } from '../src/core/calendar/working-day';
import { CUSTOMS_LOOKUP, CustomsClearance, CustomsLookup } from '../src/integration/erp/customs-clearance';
import { finishedAtOf } from '../src/logistics/inbound-lot/inbound-lot-auto-finalize';
import { InboundLotAutoFinalizeRunner } from '../src/logistics/inbound-lot/inbound-lot-auto-finalize.runner';
import { InboundLotFinalizeService } from '../src/logistics/inbound-lot/inbound-lot-finalize.service';
import type { InboundLotView } from '../src/logistics/inbound-lot/inbound-lot-view';
import { localDate, zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { InboundLotFixture, IssuedMaterialLot, idempotencyKey, issueAndReceive, passInboundLotIqc, sessionAuth } from './support/inbound-lot-fixture';
import { createItemInspectionPlan } from './support/item-inspection-plan-fixture';
import { legacyGoodsReceiptCall } from './support/legacy-goods-receipt';

const PREFIX = 'E3172';
const TZ = 'Asia/Ho_Chi_Minh';
const DAY = localDate(new Date(), TZ);
const POLICY = 'INBOUND_LOT_AUTO_FINALIZE_DAYS';
const at = (days: number, time = '00:01:00'): Date => zonedToUtc(addDays(DAY, days), time, TZ);
const LOTS = '/api/logistics/inbound-lots';

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object, 'contract');
const schemaOf = (path: string, method: string, status: number): ValidateFunction => ajv.compile({
  $ref: `contract#/paths/${path.replace(/\//g, '~1')}/${method}/responses/${String(status)}/content/application~1json/schema`,
});
const LIST = schemaOf('/logistics/inbound-lots', 'get', 200);
const CONFIRM_200 = schemaOf('/logistics/inbound-lots/{inboundLotId}:confirm-unallocated', 'post', 200);
const CONFIRM_409 = schemaOf('/logistics/inbound-lots/{inboundLotId}:confirm-unallocated', 'post', 409);

function expectShape(validate: ValidateFunction, body: unknown): void {
  validate(body);
  expect(validate.errors ?? []).toEqual([]);
}

const always = { acquire: async () => true, release: async () => undefined };

/** ERP 통관번호 함수 대역 — 「발주번호|라인번호」마다 돌려줄 행. `error` 면 연결 실패. */
const erpCustoms = new Map<string, CustomsClearance[] | 'error'>();
const customsLookup: CustomsLookup = {
  find: (poNo, poSeq) => {
    const rows = erpCustoms.get(`${poNo}|${String(poSeq)}`);
    return rows === 'error' ? Promise.reject(new Error('중계 DB 연결 끊김')) : Promise.resolve(rows ?? []);
  },
};

describe('입하 LOT 자동 최종 마감 러너 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let cookie: string;
  let fx: InboundLotFixture;
  const ids: Record<string, bigint> = {};
  const keys = new Set<string>();
  let seq = 0;

  const runner = (): InboundLotAutoFinalizeRunner => new InboundLotAutoFinalizeRunner(true, prisma, always, app.get(InboundLotFinalizeService));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(CUSTOMS_LOOKUP).useValue(customsLookup).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await cleanup();
    await makeMasters();
    cookie = await makeUser();
    fx = { app, issuer: sessionAuth(cookie), receiver: sessionAuth(cookie), inspector: sessionAuth(cookie), businessDate: DAY, keys, prisma };
  });

  afterEach(async () => {
    // 다음 시험의 러너가 이 시험의 입하 LOT 을 처리하지 않게 정책을 지우고, 남은 것은 처리 대상에서 뺀다.
    await prisma.operation_policy.deleteMany({ where: { plant_id: ids.plant } });
    await prisma.inbound_lot.updateMany({ where: { plant_id: ids.plant, status_code: 'RECEIVED' }, data: { erp_send_mode_code: 'PER_RECEIPT' } });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await cleanup();
    await app.close();
  });

  it('끝난 날에는 서버를 다시 켜도 그대로 두고, 다음 날 첫 회차에 사람 없이 최종 마감해 ERP 구매입고를 하나 적재한다', async () => {
    await policy(1, DAY);
    const id = await finishedLot();

    expect(await runner().tick(new Date(), [ids.plant])).toBe(0);
    expect((await row(id)).status_code).toBe('RECEIVED');

    expect(await runner().tick(at(1), [ids.plant])).toBe(1);
    expect(await row(id)).toMatchObject({ status_code: 'FINALIZED', finalized_by: null });
    const event = await prisma.inbound_lot_event.findFirstOrThrow({ where: { inbound_lot_id: id, event_type_code: 'RECEIPT_FINALIZED' } });
    expect(event).toMatchObject({ actor_user_id: null, actor_worker_id: null, summary: expect.objectContaining({ auto: true }) });
    expect(await prisma.integration_message.count({ where: { target_type_code: 'INBOUND_LOT', target_id: id } })).toBe(1);
  });

  it('정책이 없거나 0 인 공장, 적용 시작일 전에 끝난 입하 LOT 은 며칠이 지나도 처리하지 않는다', async () => {
    const id = await finishedLot();
    expect(await runner().tick(at(3), [ids.plant])).toBe(0);
    await policy(0, DAY);
    expect(await runner().tick(at(3), [ids.plant])).toBe(0);
    await prisma.operation_policy.deleteMany({ where: { plant_id: ids.plant } });
    await policy(1, addDays(DAY, 1));
    expect(await runner().tick(at(3), [ids.plant])).toBe(0);
    expect((await row(id)).status_code).toBe('RECEIVED');
  });

  it('불량창고에서 나간 날은 끝난 날을 늦추고, 정상 재고를 출고한 날은 늦추지 않는다', async () => {
    const id = await finishedLot();
    const finishedAt = async (): Promise<Date> => (await finishedAtOf(prisma, [id])).get(id) as Date;
    const before = await finishedAt();
    expect(localDate(before, TZ)).toBe(DAY);

    await stockOut(id, { warehouse: ids.warehouse, location: ids.location }, at(5));
    expect(await finishedAt()).toEqual(before);
    await stockOut(id, { warehouse: ids.defect, location: ids.defectLocation }, at(2));
    expect(await finishedAt()).toEqual(at(2));
  });

  it('통관번호가 없거나 여럿이거나 ERP 에 못 물으면 이유를 남기고, 같은 날은 다시 하지 않다가 다음 날 처리한다', async () => {
    await policy(1, DAY);
    const missing = await importLot(undefined);
    const multiple = await importLot([{ no: 'CC-1', seq: 1 }, { no: 'CC-2', seq: 1 }]);
    const broken = await importLot('error');
    const daily = runner();

    expect(await daily.tick(at(1), [ids.plant])).toBe(0);
    expect(await attempt(missing.id)).toMatchObject({ attempted_at: at(1), result_code: 'BLOCKED', reason_codes: ['CUSTOMS_NOT_FOUND'] });
    expect(await attempt(multiple.id)).toMatchObject({ result_code: 'BLOCKED', reason_codes: ['CUSTOMS_MULTIPLE'] });
    expect(await attempt(broken.id)).toMatchObject({ result_code: 'BLOCKED', reason_codes: ['CUSTOMS_ERP_ERROR'] });

    erpCustoms.set(missing.key, [{ no: 'CC-3', seq: 1 }]);
    expect(await daily.tick(at(1, '15:00:00'), [ids.plant])).toBe(0);
    expect(await daily.tick(at(2), [ids.plant])).toBe(1);
    expect((await row(missing.id)).status_code).toBe('FINALIZED');
    expect((await row(multiple.id)).status_code).toBe('RECEIVED');
  });

  it('P/O 없는 수량은 막고, 사람이 확인한 수량이 지금 남은 수량과 같을 때만 지나간다', async () => {
    await policy(1, DAY);
    const id = await finishedLot(false);
    expect(await runner().tick(at(1), [ids.plant])).toBe(0);
    expect(await attempt(id)).toMatchObject({ result_code: 'BLOCKED', reason_codes: ['UNALLOCATED_REMAINS'] });

    await prisma.inbound_lot.update({ where: { inbound_lot_id: id }, data: { unallocated_confirmed_qty: 4 } });
    expect(await runner().tick(at(1), [ids.plant])).toBe(0);
    await prisma.inbound_lot.update({ where: { inbound_lot_id: id }, data: { unallocated_confirmed_qty: 10 } });
    expect(await runner().tick(at(1), [ids.plant])).toBe(1);
  });

  it('다른 작업이 잡고 있으면 기다리지 않고 건너뛴 것을 남긴다', async () => {
    await policy(1, DAY);
    const id = await finishedLot();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT inbound_lot_id FROM trace.inbound_lot WHERE inbound_lot_id = ${id} FOR UPDATE`;
      expect(await runner().tick(at(1), [ids.plant])).toBe(0);
    }, { timeout: 20_000 });
    expect(await attempt(id)).toMatchObject({ result_code: 'LOCKED', reason_codes: [] });
    expect(await runner().tick(at(1), [ids.plant])).toBe(1);
  });

  it('목록·배지 — 막힌 것만 needsCheck 로 걸러지고 수가 배지와 같다. 통관번호 이유는 물어본 뒤에 나오고 번호를 고르면 사라진다', async () => {
    await policy(1, DAY);
    const plain = await finishedLot();
    const noOrder = await finishedLot(false);
    const customs = await importLot([{ no: 'CC-1', seq: 1 }, { no: 'CC-2', seq: 1 }]);
    const dueOn = addDays(DAY, 1);

    expect((await listed('')).get(Number(plain))).toMatchObject({ finalizedAutomatically: false, unallocatedConfirmed: null, autoFinalize: { stateCode: 'SCHEDULED', dueOn, reasons: [] } });
    expect((await listed('')).get(Number(customs.id))?.autoFinalize).toMatchObject({ stateCode: 'SCHEDULED', reasons: [] });
    expect([...(await listed('&autoFinalizeStateCode=SCHEDULED')).keys()].sort()).toEqual([Number(plain), Number(customs.id)].sort());
    const needs = await listed('&needsCheck=true');
    expect([...needs.keys()]).toEqual([Number(noOrder)]);
    expect(needs.get(Number(noOrder))?.autoFinalize).toMatchObject({ stateCode: 'BLOCKED', reasons: [{ reasonCode: 'UNALLOCATED_REMAINS', qty: 10, uomCode: 'EA' }] });

    await runner().tick(at(1), [ids.plant]);
    expect([...(await listed('&needsCheck=true')).keys()].sort()).toEqual([Number(noOrder), Number(customs.id)].sort());
    expect((await listed('&needsCheck=true')).get(Number(customs.id))?.autoFinalize).toMatchObject({
      stateCode: 'BLOCKED', reasons: [{ reasonCode: 'CUSTOMS_MULTIPLE' }], lastAttempt: { attemptedAt: at(1).toISOString(), resultCode: 'BLOCKED', reasonCodes: ['CUSTOMS_MULTIPLE'] },
    });
    expect((await listed('')).get(Number(plain))).toMatchObject({ statusCode: 'FINALIZED', finalizedAutomatically: true, finalizedByName: null, autoFinalize: null });
    expect((await get(`/api/app/pending-counts?inboundFinalizePlantId=${String(ids.plant)}`).expect(200)).body).toMatchObject({ inboundFinalize: 2, inboundNeedsCheck: 2 });

    // 다시 끝나기 전의 시도(마감 취소 뒤 다시 마감 등)는 지난 일이라 이유로 쓰지 않는다.
    await prisma.inbound_lot_auto_finalize_attempt.update({ where: { inbound_lot_id: customs.id }, data: { attempted_at: at(-1) } });
    expect((await listed('')).get(Number(customs.id))?.autoFinalize).not.toHaveProperty('lastAttempt');
    await prisma.inbound_lot_auto_finalize_attempt.update({ where: { inbound_lot_id: customs.id }, data: { attempted_at: at(1) } });

    await prisma.purchase_order_line.updateMany({ where: { inbound_receipt_po_allocation: { some: { inbound_receipt_line: { inbound_lot: { inbound_lot_id: customs.id } } } } }, data: { erp_customs_clearance_no: 'CC-1' } });
    expect([...(await listed('&needsCheck=true')).keys()]).toEqual([Number(noOrder)]);
    expect((await listed('&needsCheck=false')).has(Number(customs.id))).toBe(true);
  });

  it('자동 처리를 안 하는 공장과 시작일 전에 끝난 입하 LOT 은 OFF 이고, 사람이 마감해야 하니 확인할 것과 배지에 든다', async () => {
    const id = await finishedLot(false);
    expect((await listed('')).get(Number(id))?.autoFinalize).toMatchObject({ stateCode: 'OFF' });
    expect([...(await listed('&needsCheck=true')).keys()]).toEqual([Number(id)]);
    await policy(1, addDays(DAY, 1));
    const view = (await listed('')).get(Number(id))?.autoFinalize;
    expect(view).not.toHaveProperty('dueOn');
    expect([...(await listed('&autoFinalizeStateCode=OFF')).keys()]).toEqual([Number(id)]);
    expect((await listed('&autoFinalizeStateCode=BLOCKED')).size).toBe(0);
    expect([...(await listed('&needsCheck=true')).keys()]).toEqual([Number(id)]);
    expect((await get(`/api/app/pending-counts?inboundFinalizePlantId=${String(ids.plant)}`).expect(200)).body).toMatchObject({ inboundNeedsCheck: 1 });
  });

  it('P/O 없는 수량 확인 — 화면 수량이 지금과 다르면 409, 같으면 기록하고 다음 회차에 최종 마감한다', async () => {
    await policy(1, DAY);
    const id = await finishedLot(false);
    const version = (await row(id)).version_no;
    const changed = await confirm(id, { versionNo: version, unallocatedQty: 7 }).expect(409);
    expectShape(CONFIRM_409, changed.body);
    expect(changed.body).toMatchObject({ errors: [{ code: 'UNALLOCATED_CHANGED' }], details: { unallocatedQty: 10 } });

    const confirmed = await confirm(id, { versionNo: version, unallocatedQty: 10 }).expect(200);
    expectShape(CONFIRM_200, confirmed.body);
    expect(confirmed.body).toMatchObject({
      versionNo: version + 1, unallocatedConfirmed: { qty: 10, confirmedByName: '자동마감 담당' }, autoFinalize: { stateCode: 'SCHEDULED', reasons: [] },
    });
    expect(await prisma.inbound_lot_event.count({ where: { inbound_lot_id: id, event_type_code: 'UNALLOCATED_CONFIRMED', actor_user_id: ids.user } })).toBe(1);
    expect((await listed('&needsCheck=true')).size).toBe(0);

    expect(await runner().tick(at(1), [ids.plant])).toBe(1);
    const finalized = await confirm(id, { versionNo: version + 2, unallocatedQty: 10 }).expect(409);
    expect(finalized.body.errors[0].code).toBe('INBOUND_LOT_FINALIZED');
  });

  // ── 도우미 ─────────────────────────────────────────────────────

  function get(path: string): request.Test {
    return request(app.getHttpServer()).get(path).set('Cookie', cookie);
  }

  function confirm(id: bigint, body: { versionNo: number; unallocatedQty: number }): request.Test {
    return request(app.getHttpServer()).post(`${LOTS}/${String(id)}:confirm-unallocated`).set('Cookie', cookie).set('Idempotency-Key', idempotencyKey(fx)).send(body);
  }

  /** 이 시험이 만든 입하 LOT(새 흐름) — 앞 시험의 것은 `afterEach` 가 이전 데이터로 돌리거나 이미 최종 마감됐다. */
  async function listed(filter: string): Promise<Map<number, InboundLotView>> {
    const response = await get(`${LOTS}?plantId=${String(ids.plant)}&erpSendModeCode=ON_FINALIZE&size=200${filter}`).expect(200);
    expectShape(LIST, response.body);
    return new Map((response.body.items as InboundLotView[]).map((item) => [item.inboundLotId, item]));
  }

  function row(id: bigint) {
    return prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: id } });
  }

  function attempt(id: bigint) {
    return prisma.inbound_lot_auto_finalize_attempt.findUnique({ where: { inbound_lot_id: id } });
  }

  async function policy(days: number, from: string): Promise<void> {
    await prisma.operation_policy.create({ data: { policy_code: POLICY, plant_id: ids.plant, value_numeric: days, effective_from: new Date(`${from}T00:00:00.000Z`) } });
  }

  async function newSupplier(): Promise<bigint> {
    seq += 1;
    return (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S${String(seq)}`, partner_name: `${PREFIX} 공급사 ${String(seq)}` } })).partner_id;
  }

  /** 받기 → 마감 → IQC 합격 → 입고까지 끝난 입하 LOT(수량 10) — 마감 승인 대기. */
  async function finishedLot(withOrder = true, supplier?: bigint): Promise<bigint> {
    const supplierId = supplier ?? (await newSupplier());
    if (withOrder && supplier === undefined) await makeOrder(supplierId, '2026-11-01', [{ ordered: 10 }]);
    const { inboundLot } = await issueAndReceive(fx, { plantId: Number(ids.plant), supplierId: Number(supplierId), itemId: Number(ids.item), lotQty: 10, lotCount: 1 });
    await receiveGoods(await passInboundLotIqc(fx, inboundLot.inboundLotId));
    return BigInt(inboundLot.inboundLotId);
  }

  /** 외자 발주에 배정된 입하 LOT — `answer` 는 ERP 가 돌려줄 통관번호. */
  async function importLot(answer: CustomsClearance[] | 'error' | undefined): Promise<{ id: bigint; key: string }> {
    const supplier = await newSupplier();
    await makeOrder(supplier, '2026-11-01', [{ ordered: 10 }], 'PO');
    const key = `${PREFIX}-ERP-${String(seq)}|1`;
    if (answer !== undefined) erpCustoms.set(key, answer);
    return { id: await finishedLot(true, supplier), key };
  }

  /** 그 입하 LOT 의 입고 원장 줄을 본떠 `when` 에 `from` 창고에서 나간 줄을 만든다. */
  async function stockOut(id: bigint, from: { warehouse: bigint; location: bigint }, when: Date): Promise<void> {
    const line = await prisma.inventory_transaction_line.findFirstOrThrow({ where: { lot: { inbound_lot_id: id } }, orderBy: { inventory_transaction_line_id: 'asc' } });
    seq += 1;
    await prisma.inventory_transaction_line.create({
      data: {
        inventory_transaction_id: line.inventory_transaction_id, business_date: line.business_date, line_no: 100 + seq, item_id: line.item_id, lot_id: line.lot_id,
        qty: 1, uom_id: line.uom_id, from_warehouse_id: from.warehouse, from_location_id: from.location, from_quality_status_code: line.to_quality_status_code,
        from_inventory_status_code: line.to_inventory_status_code, ownership_type_code: line.ownership_type_code, created_at: when,
      },
    });
  }

  /** 배포 전 웹 입고 처리로 LOT 들을 한 입고에 받는다(지금 API 는 409 USE_PDA_PUTAWAY — `legacy-goods-receipt.ts`). */
  async function receiveGoods(lots: IssuedMaterialLot[]): Promise<number> {
    const rows = await prisma.lot.findMany({ where: { lot_id: { in: lots.map((lot) => BigInt(lot.lotId)) } }, select: { lot_id: true, inbound_lot: { select: { inbound_receipt_line_id: true } } } });
    const lineOf = new Map(rows.map((row) => [Number(row.lot_id), row.inbound_lot?.inbound_receipt_line_id]));
    const response = await legacyGoodsReceiptCall(app, cookie, {
      receiptTypeCode: 'MATERIAL', plantId: Number(ids.plant), warehouseId: Number(ids.warehouse), receiptDatetime: `${DAY}T07:00:00.000Z`, businessDate: DAY,
      lines: lots.map((lot) => ({
        inboundReceiptLineId: Number(lineOf.get(lot.lotId)), itemId: Number(ids.item), lotId: lot.lotId, receiptQty: lot.lotQty, uomId: Number(ids.ea),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(ids.location),
      })),
    }).expect(201);
    return (response.body as { goodsReceipt: { goodsReceiptId: number } }).goodsReceipt.goodsReceiptId;
  }

  async function makeOrder(
    supplier: bigint, orderDate: string, lines: { ordered: number; tolerance?: number }[], erpOrderType?: 'PO',
  ): Promise<{ lineIds: bigint[] }> {
    seq += 1;
    const order = await prisma.purchase_order.create({
      data: {
        purchase_order_no: `${PREFIX}-PO-${String(seq)}`, erp_purchase_order_no: `${PREFIX}-ERP-${String(seq)}`, erp_order_type_code: erpOrderType ?? null,
        supplier_id: supplier, business_unit_id: ids.unit,
        plant_id: ids.plant, order_date: new Date(`${orderDate}T00:00:00.000Z`), status_code: 'CONFIRMED',
      },
    });
    const lineIds: bigint[] = [];
    for (const [index, line] of lines.entries()) {
      lineIds.push((await prisma.purchase_order_line.create({
        data: { purchase_order_id: order.purchase_order_id, line_no: index + 1, item_id: ids.item, uom_id: ids.ea, ordered_qty: line.ordered, tolerance_over_qty: line.tolerance ?? 0 },
      })).purchase_order_line_id);
    }
    return { lineIds };
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '자동마감법인', country_code: 'VN', timezone_code: TZ },
    });
    ids.unit = (await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '자동마감사업부' },
    })).business_unit_id;
    ids.plant = (await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_id: ids.unit, plant_code: `${PREFIX}-P`, plant_name: '자동마감공장', timezone_code: TZ },
    })).plant_id;
    ids.ea = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    ids.item = (await prisma.item.create({
      data: { item_code: `${PREFIX}-A`, item_name: '자동마감자재', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.ea, lot_controlled: true, inspection_required: true },
    })).item_id;
    // 검사 필요 품목은 품목 전용 IQC 기준이 있어야 검사가 선다(#366·4e0ff033) — 없으면 마감이 생략(SKIPPED)을 남긴다.
    await createItemInspectionPlan(prisma, ids.item, `${PREFIX}-IQC-A`);
    ids.warehouse = (await prisma.warehouse.create({
      data: { plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: `${PREFIX}-WH`, warehouse_name: '자동마감창고',
        warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION' },
    })).warehouse_id;
    ids.location = (await prisma.location.create({ data: { warehouse_id: ids.warehouse, location_code: `${PREFIX}-L1`, location_name: '자동마감위치1' } })).location_id;
    ids.defect = (await prisma.warehouse.create({
      data: { plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: `${PREFIX}-WD`, warehouse_name: '자동마감불량창고',
        warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION', is_defect: true },
    })).warehouse_id;
    ids.defectLocation = (await prisma.location.create({ data: { warehouse_id: ids.defect, location_code: `${PREFIX}-LD`, location_name: '자동마감불량위치' } })).location_id;
  }

  async function makeUser(): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-ALL`, user_name: '자동마감 담당', status_code: 'EMPLOYED' } });
    ids.user = user.app_user_id;
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_ALL`, role_name: '자동마감' } });
    await prisma.role_permission.createMany({ data: PERMISSIONS.map(({ code }) => ({ role_id: role.role_id, permission_code: code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    await prisma.worker.create({
      data: { worker_no: `${PREFIX}-W1`, worker_name: '자동마감검사자', business_unit_id: ids.unit, plant_id: ids.plant, app_user_id: user.app_user_id, status_code: 'EMPLOYED' },
    });
    return `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const items = `SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    const inboundLots = `SELECT inbound_lot_id FROM trace.inbound_lot WHERE plant_id IN (${plants})`;
    const receipts = `SELECT inbound_receipt_id FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`;
    const requests = `SELECT inspection_request_id FROM quality.inspection_request WHERE item_id IN (${items})`;
    const results = `SELECT inspection_result_id FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`;
    const goodsReceipts = `SELECT goods_receipt_id FROM logistics.goods_receipt WHERE plant_id IN (${plants})`;
    const warehouses = `SELECT warehouse_id FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`;
    const issues = `SELECT goods_issue_id FROM logistics.goods_issue WHERE source_warehouse_id IN (${warehouses})`;
    const transfers = `SELECT stock_transfer_id FROM logistics.stock_transfer WHERE from_warehouse_id IN (${warehouses})`;
    const nonconformances = `SELECT nonconformance_id FROM quality.nonconformance WHERE item_id IN (${items})`;
    const events = `SELECT notification_event_id FROM app.notification_event
      WHERE (aggregate_type_code = 'INBOUND_RECEIPT' AND aggregate_id IN (${receipts}))
         OR (aggregate_type_code = 'INSPECTION_REQUEST' AND aggregate_id IN (${requests}))
         OR (aggregate_type_code = 'GOODS_RECEIPT' AND aggregate_id IN (${goodsReceipts}))`;
    const users = `SELECT app_user_id FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`;
    const roles = `SELECT role_id FROM app.role WHERE role_code LIKE '${PREFIX}%'`;
    const keyList = [...keys].map((key) => `'${key}'`).join(',');
    // 최종 마감이 적재한 묶음은 지운다 — 남기면 이 DB 에서 보내기를 켤 때 실제로 나간다.
    await prisma.$executeRawUnsafe(`DELETE FROM integration.integration_message WHERE target_type_code = 'INBOUND_LOT' AND target_id IN (${inboundLots})`);
    await prisma.$executeRawUnsafe(`DELETE FROM trace.inbound_lot_auto_finalize_attempt WHERE inbound_lot_id IN (${inboundLots})`);
    await prisma.$executeRawUnsafe(`DELETE FROM app.operation_policy WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe('TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE');
    for (const sql of [
      `DELETE FROM app.zalo_delivery WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification_event WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.document_cancellation WHERE document_id IN (${goodsReceipts}) AND document_type_code = 'GOODS_RECEIPT'`,
      `DELETE FROM app.approval_request WHERE approval_request_no LIKE '${PREFIX}%'`,
      `DELETE FROM logistics.stock_transfer_line WHERE stock_transfer_id IN (${transfers})`,
      `DELETE FROM logistics.stock_transfer WHERE stock_transfer_id IN (${transfers})`,
      `DELETE FROM logistics.goods_issue_line WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM logistics.goods_issue WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM inventory.inventory_balance WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.putaway_task WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt_line WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM quality.disposition_decision WHERE nonconformance_id IN (${nonconformances})`,
      `DELETE FROM quality.nonconformance_lot WHERE nonconformance_id IN (${nonconformances})`,
      `DELETE FROM quality.nonconformance WHERE nonconformance_id IN (${nonconformances})`,
      `DELETE FROM quality.inspection_request_event WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.lot_four_m_change WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.item_inspection_level_history WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_result_lot WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.inspection_result WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.inspection_request WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (SELECT inspection_plan_id FROM quality.inspection_plan WHERE item_id IN (${items}))`,
      `DELETE FROM quality.inspection_plan WHERE item_id IN (${items})`,
      `DELETE FROM trace.inbound_lot_event WHERE inbound_lot_id IN (${inboundLots})`,
      `DELETE FROM trace.lot_lifecycle_history WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_status_event WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_hold WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_external_identifier WHERE lot_id IN (${lots})`,
      `UPDATE logistics.inbound_receipt_line SET lot_id = NULL WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.inbound_lot WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.inbound_receipt_po_allocation WHERE inbound_receipt_line_id IN (SELECT inbound_receipt_line_id FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts}))`,
      `DELETE FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts})`,
      `DELETE FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.purchase_order_line WHERE purchase_order_id IN (SELECT purchase_order_id FROM logistics.purchase_order WHERE plant_id IN (${plants}))`,
      `DELETE FROM logistics.purchase_order WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.material_lot_batch WHERE plant_id IN (${plants})`,
      `DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`,
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%')`,
      `DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`,
      ...(keyList === '' ? [] : [`DELETE FROM app.idempotency_record WHERE idempotency_key IN (${keyList})`]),
      `DELETE FROM app.idempotency_record WHERE app_user_id IN (${users})`,
      `DELETE FROM app.user_role WHERE app_user_id IN (${users})`,
      `DELETE FROM app.role_permission WHERE role_id IN (${roles})`,
      `DELETE FROM app.role WHERE role_code LIKE '${PREFIX}%'`,
      `DELETE FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
  }
});
