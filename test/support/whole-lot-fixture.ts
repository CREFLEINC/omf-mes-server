/**
 * 피처 021 생산 창고 LOT 통째 출고 e2e 공용 — 003·004 준비(`ReplenishmentFixture`) 위에 생산 창고(위치 둘)·LOT 번호·
 * PDA 단말·계정(권한별)·통째 오퍼레이션 도우미를 더한다.
 * ⛔ 정리하지 않는다 — 출고 전기가 원장을 남겨 LOT·위치를 지울 수 없다(close-adjustment 선례). 접두어로 갈린다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { SESSION_COOKIE } from '../../src/auth/session-cookie';
import { localDate } from '../../src/planning/production-plan/plan-window';
import { PrismaService } from '../../src/prisma/prisma.service';
import { ItemKey } from './material-issue-fixture';
import { ReplenishmentFixture } from './replenishment-fixture';

export const HANOI = 'Asia/Ho_Chi_Minh';
const BASE = '/api/logistics/picking-orders';

export interface Pda { terminalId: bigint; token: string; workerNo: string; workerId: bigint }
export type Caller = Pda | string;
export interface Place { warehouseId: bigint; locationId: bigint }
export interface Scene { code: string; lineId: bigint; wh: bigint; l1: Place; l2: Place; other: Place }

export class WholeLotFixture extends ReplenishmentFixture {
  pda!: Pda;
  today = '';
  private scenes = 0;
  private terminals = 0;

  constructor(
    private readonly host: INestApplication,
    private readonly store: PrismaService,
    prefix: string,
  ) {
    super(host, store, prefix);
  }

  async setup(): Promise<void> {
    await super.setup();
    this.ids.p1 = await this.plant('P1', HANOI);
    this.today = localDate(new Date(), HANOI);
    this.pda = await this.terminal('MOBILE');
  }

  http() {
    return request(this.host.getHttpServer());
  }

  /** 단말 하나 — 작업자와 토큰. `warehouseId` 는 단말 창고(목록 범위 FR-020a). */
  async terminal(type: 'MOBILE' | 'POP', warehouseId: bigint | null = null, plantId: bigint = this.ids.p1): Promise<Pda> {
    const code = `${this.prefix}-T${++this.terminals}`;
    const terminal = await this.store.terminal.create({
      data: { terminal_code: code, plant_id: plantId, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    const worker = await this.store.worker.create({
      data: { worker_no: `${code}-W`, worker_name: `통째작업자${this.terminals}`, business_unit_id: this.ids.unit, plant_id: plantId, status_code: 'EMPLOYED' },
    });
    return {
      terminalId: terminal.terminal_id, workerNo: worker.worker_no, workerId: worker.worker_id,
      token: this.host.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: code, plantId: Number(plantId) }),
    };
  }

  /** 권한 `permissions` 만 가진 계정의 세션 쿠키. */
  async account(key: string, permissions: string[]): Promise<string> {
    const user = await this.store.app_user.create({ data: { login_id: `${this.prefix}-A${key}`, user_name: `통째계정${key}`, status_code: 'EMPLOYED' } });
    const role = await this.store.role.create({ data: { role_code: `${this.prefix}-RA${key}`, role_name: `통째계정${key}` } });
    if (permissions.length > 0) await this.store.role_permission.createMany({ data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await this.store.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${this.host.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
  }

  /** 시나리오마다 새 생산 창고(위치 L1·L2)·같은 공장의 다른 창고·라인. 출고 예정이 창고·품목에 쌓이므로 섞지 않는다. */
  async scene(): Promise<Scene> {
    const code = `S${++this.scenes}`;
    const l1 = await this.warehouse(this.ids.p1, `${code}-PW`);
    const l2 = { warehouseId: l1.warehouseId, locationId: (await this.store.location.create({
      data: { warehouse_id: l1.warehouseId, location_code: `${this.prefix}-${code}-PW-02`, location_name: `${code}-L2`, location_type_code: 'DEFAULT' },
    })).location_id };
    const other = await this.warehouse(this.ids.p1, `${code}-OT`);
    const lineId = await this.line('P1', `${code}-L`, await this.department(`${code}-D`, [l1.warehouseId]));
    return { code, lineId, wh: l1.warehouseId, l1, l2, other };
  }

  /** LOT 하나 — `created` 가 선입선출 순서다. */
  async lot(at: Place, item: ItemKey, qty: number, created = '2026-10-01T00:00:00Z'): Promise<{ lotId: bigint; lotNo: string }> {
    const lotId = await this.stock(at, item, qty, created);
    const lot = await this.store.lot.findUniqueOrThrow({ where: { lot_id: lotId }, select: { lot_no: true } });
    return { lotId, lotNo: lot.lot_no };
  }

  /** 같은 LOT 을 다른 위치에 더 둔다(같은 LOT 이 위치 여럿). */
  async more(lotId: bigint, at: Place, item: ItemKey, qty: number): Promise<void> {
    const warehouse = await this.store.warehouse.findUniqueOrThrow({ where: { warehouse_id: at.warehouseId } });
    await this.store.inventory_balance.create({
      data: {
        legal_entity_id: this.ids.entity, business_unit_id: this.ids.unit, plant_id: warehouse.plant_id,
        warehouse_id: at.warehouseId, location_id: at.locationId, item_id: this.items[item], lot_id: lotId,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: qty, uom_id: this.ids.uom,
      },
    });
  }

  /** 오늘 생산 W/O 를 배포 — 오늘이면 바로 배포되어 피킹 지시가 생긴다. `orderQty` 배로 소요가 는다. */
  async released(lineId: bigint, operation: string, orderQty = 1) {
    const workOrderId = await this.workOrder({ plantKey: 'P1', lineId, operation, productionDate: this.today });
    if (orderQty !== 1) await this.store.work_order.update({ where: { work_order_id: workOrderId }, data: { order_qty: orderQty } });
    await this.release(workOrderId).expect(200);
    const [requestRow] = await this.requests(workOrderId);
    const [order] = await this.pickings(requestRow.material_issue_request_id);
    return { workOrderId, request: requestRow, order, orderId: order === undefined ? 0 : Number(order.picking_order_id) };
  }

  as(test: request.Test, caller: Caller): request.Test {
    return typeof caller === 'string'
      ? test.set('Cookie', caller)
      : test.set('Authorization', `Bearer ${caller.token}`).set('X-Worker-No', caller.workerNo);
  }

  detail(orderId: number, caller: Caller = this.pda) {
    return this.as(this.http().get(`${BASE}/${orderId}`), caller);
  }

  orders(query: Record<string, unknown>, caller: Caller = this.pda) {
    return this.as(this.http().get(BASE).query({ size: 100, ...query }), caller);
  }

  pickLot(orderId: number, lotNo: string, caller: Caller = this.pda) {
    return this.as(this.http().post(`${BASE}/${orderId}:pick-lot`).set('Idempotency-Key', randomUUID()), caller)
      .send({ lotNo, businessDate: this.today, occurredAt: new Date().toISOString() });
  }

  unpickLot(orderId: number, lotId: bigint, caller: Caller = this.pda) {
    return this.as(this.http().post(`${BASE}/${orderId}:unpick-lot`).set('Idempotency-Key', randomUUID()), caller).send({ lotId: Number(lotId) });
  }

  preview(orderId: number, caller: Caller = this.pda) {
    return this.as(this.http().get(`${BASE}/${orderId}/completion-preview`), caller);
  }

  complete(orderId: number, body: { token: string; confirmUnpicked?: boolean }, caller: Caller = this.pda) {
    return this.as(this.http().post(`${BASE}/${orderId}:complete`).set('Idempotency-Key', randomUUID()), caller)
      .send({ businessDate: this.today, occurredAt: new Date().toISOString(), ...body });
  }

  /** 피킹 줄·잔액을 한 번에 — 시험이 LOT·위치별로 본다. */
  lines(orderId: number) {
    return this.store.picking_line.findMany({ where: { picking_order_id: orderId }, orderBy: { line_no: 'asc' } });
  }

  balance(lotId: bigint) {
    return this.store.inventory_balance.findMany({ where: { lot_id: lotId }, orderBy: { inventory_balance_id: 'asc' } });
  }
}
