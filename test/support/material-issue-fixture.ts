/**
 * 계획 기반 출고 요청(피처 003) e2e 공용 준비. 한 법인·사업부 아래 공장 여럿, 품목 X·Y·Z·W·V, 공정(= BOM 묶음)마다
 * 다른 소요를 두고 W/O 를 만들어 배포한다. 소요는 BOM 기준 수량 1 · 지시수량 1 이라 `required_qty` 그대로다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { localDate } from '../../src/planning/production-plan/plan-window';
import { SESSION_COOKIE } from '../../src/auth/session-cookie';
import { PrismaService } from '../../src/prisma/prisma.service';
import { basePlantId } from './system-process';

export const ITEMS = ['X', 'Y', 'Z', 'W', 'V'] as const;
export type ItemKey = (typeof ITEMS)[number];

/** 공정 키 → 소요. 같은 자재 줄 둘(XX)도 둔다. */
export const OPERATIONS: Record<string, [ItemKey, number][]> = {
  X70: [['X', 70]],
  X50: [['X', 50]],
  X20: [['X', 20]],
  XYZ: [['X', 20], ['Y', 10], ['Z', 10]],
  WVX: [['W', 20], ['V', 10], ['X', 30]],
  XX: [['X', 10], ['X', 15], ['Y', 5]],
};

const DAY_MS = 24 * 60 * 60 * 1000;

export class MaterialIssueFixture {
  readonly ids: Record<string, bigint> = {};
  readonly items = {} as Record<ItemKey, bigint>;
  readonly operations: Record<string, bigint> = {};
  cookie = '';
  private seq = 0;
  private readonly plants: Record<string, { plantId: bigint; planId: bigint; timezone: string; wip: bigint }> = {};

  constructor(
    private readonly app: INestApplication,
    private readonly prisma: PrismaService,
    readonly prefix: string,
  ) {}

  async setup(): Promise<void> {
    const p = this.prisma;
    const entity = await p.legal_entity.create({
      data: { legal_entity_code: `${this.prefix}-LE`, legal_entity_name: '출고요청시험법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    this.ids.entity = entity.legal_entity_id;
    this.ids.unit = (
      await p.business_unit.create({
        data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${this.prefix}-BU`, business_unit_name: '시험사업부' },
      })
    ).business_unit_id;
    this.ids.otherUnit = (
      await p.business_unit.create({
        data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${this.prefix}-BU2`, business_unit_name: '시험사업부2' },
      })
    ).business_unit_id;
    this.ids.uom = (await p.uom.findFirstOrThrow({ orderBy: { uom_id: 'asc' } })).uom_id;
    const item = (code: string, type: string) =>
      p.item.create({
        data: { item_code: `${this.prefix}-${code}`, item_name: code, item_type_code: type, base_uom_id: this.ids.uom, fifo_policy_code: 'FIFO' },
      });
    this.ids.fg = (await item('FG', 'FINISHED')).item_id;
    for (const key of ITEMS) this.items[key] = (await item(key, 'RAW_MATERIAL')).item_id;

    const process = await p.process.create({
      data: { plant_id: await basePlantId(p), process_code: `${this.prefix}-PR`, process_name: '조립', process_type_code: 'MACHINING' },
    });
    const routing = await p.routing.create({
      data: { item_id: this.ids.fg, routing_code: `${this.prefix}-RT`, routing_version: 1, status_code: 'CONFIRMED' },
    });
    this.ids.routing = routing.routing_id;
    const bom = await p.bom.create({
      data: {
        parent_item_id: this.ids.fg, bom_code: `${this.prefix}-BOM`, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: this.ids.uom,
      },
    });
    this.ids.bom = bom.bom_id;
    let sequence = 0;
    for (const [index, [key, needs]] of Object.entries(OPERATIONS).entries()) {
      const operation = await p.routing_operation.create({
        data: { routing_id: routing.routing_id, operation_seq: (index + 1) * 10, process_id: process.process_id, operation_name: key },
      });
      this.operations[key] = operation.routing_operation_id;
      for (const [itemKey, qty] of needs) {
        await p.bom_component.create({
          data: {
            bom_id: bom.bom_id, component_item_id: this.items[itemKey], required_qty: qty,
            routing_operation_id: operation.routing_operation_id, uom_id: this.ids.uom, sequence_no: ++sequence,
          },
        });
      }
    }

    const user = await p.app_user.create({ data: { login_id: `${this.prefix}-U`, user_name: '출고요청시험', status_code: 'EMPLOYED' } });
    this.ids.user = user.app_user_id;
    const role = await p.role.create({ data: { role_code: `${this.prefix}-R`, role_name: '출고요청시험' } });
    await p.role_permission.createMany({
      data: ['W-02-04', 'W-02-05', 'W-02-06', 'W-02-10', 'W-02-11', 'W-06-06'].map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    await p.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    this.cookie = `${SESSION_COOKIE}=${this.app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
  }

  /** 공장 하나 — 계획(ERP W/O 1건)과 생산 현장 창고·위치를 함께 만든다. */
  async plant(key: string, timezone = 'Asia/Ho_Chi_Minh'): Promise<bigint> {
    const p = this.prisma;
    const plant = await p.plant.create({
      data: { legal_entity_id: this.ids.entity, business_unit_id: this.ids.unit, plant_code: `${this.prefix}-${key}`, plant_name: key, timezone_code: timezone },
    });
    const wip = await this.warehouse(plant.plant_id, `${key}-WIP`);
    const plan = await this.plan(plant.plant_id, key, this.ids.unit);
    this.plants[key] = { plantId: plant.plant_id, planId: plan, timezone, wip: wip.locationId };
    return plant.plant_id;
  }

  async plan(plantId: bigint, key: string, businessUnitId: bigint): Promise<bigint> {
    const order = await this.prisma.production_order.create({
      data: {
        production_order_no: `${this.prefix}-PO-${key}`, business_unit_id: businessUnitId, plant_id: plantId,
        item_id: this.ids.fg, order_qty: 100, uom_id: this.ids.uom, status_code: 'RECEIVED',
      },
    });
    return (
      await this.prisma.production_plan.create({
        data: {
          production_order_id: order.production_order_id, plan_no: `${this.prefix}-PP-${key}`, plan_date: new Date('2026-09-15T00:00:00.000Z'),
          planned_qty: 100, uom_id: this.ids.uom, bom_id: this.ids.bom, routing_id: this.ids.routing, status_code: 'CONFIRMED',
        },
      })
    ).production_plan_id;
  }

  /** 다른 사업부의 ERP W/O 계획(FR-035). */
  async otherUnitPlan(plantKey: string): Promise<bigint> {
    return this.plan(this.plants[plantKey].plantId, `${plantKey}-BU2`, this.ids.otherUnit);
  }

  async warehouse(plantId: bigint, code: string, type = 'GENERAL'): Promise<{ warehouseId: bigint; locationId: bigint }> {
    const wh = await this.prisma.warehouse.create({
      data: {
        plant_id: plantId, business_unit_id: this.ids.unit, warehouse_code: `${this.prefix}-${code}`,
        warehouse_name: code, warehouse_type_code: type, management_level_code: 'WAREHOUSE',
      },
    });
    const location = await this.prisma.location.create({
      data: { warehouse_id: wh.warehouse_id, location_code: `${this.prefix}-${code}-01`, location_name: code, location_type_code: 'DEFAULT' },
    });
    return { warehouseId: wh.warehouse_id, locationId: location.location_id };
  }

  async stock(at: { warehouseId: bigint; locationId: bigint }, item: ItemKey, qty: number, created = '2026-10-01T00:00:00Z'): Promise<bigint> {
    const warehouse = await this.prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: at.warehouseId } });
    const lot = await this.prisma.lot.create({
      data: {
        lot_no: `${this.prefix}-L${++this.seq}`, item_id: this.items[item], lot_type_code: 'MATERIAL', plant_id: warehouse.plant_id,
        initial_qty: qty, uom_id: this.ids.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', created_at: new Date(created),
      },
    });
    await this.prisma.inventory_balance.create({
      data: {
        legal_entity_id: this.ids.entity, business_unit_id: this.ids.unit, plant_id: warehouse.plant_id,
        warehouse_id: at.warehouseId, location_id: at.locationId, item_id: this.items[item], lot_id: lot.lot_id,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: qty, uom_id: this.ids.uom,
      },
    });
    return lot.lot_id;
  }

  /**
   * 라인 담당 부서. `warehouseIds` 가 그 공장의 생산창고 «전부»가 된다 — 판정은 공장 단위 창고 유형이라, 앞 시험이 만든
   * 이 묶음의 생산창고는 그 공장에서 일반창고로 되돌린다(시험마다 새 창고 묶음).
   */
  async department(code: string, warehouseIds: bigint[]): Promise<bigint> {
    const department = await this.prisma.department.create({
      data: { department_code: `${this.prefix}-${code}`, department_name: code },
    });
    const plants = await this.prisma.warehouse.findMany({ where: { warehouse_id: { in: warehouseIds } }, select: { plant_id: true }, distinct: ['plant_id'] });
    await this.prisma.warehouse.updateMany({
      where: { plant_id: { in: plants.map((row) => row.plant_id) }, warehouse_code: { startsWith: this.prefix }, warehouse_type_code: 'PRODUCTION' },
      data: { warehouse_type_code: 'GENERAL' },
    });
    await this.prisma.warehouse.updateMany({ where: { warehouse_id: { in: warehouseIds } }, data: { warehouse_type_code: 'PRODUCTION' } });
    return department.department_id;
  }

  /** 라인. `wip=false` 면 생산 현장 위치가 없는 라인이다. */
  async line(plantKey: string, code: string, departmentId: bigint | null, wip = true): Promise<bigint> {
    return (
      await this.prisma.production_line.create({
        data: {
          plant_id: this.plants[plantKey].plantId, line_code: `${this.prefix}-${code}`, line_name: code,
          department_id: departmentId, default_wip_location_id: wip ? this.plants[plantKey].wip : null,
        },
      })
    ).production_line_id;
  }

  /**
   * 같은 부서(같은 생산창고)의 옆 라인. 같은 라인에 W/O 를 연달아 배포하면 뒤 W/O 가 앞 W/O 의 남는 봉지를 이관 예정으로
   * 받는다(C안 · 사용자 결정 2026-12-10). 서로 따로 집는 W/O 가 필요한 시험이 쓴다.
   */
  async lineBeside(lineId: bigint): Promise<bigint> {
    const line = await this.prisma.production_line.findUniqueOrThrow({ where: { production_line_id: lineId } });
    return (await this.prisma.production_line.create({
      data: {
        plant_id: line.plant_id, line_code: `${line.line_code}-${++this.seq}`, line_name: line.line_name,
        department_id: line.department_id, default_wip_location_id: line.default_wip_location_id,
      },
    })).production_line_id;
  }

  /** 공장 현지 오늘에서 `days` 뒤의 다음 `weekday`(0 = 일). 출고 작업일이 미래가 되도록 7일 이상 띄운다. */
  nextWeekday(plantKey: string, weekday: number, atLeastDays = 7): string {
    const today = localDate(new Date(), this.plants[plantKey].timezone);
    let date = new Date(new Date(`${today}T00:00:00.000Z`).getTime() + atLeastDays * DAY_MS);
    while (date.getUTCDay() !== weekday) date = new Date(date.getTime() + DAY_MS);
    return date.toISOString().slice(0, 10);
  }

  async workOrder(input: { plantKey: string; lineId: bigint; operation: string; productionDate: string; planId?: bigint }): Promise<bigint> {
    const plant = this.plants[input.plantKey];
    const row = await this.prisma.work_order.create({
      data: {
        work_order_no: `${this.prefix}-WO${++this.seq}`, production_plan_id: input.planId ?? plant.planId,
        routing_operation_id: this.operations[input.operation], item_id: this.ids.fg, order_qty: 1, uom_id: this.ids.uom,
        status_code: 'PLANNED', production_line_id: input.lineId, planned_start_at: new Date(`${input.productionDate}T03:00:00.000Z`),
        default_wip_location_id: plant.wip, default_fg_location_id: plant.wip, default_scrap_location_id: plant.wip,
      },
    });
    return row.work_order_id;
  }

  release(workOrderId: bigint) {
    return request(this.app.getHttpServer())
      .post(`/api/production/work-orders/${workOrderId}:release`)
      .set('Cookie', this.cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '1')
      .send({ lotSize: 1 });
  }

  requests(workOrderId: bigint) {
    return this.prisma.material_issue_request.findMany({
      where: { work_order_id: workOrderId },
      include: { material_issue_request_line: { orderBy: { line_no: 'asc' } } },
      orderBy: { source_warehouse_id: 'asc' },
    });
  }

  pickings(requestId: bigint) {
    return this.prisma.picking_order.findMany({
      where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId },
      include: { picking_line: true },
    });
  }

  /**
   * 요청 줄을 가리키는 피킹 줄. 통째 지시서는 줄 없이 나오고 줄은 작업자가 LOT 을 찍을 때 생기므로(#1439), 없으면 열린 지시서에
   * 그 창고 잔액의 LOT 으로 계획 = 요청 양 · 집은 양 0 인 줄을 만든다. 집은 양·잔액은 부르는 쪽이 맞춘다.
   */
  async pickingLineFor(requestLineId: bigint) {
    const found = await this.prisma.picking_line.findFirst({ where: { material_issue_request_line_id: requestLineId } });
    if (found) return found;
    const line = await this.prisma.material_issue_request_line.findUniqueOrThrow({ where: { material_issue_request_line_id: requestLineId } });
    const order = await this.prisma.picking_order.findFirstOrThrow({
      where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: line.material_issue_request_id, status_code: { not: 'CANCELLED' } },
      include: { _count: { select: { picking_line: true } } },
    });
    // 배정과 같은 순서 — 가용이 남은 가장 오래된 LOT.
    const balance = await this.prisma.inventory_balance.findFirstOrThrow({
      where: { warehouse_id: order.warehouse_id, item_id: line.item_id, lot_id: { not: null }, inventory_status_code: 'AVAILABLE', available_qty: { gt: 0 } },
      orderBy: [{ lot: { created_at: 'asc' } }, { lot_id: 'asc' }],
    });
    return this.prisma.picking_line.create({
      data: {
        picking_order_id: order.picking_order_id, line_no: order._count.picking_line + 1, item_id: line.item_id, lot_id: balance.lot_id as bigint,
        location_id: balance.location_id, planned_qty: line.requested_qty, picked_qty: 0, uom_id: line.uom_id, status_code: 'REGISTERED', recommended: false,
        material_issue_request_line_id: requestLineId,
      },
    });
  }

  /** 관리웹 수동 실적 한 건(정정 없는 원본) — 배포 상태 W/O 에도 들어온다. 작업자는 공장마다 하나를 만든다. */
  async result(workOrderId: bigint, goodQty: number): Promise<bigint> {
    const p = this.prisma;
    const work = await p.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, select: { production_line: { select: { plant_id: true } } } });
    const plantId = work.production_line?.plant_id ?? this.ids.p1;
    const workerNo = `${this.prefix}-W${plantId}`;
    const worker = await p.worker.findUnique({ where: { worker_no: workerNo } })
      ?? await p.worker.create({ data: { worker_no: workerNo, worker_name: '실적시험', business_unit_id: this.ids.unit, plant_id: plantId, status_code: 'EMPLOYED' } });
    const key = randomUUID();
    const row = await p.production_result.create({ data: {
      production_result_no: `${this.prefix}-PR-${key.slice(0, 8)}`, work_order_id: workOrderId, result_sequence: 1, good_qty: goodQty, uom_id: this.ids.uom,
      result_source_code: 'MANUAL', occurred_at: new Date(), worker_id: worker.worker_id, status_code: 'CONFIRMED', idempotency_key: `${this.prefix}-${key}`,
    } });
    // API 와 같게 — 작업 시작 없이 올린 첫 실적은 배포 W/O 를 진행 중으로 옮긴다.
    await p.work_order.updateMany({ where: { work_order_id: workOrderId, status_code: 'RELEASED' }, data: { status_code: 'IN_PROGRESS', version_no: { increment: 1 } } });
    return row.production_result_id;
  }

  /**
   * 피킹 줄에서 낸 출고(전기됨) 한 건 — 줄의 나간 양은 출고 줄로 센다(닫힘이 안 나간 양만 푼다 · 사용자 결정 2026-12-21).
   * 재고·요청 줄은 부르는 쪽이 옮긴다.
   */
  private issueSeq = 0;
  async postedIssue(
    warehouseId: bigint, line: { picking_line_id: bigint; picking_order_id: bigint; item_id: bigint; lot_id: bigint; location_id: bigint; uom_id: bigint }, qty: number,
  ): Promise<void> {
    this.issueSeq += 1;
    const issue = await this.prisma.goods_issue.create({ data: {
      goods_issue_no: `${this.prefix}-GI-${String(this.issueSeq)}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER',
      source_document_id: line.picking_order_id, source_warehouse_id: warehouseId, issued_at: new Date(), status_code: 'POSTED',
    } });
    await this.prisma.goods_issue_line.create({ data: {
      goods_issue_id: issue.goods_issue_id, line_no: 1, item_id: line.item_id, lot_id: line.lot_id, issue_qty: qty, uom_id: line.uom_id,
      source_location_id: line.location_id, picking_line_id: line.picking_line_id,
    } });
  }

  async cleanup(): Promise<void> {
    const p = this.prisma;
    const prefix = this.prefix;
    const plant = { plant: { plant_code: { startsWith: prefix } } };
    const workOrder = { work_order: { work_order_no: { startsWith: prefix } } };
    const warehouse = { warehouse: { warehouse_code: { startsWith: prefix } } };
    const users = await p.app_user.findMany({ where: { login_id: { startsWith: prefix } }, select: { app_user_id: true } });
    const userIds = users.map((u) => u.app_user_id);
    // 러너 시험이 남기는 인계 알림 — 담당자(이 준비의 사용자)를 가리키므로 사용자보다 먼저 지운다.
    await p.zalo_delivery.deleteMany({ where: { recipient_user_id: { in: userIds } } });
    await p.notification.deleteMany({ where: { recipient_user_id: { in: userIds } } });
    await p.handover_alert_recipient.deleteMany({ where: { setting: plant } });
    await p.handover_alert_setting.deleteMany({ where: plant });
    // 집고 낸 결과를 표에 옮긴 출고(`postedIssue`) — 피킹 줄을 가리키므로 먼저 지운다.
    await p.goods_issue_line.deleteMany({ where: { goods_issue: { goods_issue_no: { startsWith: prefix } } } });
    await p.goods_issue.deleteMany({ where: { goods_issue_no: { startsWith: prefix } } });
    await p.picking_line.deleteMany({ where: { picking_order: warehouse } });
    await p.picking_order.deleteMany({ where: warehouse });
    // W/O 출고 요청과, 배포가 자재창고에 낸 요청.
    const requests = { OR: [workOrder, { demand_work_order: workOrder.work_order }] };
    await p.material_issue_request_line.deleteMany({ where: { material_issue_request: requests } });
    // 이관 예정(C안)은 요청·W/O 를 가리킨다 — 요청보다 먼저 지운다.
    await p.work_order_transfer_plan.deleteMany({ where: { to_work_order: workOrder.work_order } });
    await p.material_issue_request.deleteMany({ where: requests });
    await p.inventory_balance.deleteMany({ where: plant });
    await p.lot_lifecycle_history.deleteMany({ where: { lot: plant } });
    // 부분 출고 분할 계보(피처 008) — 부모·자식이 같은 공장이라 lot 은 한 문장으로 지운다.
    await p.lot_relation.deleteMany({ where: { lot_lot_relation_target_lot_idTolot: plant } });
    await p.lot.deleteMany({ where: plant });
    // 배포가 품목 PQC 기준 없이도 생략(SKIPPED) PQC 의뢰를 세운다(omf-all-around#366) — W/O 보다 먼저 지운다.
    await p.inspection_request.deleteMany({ where: workOrder });
    await p.work_order.deleteMany({ where: { work_order_no: { startsWith: prefix } } });
    // 마감한 W/O 는 고칠 수 없어 마감한 작업자를 비우지 못한다 — W/O 뒤에 지운다.
    await p.worker.deleteMany({ where: { worker_no: { startsWith: prefix } } });
    await p.production_plan.deleteMany({ where: { plan_no: { startsWith: prefix } } });
    await p.production_order.deleteMany({ where: { production_order_no: { startsWith: prefix } } });
    await p.production_line.deleteMany({ where: { line_code: { startsWith: prefix } } });
    // W/O 취소·마감이 라인 부서로 남기는 알림 사건(피처 001) — 부서보다 먼저 지운다.
    const events = await p.notification_event.findMany({
      where: { department: { department_code: { startsWith: prefix } } },
      select: { notification_event_id: true },
    });
    const eventIds = events.map((e) => e.notification_event_id);
    await p.zalo_delivery.deleteMany({ where: { notification_event_id: { in: eventIds } } });
    await p.notification.deleteMany({ where: { notification_event_id: { in: eventIds } } });
    await p.notification_event.deleteMany({ where: { notification_event_id: { in: eventIds } } });
    await p.department.deleteMany({ where: { department_code: { startsWith: prefix } } });
    await p.location.deleteMany({ where: warehouse });
    await p.warehouse.deleteMany({ where: { warehouse_code: { startsWith: prefix } } });
    await p.operation_policy.deleteMany({ where: plant });
    await p.material_issue_release_setting.deleteMany({ where: plant });
    await p.bom_component.deleteMany({ where: { bom: { bom_code: { startsWith: prefix } } } });
    await p.bom.deleteMany({ where: { bom_code: { startsWith: prefix } } });
    await p.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: prefix } } } });
    await p.routing.deleteMany({ where: { routing_code: { startsWith: prefix } } });
    await p.process.deleteMany({ where: { process_code: { startsWith: prefix } } });
    await p.item_uom_conversion.deleteMany({ where: { item: { item_code: { startsWith: prefix } } } });
    await p.item.deleteMany({ where: { item_code: { startsWith: prefix } } });
    await p.plant.deleteMany({ where: { plant_code: { startsWith: prefix } } });
    await p.business_unit.deleteMany({ where: { business_unit_code: { startsWith: prefix } } });
    await p.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: prefix } } });
    await p.idempotency_record.deleteMany({ where: { app_user_id: { in: userIds } } });
    await p.user_role.deleteMany({ where: { app_user_id: { in: userIds } } });
    await p.app_user.deleteMany({ where: { app_user_id: { in: userIds } } });
    const roles = await p.role.findMany({ where: { role_code: { startsWith: prefix } }, select: { role_id: true } });
    await p.role_permission.deleteMany({ where: { role_id: { in: roles.map((r) => r.role_id) } } });
    await p.role.deleteMany({ where: { role_id: { in: roles.map((r) => r.role_id) } } });
  }
}
