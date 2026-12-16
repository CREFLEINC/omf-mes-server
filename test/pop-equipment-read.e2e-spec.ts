/**
 * POP 의 옆 설비 — 같은 공장의 가동 설비 목록·그 설비의 W/O 목록·점검 항목 읽기와 그 설비로 작업 시작(장부 P-123) (e2e).
 *
 * 다른 공장 설비·없는 설비·비가동 설비는 같은 401 이다(있는지 드러내지 않는다).
 * ⚠ 단말 토큰은 `terminal.service.ts` 가 서명하는 클레임 그대로 직접 낸다(다른 단말 e2e 와 같은 관례).
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'POPEQRD';

describe('POP 옆 설비 읽기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  const ids: Record<string, bigint> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await fixtures();
  }, 120_000);

  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await app.close();
    }
  });

  const get = (path: string, query: Record<string, unknown> = {}) =>
    request(app.getHttpServer()).get(`/api${path}`).query(query).set('Authorization', `Bearer ${token}`);

  it('POP 이 같은 공장의 가동·활성 설비 목록을 읽는다 — 공장·상태는 단말 기준으로 덮어쓴다', async () => {
    const response = await get('/mdm/equipments', { statusCode: 'RETIRED', size: 100 }).expect(200);

    const codes = (response.body.items as { equipmentCode: string }[]).map((item) => item.equipmentCode).filter((code) => code.startsWith(PREFIX));
    expect(codes.sort()).toEqual([`${PREFIX}-E1`, `${PREFIX}-E2`]);
  });

  it('다른 공장을 걸어 설비 목록을 읽으면 401 이다', async () => {
    await get('/mdm/equipments', { plantId: Number(ids.otherPlant) }).expect(401);
  });

  it('같은 공장 옆 설비로 W/O 목록을 읽는다', async () => {
    const response = await get('/production/work-orders', { open: 'true', plannedEquipmentId: Number(ids.e2), size: 100 }).expect(200);

    const numbers = (response.body.items as { workOrderNo: string }[]).map((item) => item.workOrderNo);
    expect(numbers).toEqual([`${PREFIX}-WO-E2`]);
  });

  it('다른 공장 설비·없는 설비로 W/O 목록을 읽으면 같은 401 이다 — 옛 설비 번호라 이 단말의 설비와 다시 시작을 알린다(사용자 2026-12-16)', async () => {
    const stale = (equipmentId: bigint | number) => ({ errors: [{ scope: 'screen', code: 'TERMINAL_EQUIPMENT_STALE',
      message: `없는 설비(#${equipmentId})로 조회했습니다. 이 단말의 설비는 ${PREFIX}(${PREFIX}-E1)입니다. POP 을 다시 시작하세요.` }] });
    const foreign = await get('/production/work-orders', { open: 'true', plannedEquipmentId: Number(ids.foreign) }).expect(401);
    const missing = await get('/production/work-orders', { open: 'true', plannedEquipmentId: 999_999_999 }).expect(401);

    expect(foreign.body).toEqual(stale(ids.foreign));
    expect(missing.body).toEqual(stale(999_999_999));
    // 설비 이름은 기준정보 값이라 번역 표가 아니라 요청 언어의 이름을 넣는다.
    const vi = await get('/production/work-orders', { open: 'true', plannedEquipmentId: 999_999_999 }).set('Accept-Language', 'vi').expect(401);
    expect(vi.body.errors[0].message).toBe('Đã tra cứu bằng thiết bị không tồn tại (#999999999). Thiết bị của máy này là Máy ép 1 (POPEQRD-E1). Hãy khởi động lại POP.');
  });

  it('베트남어 이름 — W/O 목록 · 단말 정보 · 단말 공정이 공정 · 설비의 베트남어 이름을 싣고, 이름을 안 넣은 설비는 null 이다', async () => {
    const orders = await get('/production/work-orders', { open: 'true', plannedEquipmentId: Number(ids.e2), size: 100 }).expect(200);
    expect(orders.body.items[0]).toMatchObject({ processNameVi: 'Ép phun', plannedEquipmentNameVi: null });
    const own = await get('/production/work-orders', { open: 'true', plannedEquipmentId: Number(ids.e1), size: 100 }).expect(200);
    expect(own.body.items[0]).toMatchObject({ plannedEquipmentNameVi: 'Máy ép 1' });

    const terminal = await get(`/mdm/terminals/${ids.terminal}`).expect(200);
    expect(terminal.body).toMatchObject({ equipmentNameVi: 'Máy ép 1' });
    const processes = await get(`/mdm/terminals/${ids.terminal}/processes`).expect(200);
    expect(processes.body.items).toMatchObject([{ processNameVi: 'Ép phun' }]);
  });

  const start = (equipmentId: bigint) =>
    request(app.getHttpServer()).post('/api/production/work-sessions')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-W1`)
      .send({ workOrderId: Number(ids.woE2), equipmentId: Number(equipmentId), startedAt: '2026-10-26T02:00:00.000Z' });

  it('설비 붙은 POP 이 옆 설비의 점검 항목을 읽는다 — 다른 공장·비가동 설비는 401', async () => {
    await get(`/mdm/equipments/${ids.e2}/inspection-items`).expect(200);
    await get(`/mdm/equipments/${ids.foreign}/inspection-items`).expect(401);
    await get(`/mdm/equipments/${ids.retired}/inspection-items`).expect(401);
    await get(`/mdm/equipments/${ids.inactive}/inspection-items`).expect(401);
  });

  it('설비 붙은 POP 이 옆 설비로 작업을 시작한다 — 다른 공장·비가동·없는 설비는 같은 401 이고 문구에 조치가 있다', async () => {
    const foreign = await start(ids.foreign).expect(401);
    const retired = await start(ids.retired).expect(401);
    const missing = await start(999_999_999n).expect(401);
    // IN_SERVICE 지만 비활성 — 단말 설비 목록에 안 보이는 설비라 시작도 막는다.
    const inactive = await start(ids.inactive).expect(401);
    expect(inactive.body).toEqual(foreign.body);
    expect(retired.body).toEqual(foreign.body);
    expect(missing.body).toEqual(foreign.body);
    expect(foreign.body.errors[0].message).toContain('가동 중(IN_SERVICE) 설비만');

    const started = await start(ids.e2).expect(201);
    // 세션에는 실은 설비가 남는다 — 단말 설비(E1)와 다르다.
    expect(started.body).toMatchObject({ equipmentId: Number(ids.e2), terminalId: Number(ids.terminal) });
  });

  it('거절 문구의 언어 — Accept-Language 가 vi 면 베트남어, ko 나 헤더가 없으면 한국어로 답하고 code 는 같다', async () => {
    const vi = await start(ids.foreign).set('Accept-Language', 'vi').expect(401);
    const ko = await start(ids.foreign).set('Accept-Language', 'ko').expect(401);
    const none = await start(ids.foreign).expect(401);

    expect(vi.body.errors[0].message).toContain('Chỉ dùng được thiết bị đang hoạt động (IN_SERVICE) thuộc nhà máy của máy này.');
    expect(ko.body.errors[0].message).toContain('가동 중(IN_SERVICE) 설비만');
    expect(none.body).toEqual(ko.body);
    expect(vi.body.errors[0].code).toBe(ko.body.errors[0].code);
  });

  // 맞지 않는 단말 유형 — 「로그인이 필요합니다」가 아니라 맞는 단말·화면을 알린다(상태는 401 그대로).
  it('POP 단말로 PDA 전용 경로(실물 카운트 목록)를 부르면 401 이고 PDA 화면을 안내한다', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/inventory/counts')
      .set('Authorization', `Bearer ${token}`)
      .expect(401);

    expect(response.body.errors[0].message)
      .toBe('이 기능은 PDA(모바일 단말)에서만 쓸 수 있습니다(지금 단말: POP 단말) — PDA(모바일 단말) 실물 카운트(M-01-11)에서 하세요.');
    const vi = await request(app.getHttpServer())
      .get('/api/inventory/counts')
      .set('Authorization', `Bearer ${token}`)
      .set('Accept-Language', 'vi')
      .expect(401);
    expect(vi.body.errors[0].message).toBe(
      'Chức năng này chỉ dùng được trên máy quét (PDA). Máy hiện tại là máy POP. Hãy thực hiện ở «Kiểm kê tồn kho» (M-01-11) trên máy quét (PDA).',
    );
  });

  async function fixtures(): Promise<void> {
    const entity = await prisma.legal_entity.create({ data: {
      legal_entity_code: `${PREFIX}-LE`, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh',
    } });
    const plant = (code: string) => prisma.plant.create({ data: {
      legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-${code}`, plant_name: PREFIX, timezone_code: 'Asia/Ho_Chi_Minh',
    } });
    ids.plant = (await plant('P1')).plant_id;
    ids.otherPlant = (await plant('P2')).plant_id;
    const unit = await prisma.business_unit.create({ data: {
      legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: PREFIX,
    } });
    await prisma.worker.create({ data: {
      worker_no: `${PREFIX}-W1`, worker_name: PREFIX, business_unit_id: unit.business_unit_id, plant_id: ids.plant, status_code: 'EMPLOYED',
    } });
    const equipment = async (code: string, plantId: bigint, status = 'IN_SERVICE', active = true) => (await prisma.equipment.create({ data: {
      plant_id: plantId, equipment_code: `${PREFIX}-${code}`, equipment_name: PREFIX, equipment_type_code: 'MACHINE', status_code: status,
      is_active: active,
    } })).equipment_id;
    ids.e1 = await equipment('E1', ids.plant);
    await prisma.equipment.update({ where: { equipment_id: ids.e1 }, data: { name_vi: 'Máy ép 1' } });
    ids.e2 = await equipment('E2', ids.plant);
    ids.retired = await equipment('E3', ids.plant, 'RETIRED');
    ids.foreign = await equipment('E4', ids.otherPlant);
    ids.inactive = await equipment('E5', ids.plant, 'IN_SERVICE', false);

    const uom = await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } });
    const item = await prisma.item.create({ data: {
      item_code: `${PREFIX}-ITEM`, item_name: PREFIX, item_type_code: 'FINISHED_GOOD', base_uom_id: uom.uom_id,
    } });
    const process = await prisma.process.create({ data: { plant_id: ids.plant, process_code: `${PREFIX}-PR`, process_name: PREFIX, name_vi: 'Ép phun', process_type_code: 'PRODUCTION' } });
    const line = await prisma.production_line.create({ data: { plant_id: ids.plant, line_code: `${PREFIX}-LINE`, line_name: PREFIX } });
    const routing = await prisma.routing.create({ data: { item_id: item.item_id, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'ACTIVE' } });
    const operation = await prisma.routing_operation.create({ data: {
      routing_id: routing.routing_id, operation_seq: 10, process_id: process.process_id, operation_name: PREFIX,
    } });
    for (const [key, equipmentId] of [['E1', ids.e1], ['E2', ids.e2]] as const) {
      ids[`wo${key}`] = (await prisma.work_order.create({ data: {
        work_order_no: `${PREFIX}-WO-${key}`, routing_operation_id: operation.routing_operation_id, item_id: item.item_id, order_qty: 10,
        uom_id: uom.uom_id, status_code: 'RELEASED', production_line_id: line.production_line_id, planned_equipment_id: equipmentId,
        released_at: new Date('2026-10-26T01:00:00.000Z'),
      } })).work_order_id;
    }

    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${PREFIX}-POP`, plant_id: ids.plant, terminal_type_code: 'POP', status_code: 'RUNNING', equipment_id: ids.e1,
    } });
    ids.terminal = terminal.terminal_id;
    await prisma.terminal_process.create({ data: { terminal_id: terminal.terminal_id, process_id: process.process_id, can_start_work: true } });
    token = app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version,
      terminalCode: terminal.terminal_code, plantId: Number(ids.plant),
    });
  }

  async function cleanup(): Promise<void> {
    if (!prisma) return;
    const workOrders = `SELECT work_order_id FROM production.work_order WHERE work_order_no LIKE '${PREFIX}%'`;
    for (const table of ['work_session_event', 'work_session_worker']) {
      await prisma.$executeRawUnsafe(`DELETE FROM production.${table} WHERE work_session_id IN (
        SELECT work_session_id FROM production.work_session WHERE work_order_id IN (${workOrders}))`);
    }
    await prisma.$executeRawUnsafe(`DELETE FROM production.work_session WHERE work_order_id IN (${workOrders})`);
    const terminals = (await prisma.terminal.findMany({ where: { terminal_code: { startsWith: PREFIX } }, select: { terminal_id: true } }))
      .map((row) => row.terminal_id);
    await prisma.audit_event.deleteMany({ where: { terminal_id: { in: terminals } } });
    await prisma.terminal_process.deleteMany({ where: { terminal_id: { in: terminals } } });
    await prisma.terminal.deleteMany({ where: { terminal_id: { in: terminals } } });
    await prisma.work_order.deleteMany({ where: { work_order_no: { startsWith: PREFIX } } });
    await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: PREFIX } } } });
    await prisma.routing.deleteMany({ where: { routing_code: { startsWith: PREFIX } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.equipment.deleteMany({ where: { equipment_code: { startsWith: PREFIX } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
  }
});
