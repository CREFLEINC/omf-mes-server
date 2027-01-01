/**
 * 피처 017 최종 마감 일괄 매칭 e2e 의 바탕(omf-all-around#363). 016 반제품 픽스처(`WipLotFixture`)를 그대로 쓰고 더한다.
 *
 * - 품목 X(1공정 x_10 · 투입 스캔 사용 · BOM 자재 A 개당 1) — quickstart 의 품목 P 다.
 * - 품목 ABC(016 3공정) — 공정 20 은 투입 스캔 미사용으로 둔다(Q19).
 * - 품목 Q(1공정 · 투입 스캔 미사용 · BOM 자재 B) — 출고 순서 매칭(Q18).
 * - 생산창고 G(위치 관리 · 적치 대기) — W/O 출고·반납 입고의 창고.
 * - 계정 둘: `W-02-05-FINAL` 있는 계정(기본)과 없는 계정(`plainCookie`). POP 단말은 `pop()` 로 만든다.
 *
 * ⭐ W/O 출고는 경로(출고 요청 WORK_ORDER → 피킹 → 출고 라인)를 직접 심는다(019 픽스처와 같다) — 출고 흐름은 그 피처의 e2e 가 본다.
 * ⭐ 마스터는 접두어로 «있으면 쓴다». 거래 행은 실행마다 새 번호(`run`). 시험 데이터는 합성값만 쓴다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { hashPassword } from '../../src/auth/password';
import { PrismaService } from '../../src/prisma/prisma.service';
import { preIssueLots } from './pre-issued-lots';
import { Operation, WipLotFixture } from './wip-lot-fixture';
import type { PreparedTest } from './work-order-issue';

export const FINAL_PERMISSIONS = ['W-02-05-FINAL', 'P-01-03', 'P-02-14', 'W-02-13', 'W-02-14', 'W-02-09'];
const PLAIN_PASSWORD = '최종마감-권한없음';

export interface PopTerminal { terminalId: bigint; token: string; workerNo: string }
export type PopFlags = {
  can_start_work?: boolean; can_input_material?: boolean; can_input_result?: boolean; can_close_work_order?: boolean; can_return_material?: boolean;
  can_print_label?: boolean;
};

export class FinalCloseFixture {
  readonly wip: WipLotFixture;
  plainCookie: string[] = [];
  readonly ids = {
    itemB: 0n, itemQ: 0n, operationQ: 0n, planQ: 0n, g: 0n, gLocation: 0n, defectCode: 0n,
  };

  constructor(private readonly app: INestApplication, private readonly prisma: PrismaService, readonly prefix: string, extraPermissions: string[] = []) {
    this.wip = new WipLotFixture(app, prisma, prefix, [...FINAL_PERMISSIONS, ...extraPermissions]);
  }

  get cookie(): string[] { return this.wip.cookie; }
  get run(): string { return this.wip.run; }
  get uom(): bigint { return this.wip.ids.uom; }
  get itemA(): bigint { return this.wip.ids.itemA; }
  http() { return request(this.app.getHttpServer()); }

  async setup(): Promise<void> {
    await this.wip.setup();
    const p = this.prisma;
    const P = this.prefix;
    const ensure = async <T>(find: () => Promise<T | null>, create: () => Promise<T>): Promise<T> => (await find()) ?? create();
    const w = this.wip.ids;
    // 016 의 3공정 품목 ABC 는 공정 20 이 투입 스캔을 쓰지 않는다(Q19 · FR-018).
    await p.routing_operation.update({ where: { routing_operation_id: this.wip.operations.abc1_20 }, data: { material_input_managed: false } });

    this.ids.itemB = (await ensure(() => p.item.findFirst({ where: { item_code: `${P}-B` } }),
      () => p.item.create({ data: { item_code: `${P}-B`, item_name: `${P} 품목 B`, item_type_code: 'RAW_MATERIAL', base_uom_id: w.uom, lot_controlled: true } }))).item_id;
    this.ids.itemQ = (await ensure(() => p.item.findFirst({ where: { item_code: `${P}-Q` } }),
      () => p.item.create({ data: { item_code: `${P}-Q`, item_name: `${P} 품목 Q`, item_type_code: 'FINISHED', base_uom_id: w.uom, lot_controlled: true } }))).item_id;
    const routing = await ensure(() => p.routing.findFirst({ where: { routing_code: `${P}-RT-Q` } }),
      () => p.routing.create({ data: { item_id: this.ids.itemQ, routing_code: `${P}-RT-Q`, routing_version: 1, status_code: 'CONFIRMED' } }));
    this.ids.operationQ = (await ensure(() => p.routing_operation.findFirst({ where: { routing_id: routing.routing_id } }),
      () => p.routing_operation.create({ data: {
        routing_id: routing.routing_id, operation_seq: 10, process_id: w.p10, operation_name: 'Q-10', material_input_managed: false,
      } }))).routing_operation_id;
    const bom = await ensure(() => p.bom.findFirst({ where: { bom_code: `${P}-BOM-Q` } }), async () => {
      const created = await p.bom.create({ data: {
        parent_item_id: this.ids.itemQ, bom_code: `${P}-BOM-Q`, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: w.uom,
      } });
      await p.bom_component.create({ data: {
        bom_id: created.bom_id, component_item_id: this.ids.itemB, required_qty: 1, routing_operation_id: this.ids.operationQ, uom_id: w.uom, sequence_no: 1,
      } });
      return created;
    });
    const order = await ensure(() => p.production_order.findFirst({ where: { production_order_no: `${P}-PO-Q` } }),
      () => p.production_order.create({ data: {
        production_order_no: `${P}-PO-Q`, business_unit_id: w.unit, plant_id: w.plant, item_id: this.ids.itemQ, order_qty: 1000, uom_id: w.uom, status_code: 'RECEIVED',
      } }));
    this.ids.planQ = (await ensure(() => p.production_plan.findFirst({ where: { plan_no: `${P}-PP-Q` } }),
      () => p.production_plan.create({ data: {
        production_order_id: order.production_order_id, plan_no: `${P}-PP-Q`, plan_date: new Date('2026-11-25T00:00:00.000Z'),
        planned_qty: 1000, uom_id: w.uom, bom_id: bom.bom_id, routing_id: routing.routing_id, status_code: 'CONFIRMED',
      } }))).production_plan_id;

    this.ids.g = (await ensure(() => p.warehouse.findFirst({ where: { warehouse_code: `${P}-G` } }),
      () => p.warehouse.create({ data: {
        plant_id: w.plant, business_unit_id: w.unit, warehouse_code: `${P}-G`, warehouse_name: `${P} 생산창고`,
        warehouse_type_code: 'PRODUCTION', management_level_code: 'LOCATION',
      } }))).warehouse_id;
    this.ids.gLocation = (await ensure(() => p.location.findFirst({ where: { location_code: `${P}-G-S01` } }),
      () => p.location.create({ data: { warehouse_id: this.ids.g, location_code: `${P}-G-S01`, location_name: `${P} 선반`, location_type_code: 'BIN' } }))).location_id;
    this.ids.defectCode = (await ensure(() => p.defect_code.findFirst({ where: { defect_code: `${P}-SCR` } }),
      () => p.defect_code.create({ data: { defect_code: `${P}-SCR`, defect_name: '긁힘', name_vi: 'tray xuoc' } }))).defect_code_id;
    await this.plainLogin();
  }

  /** `W-02-05` 만 있는 계정 — 최종 마감 권한이 없다(Q14). */
  private async plainLogin(): Promise<void> {
    const p = this.prisma;
    const loginId = `e2e-${this.prefix.toLowerCase()}-plain`;
    const roleCode = `${this.prefix}-ROLE-PLAIN`;
    let user = await p.app_user.findUnique({ where: { login_id: loginId } });
    if (user === null) {
      user = await p.app_user.create({ data: { login_id: loginId, user_name: `${this.prefix} 권한없음`, status_code: 'EMPLOYED' } });
      await p.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PLAIN_PASSWORD) } });
      const role = await p.role.create({ data: { role_code: roleCode, role_name: `${this.prefix} 권한없음` } });
      await p.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      await p.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-05' } });
    }
    const response = await this.http().post('/api/app/sessions').set('Idempotency-Key', randomUUID()).send({ loginId, password: PLAIN_PASSWORD }).expect(200);
    const raw: unknown = response.headers['set-cookie'];
    this.plainCookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** 공정(기본 P10)에 배정한 POP 단말 — 작업자는 픽스처 작업자(같은 공장). 반제품 후보·투입(피처 018)은 P20 단말을 쓴다. */
  async pop(code: string, flags: PopFlags, processId: bigint = this.wip.ids.p10): Promise<PopTerminal> {
    const p = this.prisma;
    const terminal = await p.terminal.create({ data: {
      terminal_code: `${this.prefix}-${this.run}-${code}`, plant_id: this.wip.ids.plant, terminal_type_code: 'POP', status_code: 'RUNNING',
    } });
    await p.terminal_process.create({ data: { terminal_id: terminal.terminal_id, process_id: processId, ...flags } });
    return {
      terminalId: terminal.terminal_id, workerNo: this.wip.workerNo,
      token: this.app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(this.wip.ids.plant) }),
    };
  }

  asPop(test: request.Test, pop: PopTerminal): request.Test {
    return test.set('Authorization', `Bearer ${pop.token}`).set('X-Worker-No', pop.workerNo);
  }

  /** 배포한 W/O(선발행 슬롯 `lots` 개, 슬롯당 `lotSize`). Q 는 투입 스캔 미사용 품목이다. */
  async released(operation: Operation | 'q_10', lotSize = 100, lots = 2): Promise<{ workOrderId: bigint; slots: { lot_id: bigint; lot_no: string }[] }> {
    if (operation !== 'q_10') {
      const { workOrderId, lots: slots } = await this.wip.releasedWorkOrder(operation, lotSize * lots, lotSize);
      await this.started(workOrderId);
      return { workOrderId, slots };
    }
    const row = await this.prisma.work_order.create({ data: {
      work_order_no: `${this.prefix}-${this.run}-WOQ${this.wip.next()}`, production_plan_id: this.ids.planQ, routing_operation_id: this.ids.operationQ,
      item_id: this.ids.itemQ, order_qty: lotSize * lots, uom_id: this.uom, status_code: 'PLANNED', production_line_id: this.wip.ids.line,
      default_wip_location_id: this.wip.ids.location, default_fg_location_id: this.wip.ids.location, default_scrap_location_id: this.wip.ids.location,
    } });
    await this.wip.release(row.work_order_id, lotSize).expect(200);
    await preIssueLots(this.app, row.work_order_id);
    await this.wip.backdateRelease(row.work_order_id);
    await this.started(row.work_order_id);
    return { workOrderId: row.work_order_id, slots: await this.wip.slots(row.work_order_id) };
  }

  /** 작업 시작 효과(배포 → 진행) — 세션을 열고 닫는 길은 Q1 이 API 로 본다. 여기서는 상태만 옮긴다(마감은 진행·중단만 받는다). */
  private async started(workOrderId: bigint): Promise<void> {
    await this.prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'IN_PROGRESS' } });
  }

  /** 정상 자재 LOT(A 또는 B). */
  async materialLot(item: 'A' | 'B' = 'A', qty = 1000): Promise<{ lotId: bigint; itemId: bigint; lotNo: string }> {
    const itemId = item === 'A' ? this.itemA : this.ids.itemB;
    const lot = await this.prisma.lot.create({ data: {
      lot_no: `${this.prefix}-${this.run}-${item}${this.wip.next()}`, item_id: itemId, lot_type_code: 'MATERIAL', plant_id: this.wip.ids.plant,
      initial_qty: qty, uom_id: this.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    return { lotId: lot.lot_id, itemId, lotNo: lot.lot_no };
  }

  /** 그 W/O 로 출고된 자재 LOT — 투입 스캔은 W/O 로 출고된 자재 LOT 만 받는다(피처 020 FR-021). */
  async issuedLot(workOrderId: bigint, qty: number, at: string, item: 'A' | 'B' = 'A'): Promise<{ lotId: bigint; itemId: bigint; lotNo: string }> {
    const lot = await this.materialLot(item, Math.max(qty, 1000));
    await this.issue(lot.lotId, qty, workOrderId, at);
    return lot;
  }

  /** 생산창고 G 선반의 정상 재고 행(채움 재고 · 피처 020). */
  async stock(lotId: bigint, qty: number, locationId: bigint = this.ids.gLocation): Promise<bigint> {
    const lot = await this.prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
    const location = await this.prisma.location.findUniqueOrThrow({ where: { location_id: locationId } });
    const row = await this.prisma.inventory_balance.create({ data: {
      legal_entity_id: this.wip.ids.entity, business_unit_id: this.wip.ids.unit, plant_id: this.wip.ids.plant, warehouse_id: location.warehouse_id,
      location_id: locationId, item_id: lot.item_id, lot_id: lotId, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE',
      ownership_type_code: 'OWNED', on_hand_qty: qty, uom_id: lot.uom_id,
    } });
    return row.inventory_balance_id;
  }

  async onHand(lotId: bigint): Promise<number> {
    return Number((await this.prisma.inventory_balance.aggregate({ where: { lot_id: lotId }, _sum: { on_hand_qty: true } }))._sum.on_hand_qty ?? 0);
  }

  /** LOT 의 W/O 출고 한 줄 — 출고 요청(WORK_ORDER) → 피킹 → 출고(G) 경로를 심는다. `at` 은 출고 시각. */
  async issue(lotId: bigint, qty: number, workOrderId: bigint | null, at: string, requestType = 'WORK_ORDER'): Promise<bigint> {
    const p = this.prisma;
    const n = this.wip.next();
    const P = `${this.prefix}-${this.run}`;
    const itemId = (await p.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).item_id;
    const req = await p.material_issue_request.create({ data: {
      issue_request_no: `${P}-MIR-${n}`, work_order_id: workOrderId, status_code: 'RELEASED', request_type_code: requestType, source_warehouse_id: this.ids.g,
      material_issue_request_line: { create: [{ line_no: 1, item_id: itemId, requested_qty: qty, uom_id: this.uom }] },
    }, include: { material_issue_request_line: true } });
    const order = await p.picking_order.create({ data: {
      picking_order_no: `${P}-PK-${n}`, picking_type_code: 'MATERIAL', source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
      source_document_id: req.material_issue_request_id, warehouse_id: this.ids.g, status_code: 'COMPLETED',
      picking_line: { create: [{
        line_no: 1, item_id: itemId, lot_id: lotId, location_id: this.ids.gLocation, planned_qty: qty, picked_qty: qty, uom_id: this.uom,
        status_code: 'PICKED', material_issue_request_line_id: req.material_issue_request_line[0].material_issue_request_line_id,
      }] },
    }, include: { picking_line: true } });
    const issue = await p.goods_issue.create({ data: {
      goods_issue_no: `${P}-GI-${n}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER',
      source_document_id: order.picking_order_id, source_warehouse_id: this.ids.g, issued_at: new Date(at), status_code: 'POSTED',
      goods_issue_line: { create: [{
        line_no: 1, picking_line_id: order.picking_line[0].picking_line_id, item_id: itemId, lot_id: lotId, issue_qty: qty,
        uom_id: this.uom, source_location_id: this.ids.gLocation,
      }] },
    }, include: { goods_issue_line: true } });
    return issue.goods_issue_line[0].goods_issue_line_id;
  }

  /** 반납 입고(019 `POST /production/material-returns`) — 계정 세션, 적치 대기로 받는다. */
  returnLot(lotId: bigint, qty: number, occurredAt = '2026-11-28T05:00:00.000Z'): request.Test {
    return this.http().post('/api/production/material-returns').set('Cookie', this.cookie).set('Idempotency-Key', randomUUID())
      .send({ businessDate: occurredAt.slice(0, 10), occurredAt, lines: [{ lotId: Number(lotId), returnQty: qty }] });
  }

  /**
   * 2026-12-23 ~ 2027-01-01 에 투입 스캔이 만들던 자동 맞교환 기록 — `a` 가 `b` 의 봉지를 스캔해 두 봉지가 서로 바뀐 상태다.
   * 지금 서버는 만들지 않지만 이미 쌓인 기록은 읽는다.
   */
  async autoSwap(a: { workOrderId: bigint; lot: { lotId: bigint; itemId: bigint } }, b: { workOrderId: bigint; lot: { lotId: bigint; itemId: bigint } }, qty: number): Promise<void> {
    const worker = await this.prisma.worker.findUniqueOrThrow({ where: { worker_no: this.wip.workerNo } });
    const scan = await this.prisma.material_consumption.create({ data: {
      consumption_no: `${this.prefix}-${this.run}-SWAP-${this.wip.next()}`, work_order_id: a.workOrderId, item_id: b.lot.itemId, lot_id: b.lot.lotId, consumption_type_code: 'NORMAL',
      input_qty: qty, uom_id: this.uom, occurred_at: new Date(), status_code: 'RECORDED', idempotency_key: randomUUID(), worker_id: worker.worker_id,
    } });
    await this.prisma.work_order_close_adjustment.createMany({ data: ([[b, a], [a, b]] as const).map(([from, to]) => ({
      work_order_id: from.workOrderId, to_work_order_id: to.workOrderId, kind_code: 'TRANSFER', item_id: from.lot.itemId, lot_id: from.lot.lotId, qty, uom_id: this.uom,
      reason_text: '투입 스캔으로 자동 교환', auto_consumption_id: scan.material_consumption_id, worker_id: worker.worker_id, terminal_kind_code: 'POP',
    })) });
  }

  /** 자재 투입 — 그 W/O 로 출고되지 않은 자재 LOT 이면 투입량만큼 출고를 먼저 심는다(피처 020 FR-021). */
  consume(workOrderId: bigint, lot: { lotId: bigint; itemId: bigint }, qty: number, occurredAt: string): PreparedTest {
    return this.wip.consume(workOrderId, lot, qty, occurredAt);
  }

  /** 실적(양품 `good`, 불량 `defect`)을 생산 LOT 하나에 배분. */
  result(workOrderId: bigint, lotId: bigint, good: number, occurredAt: string, defect = 0): request.Test {
    return this.http().post('/api/production/production-results').set('Cookie', this.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', this.wip.workerNo)
      .send({
        workOrderId: Number(workOrderId), uomId: Number(this.uom), resultSourceCode: 'MANUAL', occurredAt, goodQty: good,
        ...(defect > 0 ? { defectQty: defect } : {}),
        lotAllocations: [{ lotId: Number(lotId), allocatedQty: good }],
      });
  }

  async version(workOrderId: bigint): Promise<number> {
    return (await this.prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).version_no;
  }

  /** POP 마감(관리웹 계정) — 정상 판정이 되게 지시 수량만큼 실적이 있어야 한다. 아니면 `body` 로 처분·사유를 준다. */
  async close(workOrderId: bigint, body: Record<string, unknown> = {}): Promise<request.Response> {
    return this.http().post(`/api/production/work-orders/${workOrderId}:close`).set('Cookie', this.cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', String(await this.version(workOrderId))).send(body);
  }

  /** 최종 마감 `:finalize`(관리웹 계정 · If-Match = 지금 버전). 미달이면 `body` 로 처분·사유를 준다. */
  async finalize(workOrderId: bigint, body: Record<string, unknown> = {}, cookie: string[] = this.cookie, language = 'ko'): Promise<request.Response> {
    return this.http().post(`/api/production/work-orders/${workOrderId}:finalize`).set('Cookie', cookie).set('Accept-Language', language)
      .set('Idempotency-Key', randomUUID()).set('If-Match', String(await this.version(workOrderId))).send(body);
  }

  preview(workOrderId: bigint): request.Test {
    return this.http().get(`/api/production/work-orders/${workOrderId}/final-close-preview`).set('Cookie', this.cookie);
  }

  /** 미달 마감 본문 — 처분 소멸·사유 자재 결품. */
  static readonly UNDER = { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'MATERIAL_SHORTAGE' };

  /** 매칭 줄 — [생산 LOT, 재료 LOT, 자재 양, 방식] (생산 LOT·재료 LOT 순). */
  async matches(workOrderId: bigint): Promise<[bigint, bigint, number, string][]> {
    return (await this.relationsOf(workOrderId)).map((row) => [row.target_lot_id, row.source_lot_id, Number(row.material_qty), row.allocation_method_code]);
  }

  /** 최종 마감 줄을 시험이 직접 넣는다 — S1 잠금 시험의 사전 조건(검증 대상은 잠금이다 · tasks T026). */
  async markFinalized(workOrderId: bigint, method = 'MANUAL'): Promise<void> {
    await this.prisma.work_order_final_close.create({ data: { work_order_id: workOrderId, finalized_at: new Date(), method_code: method } });
  }

  /** 그 W/O 생산 LOT 을 target 으로 하는 CONSUMED 줄. */
  relationsOf(workOrderId: bigint) {
    return this.prisma.lot_relation.findMany({
      where: { relation_type_code: 'CONSUMED', lot_lot_relation_target_lot_idTolot: { source_type_code: 'WORK_ORDER', source_id: workOrderId } },
      orderBy: [{ target_lot_id: 'asc' }, { source_lot_id: 'asc' }],
    });
  }

  qty(value: Prisma.Decimal | null): number | null {
    return value === null ? null : Number(value);
  }
}
