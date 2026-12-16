/**
 * BOM 구성품의 투입 공정과 W/O 공정을 Rev 와 상관없이 (공정 순번 · 공정)으로 맞춘다 — 신규 Rev 는 공정 줄을 새 id 로
 * 복사하는데 구성품은 옛 Rev 줄을 가리킨 채 남는다(사용자 2026-12-13). 배포 · 배포 전 자재 조회 · 부족 조회가 같은 구성품을
 * 고르는지 실제 표에서 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'BOMOPREV';
const LOGIN_ID = 'e2e-bom-op-rev';
const PASSWORD = 'BOM-공정-Rev-비밀번호';
const ROLE = 'E2E_BOM_OP_REV';
const TIMEZONE = 'Asia/Ho_Chi_Minh';

describe('BOM 구성품 투입 공정 — Rev 가 바뀌어도 공정 순번·공정으로 맞춘다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let seq = 0;
  const ids: Record<string, bigint> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeFixtures();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('신규 Rev 로 만든 W/O 를 배포하면 옛 Rev 공정에 걸린 구성품이 출고요청 줄로 담긴다', async () => {
    const rev2 = await newRevision();
    const workOrderId = await workOrder(await operation(rev2, 10));

    await release(workOrderId).expect(200);

    const lines = await prisma.material_issue_request_line.findMany({
      where: { material_issue_request: { work_order_id: workOrderId } },
      orderBy: { line_no: 'asc' },
    });
    expect(lines.map((line) => [line.item_id, line.requested_qty.toNumber()])).toEqual([[ids.matA, 20]]);
  });

  it('옛 Rev 로 만든 W/O 는 구성품을 새 Rev 공정으로 다시 골라도 배포 전 자재 조회와 부족 조회에 그대로 잡힌다', async () => {
    const rev2 = await newRevision();
    const workOrderId = await workOrder(ids.rev1Op20);
    await prisma.bom_component.update({ where: { bom_component_id: ids.componentB }, data: { routing_operation_id: await operation(rev2, 20) } });

    try {
      expect(await requirementItems(workOrderId)).toEqual([[Number(ids.matB), 30]]);
      expect(await shortageItems(workOrderId)).toEqual([[Number(ids.matB), 30]]);
    } finally {
      await prisma.bom_component.update({ where: { bom_component_id: ids.componentB }, data: { routing_operation_id: ids.rev1Op20 } });
    }
  });

  it('새 Rev 에서 공정 순번이 바뀐 줄이면 그 구성품은 담기지 않는다', async () => {
    const rev = await newRevision();
    const moved = await operation(rev, 10);
    await prisma.routing_operation.update({ where: { routing_operation_id: moved }, data: { operation_seq: 15 } });

    expect(await requirementItems(await workOrder(moved))).toEqual([]);
  });

  it('새 Rev 에서 같은 순번의 공정이 바뀐 줄이면 그 구성품은 담기지 않는다', async () => {
    const rev = await newRevision();
    const changed = await operation(rev, 10);
    await prisma.routing_operation.update({ where: { routing_operation_id: changed }, data: { process_id: ids.processOther } });

    expect(await requirementItems(await workOrder(changed))).toEqual([]);
  });

  it('부족 조회는 배포와 같은 구성품 줄을 낸다', async () => {
    const rev2 = await newRevision();
    const workOrderId = await workOrder(await operation(rev2, 20));

    const preview = await requirementItems(workOrderId);
    expect(preview).toEqual([[Number(ids.matB), 30]]);
    expect(await shortageItems(workOrderId)).toEqual(preview);
  });

  /** 확정 Rev 1 에서 신규 Rev 를 발행한다 — 화면과 같은 API 로 공정 줄을 새 id 로 복사한다. */
  async function newRevision(): Promise<bigint> {
    const response = await request(app.getHttpServer())
      .post(`/api/planning/routings/${ids.rev1}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .expect(201);
    return BigInt(response.body.routingId);
  }

  async function operation(routingId: bigint, operationSeq: number): Promise<bigint> {
    const row = await prisma.routing_operation.findFirstOrThrow({ where: { routing_id: routingId, operation_seq: operationSeq } });
    return row.routing_operation_id;
  }

  async function requirementItems(workOrderId: bigint): Promise<[number, number][]> {
    const response = await request(app.getHttpServer())
      .get(`/api/production/work-orders/${workOrderId}/material-requirements`)
      .set('Cookie', cookie)
      .expect(200);
    return response.body.items.map((item: { itemId: number; stockQty: number }) => [item.itemId, item.stockQty]);
  }

  async function shortageItems(workOrderId: bigint): Promise<[number, number][]> {
    const response = await request(app.getHttpServer())
      .get('/api/logistics/material-issue-requests/shortage')
      .query({ workOrderId: Number(workOrderId) })
      .set('Cookie', cookie)
      .expect(200);
    return response.body.items.map((item: { itemId: number; requiredQty: number }) => [item.itemId, item.requiredQty]);
  }

  function release(workOrderId: bigint) {
    return request(app.getHttpServer())
      .post(`/api/production/work-orders/${workOrderId}:release`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '1')
      .send({ lotSize: 10 });
  }

  async function workOrder(routingOperationId: bigint): Promise<bigint> {
    const row = await prisma.work_order.create({
      data: {
        work_order_no: `${PREFIX}-WO${++seq}`,
        production_plan_id: ids.plan,
        routing_operation_id: routingOperationId,
        item_id: ids.itemFg,
        order_qty: 10,
        uom_id: ids.ea,
        status_code: 'PLANNED',
        production_line_id: ids.line,
        default_wip_location_id: ids.wipLocation,
        default_fg_location_id: ids.wipLocation,
        default_scrap_location_id: ids.wipLocation,
      },
    });
    return row.work_order_id;
  }

  async function makeFixtures(): Promise<void> {
    ids.ea = (await prisma.uom.findUniqueOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '공정Rev법인', country_code: 'VN', timezone_code: TIMEZONE },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '공정Rev사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '공정Rev공장', timezone_code: TIMEZONE },
    });
    const item = async (code: string, type: string) =>
      (await prisma.item.create({ data: { item_code: `${PREFIX}-${code}`, item_name: code, item_type_code: type, base_uom_id: ids.ea } })).item_id;
    ids.itemFg = await item('SEMI', 'SEMI_FINISHED');
    ids.matA = await item('MAT-A', 'RAW_MATERIAL');
    ids.matB = await item('MAT-B', 'RAW_MATERIAL');

    const process = async (code: string, name: string) =>
      (await prisma.process.create({ data: { plant_id: plant.plant_id, process_code: `${PREFIX}-${code}`, process_name: name, process_type_code: 'MACHINING' } })).process_id;
    const injection = await process('INJ', '사출');
    const assembly = await process('ASSY', '조립');
    ids.processOther = await process('PAINT', '도장');
    const routing = await prisma.routing.create({
      data: { item_id: ids.itemFg, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'CONFIRMED' },
    });
    ids.rev1 = routing.routing_id;
    const op = async (operationSeq: number, processId: bigint) =>
      (await prisma.routing_operation.create({
        data: { routing_id: routing.routing_id, operation_seq: operationSeq, process_id: processId, operation_name: `${operationSeq}` },
      })).routing_operation_id;
    ids.rev1Op10 = await op(10, injection);
    ids.rev1Op20 = await op(20, assembly);

    const bom = await prisma.bom.create({
      data: {
        parent_item_id: ids.itemFg, bom_code: `${PREFIX}-BOM`, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: ids.ea,
      },
    });
    const component = async (itemId: bigint, qty: number, operationId: bigint, sequenceNo: number) =>
      (await prisma.bom_component.create({
        data: { bom_id: bom.bom_id, component_item_id: itemId, required_qty: qty, uom_id: ids.ea, routing_operation_id: operationId, sequence_no: sequenceNo },
      })).bom_component_id;
    ids.componentA = await component(ids.matA, 2, ids.rev1Op10, 1);
    ids.componentB = await component(ids.matB, 3, ids.rev1Op20, 2);

    const warehouse = async (code: string, type: string) => {
      const wh = await prisma.warehouse.create({
        data: {
          plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-${code}`,
          warehouse_name: code, warehouse_type_code: type, management_level_code: 'WAREHOUSE',
        },
      });
      const location = await prisma.location.create({
        data: { warehouse_id: wh.warehouse_id, location_code: `${PREFIX}-${code}-01`, location_name: code, location_type_code: 'DEFAULT' },
      });
      return { warehouseId: wh.warehouse_id, locationId: location.location_id };
    };
    ids.wipLocation = (await warehouse('WIP', 'GENERAL')).locationId;
    const material = await warehouse('M1', 'MATERIAL');
    for (const [itemId, no] of [[ids.matA, 'A'], [ids.matB, 'B']] as const) {
      const lot = await prisma.lot.create({
        data: {
          lot_no: `${PREFIX}-${no}`, item_id: itemId, lot_type_code: 'MATERIAL', plant_id: plant.plant_id, initial_qty: 1000,
          uom_id: ids.ea, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL',
        },
      });
      await prisma.inventory_balance.create({
        data: {
          legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id,
          warehouse_id: material.warehouseId, location_id: material.locationId, item_id: itemId, lot_id: lot.lot_id,
          quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED',
          on_hand_qty: 1000, uom_id: ids.ea,
        },
      });
    }

    ids.line = (await prisma.production_line.create({
      data: { plant_id: plant.plant_id, line_code: `${PREFIX}-LN`, line_name: '공정Rev라인' },
    })).production_line_id;
    const order = await prisma.production_order.create({
      data: {
        production_order_no: `${PREFIX}-PO`, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id,
        item_id: ids.itemFg, order_qty: 10, uom_id: ids.ea, status_code: 'RECEIVED',
      },
    });
    ids.plan = (await prisma.production_plan.create({
      data: {
        production_order_id: order.production_order_id, plan_no: `${PREFIX}-PP`, plan_date: new Date('2026-12-13T00:00:00.000Z'),
        planned_qty: 10, uom_id: ids.ea, bom_id: bom.bom_id, routing_id: routing.routing_id, status_code: 'CONFIRMED',
      },
    })).production_plan_id;

    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: '공정Rev검사', status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '공정Rev검사용' } });
    await prisma.role_permission.createMany({
      data: ['W-02-04', 'W-02-10', 'W-06-01', 'W-06-05'].map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const login = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    cookie = login.headers['set-cookie'] as unknown as string[];
  }

  async function cleanup(): Promise<void> {
    const plantScope = { plant: { plant_code: { startsWith: PREFIX } } };
    const workOrderScope = { work_order: { work_order_no: { startsWith: PREFIX } } };
    const warehouseScope = { warehouse: { warehouse_code: { startsWith: PREFIX } } };
    const routings = await prisma.routing.findMany({ where: { routing_code: { startsWith: PREFIX } }, select: { routing_id: true } });
    const routingIds = routings.map((row) => row.routing_id);
    await prisma.picking_line.deleteMany({ where: { picking_order: warehouseScope } });
    await prisma.picking_order.deleteMany({ where: warehouseScope });
    await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: workOrderScope } });
    await prisma.work_order_transfer_plan.deleteMany({ where: { to_work_order: workOrderScope.work_order } });
    await prisma.material_issue_request.deleteMany({ where: workOrderScope });
    await prisma.inventory_balance.deleteMany({ where: plantScope });
    await prisma.lot_lifecycle_history.deleteMany({ where: { lot: plantScope } });
    await prisma.inspection_request.deleteMany({ where: workOrderScope });
    await prisma.lot.deleteMany({ where: plantScope });
    await prisma.work_order.deleteMany({ where: { work_order_no: { startsWith: PREFIX } } });
    await prisma.production_plan.deleteMany({ where: { plan_no: { startsWith: PREFIX } } });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.location.deleteMany({ where: warehouseScope });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.bom_component.deleteMany({ where: { bom: { bom_code: { startsWith: PREFIX } } } });
    await prisma.bom.deleteMany({ where: { bom_code: { startsWith: PREFIX } } });
    await prisma.audit_event.deleteMany({ where: { target_type_code: 'ROUTING', target_id: { in: routingIds } } });
    await prisma.routing_operation_dependency.deleteMany({ where: { routing_operation_routing_operation_dependency_predecessor_operation_idTorouting_operation: { routing_id: { in: routingIds } } } });
    await prisma.routing_operation.deleteMany({ where: { routing_id: { in: routingIds } } });
    await prisma.routing.deleteMany({ where: { routing_id: { in: routingIds } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
    const user = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (user) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: user.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
