import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';

import { SESSION_COOKIE } from '../../src/auth/session-cookie';
import { TOKEN_TYPE } from '../../src/auth/session-resolver.service';
import { goodsReceiptBuilder } from '../../src/integration/erp/send/goods-receipt.send';
import { matMoveBuilder } from '../../src/integration/erp/send/mat-move.send';
import { otherIssueBuilder } from '../../src/integration/erp/send/other-issue.send';
import { PERMISSIONS } from '../../src/common/permissions/permissions';
import { localDate } from '../../src/planning/production-plan/plan-window';
import { PrismaService } from '../../src/prisma/prisma.service';
import {
  IssuedMaterialLot, InboundLotFixture, closeInboundLotFixture, idempotencyKey, issueAndReceive, terminalAuth, sessionAuth,
} from './inbound-lot-fixture';
import { createItemInspectionPlan } from './item-inspection-plan-fixture';
import { ensureSystemProcess } from './system-process';

const TZ = 'Asia/Ho_Chi_Minh';
type Body = Record<string, unknown>;

/** IQC 불합격으로 부적합이 선 입하 LOT 하나. */
export interface RejectedInbound {
  requestId: number;
  inboundLotId: number;
  lots: IssuedMaterialLot[];
  nonconformanceId: bigint;
  supplierId: bigint;
  orderLineId: bigint;
  /** 이 입하를 받으려고 만든 발주 줄(발주일 순). */
  orderLineIds: bigint[];
}

/**
 * 외부 공급사 입하의 IQC 불합격 뒤 처리(처분 · 불량창고 적치 · 반품 출고 · 재등록 · 최종 마감)를 실제 API 로 도는 준비물.
 * 일반 자재 창고 하나(`normal`)와 불량창고 하나(`defect`), 발주(P/O) 한 줄에 묶인 입하 LOT 을 만든다.
 */
export class IqcFailFixture {
  readonly ids: Record<string, bigint> = {};
  readonly day = localDate(new Date(), TZ);
  readonly at = new Date().toISOString();
  cookie = '';
  private readonly keys = new Set<string>();
  private readonly workerNo: string;
  private mobile = '';
  private inbound!: InboundLotFixture;
  private seq = 0;

  constructor(private readonly app: INestApplication, private readonly prisma: PrismaService, private readonly prefix: string) {
    this.workerNo = `${prefix}-W1`;
  }

  async setup(): Promise<void> {
    await this.cleanup();
    const { prisma, prefix, ids } = this;
    const entity = await prisma.legal_entity.create({ data: { legal_entity_code: `${prefix}-LE`, legal_entity_name: `${prefix} 법인`, country_code: 'VN', timezone_code: TZ } });
    ids.entity = entity.legal_entity_id;
    ids.unit = (await prisma.business_unit.create({ data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${prefix}-BU`, business_unit_name: `${prefix} 사업부` } })).business_unit_id;
    ids.plant = (await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_id: ids.unit, plant_code: `${prefix}-P`, plant_name: `${prefix} 공장`, timezone_code: TZ },
    })).plant_id;
    ids.ea = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    ids.item = (await prisma.item.create({
      data: { item_code: `${prefix}-X`, item_name: `${prefix} 자재`, item_type_code: 'RAW_MATERIAL', base_uom_id: ids.ea, lot_controlled: true, inspection_required: true },
    })).item_id;
    await createItemInspectionPlan(prisma, ids.item, `${prefix}-IQC-X`);
    ids.normal = await this.warehouse('A', false);
    ids.defect = await this.warehouse('D', true);
    ids.normalLocation = await this.location(ids.normal, 'R1');
    ids.defectLocation = await this.location(ids.defect, 'D1');

    const user = await prisma.app_user.create({ data: { login_id: `${prefix}-ALL`, user_name: `${prefix} ALL`, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${prefix}_ALL`, role_name: `${prefix} ALL` } });
    await prisma.role_permission.createMany({ data: PERMISSIONS.map((permission) => ({ role_id: role.role_id, permission_code: permission.code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    ids.user = user.app_user_id;
    await prisma.worker.create({
      data: { worker_no: this.workerNo, worker_name: `${prefix} 작업자`, business_unit_id: ids.unit, plant_id: ids.plant, app_user_id: user.app_user_id, status_code: 'EMPLOYED' },
    });
    const jwt = this.app.get(JwtService);
    this.cookie = `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
    const terminal = async (type: 'POP' | 'MOBILE'): Promise<string> => {
      const row = await prisma.terminal.create({ data: { terminal_code: `${prefix}-${type}`, plant_id: ids.plant, terminal_type_code: type, status_code: 'RUNNING' } });
      return jwt.sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(ids.plant) });
    };
    this.mobile = await terminal('MOBILE');
    this.inbound = {
      app: this.app, issuer: terminalAuth(await terminal('POP'), this.workerNo), receiver: terminalAuth(this.mobile, this.workerNo),
      businessDate: this.day, keys: this.keys, inspector: sessionAuth(this.cookie), prisma,
    };
  }

  private async warehouse(key: string, isDefect: boolean): Promise<bigint> {
    return (await this.prisma.warehouse.create({
      data: { plant_id: this.ids.plant, business_unit_id: this.ids.unit, warehouse_code: `${this.prefix}-WH${key}`, warehouse_name: `${this.prefix} 창고 ${key}`,
        warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION', is_defect: isDefect },
    })).warehouse_id;
  }

  private async location(warehouseId: bigint, key: string): Promise<bigint> {
    const row = await this.prisma.location.create({ data: { warehouse_id: warehouseId, location_code: `${this.prefix}-${key}`, location_name: key } });
    await this.prisma.location_item.create({ data: { location_id: row.location_id, item_id: this.ids.item } });
    return row.location_id;
  }

  /** 다른 공장의 자재 창고(`far`) — 공장간 이동 시험이 부른다. 한 번만 만든다. */
  async otherPlant(): Promise<{ plantId: bigint; warehouseId: bigint; locationId: bigint }> {
    const { prisma, prefix, ids } = this;
    if (ids.plant2 === undefined) {
      ids.plant2 = (await prisma.plant.create({
        data: { legal_entity_id: ids.entity, business_unit_id: ids.unit, plant_code: `${prefix}-P2`, plant_name: `${prefix} 받는 공장`, timezone_code: TZ },
      })).plant_id;
      ids.far = (await prisma.warehouse.create({
        data: { plant_id: ids.plant2, business_unit_id: ids.unit, warehouse_code: `${prefix}-WHF`, warehouse_name: `${prefix} 받는 창고`,
          warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION', is_defect: false },
      })).warehouse_id;
      ids.farLocation = await this.location(ids.far, 'F1');
    }
    return { plantId: ids.plant2, warehouseId: ids.far, locationId: ids.farLocation };
  }

  /** 일반 창고의 LOT 을 같은 공장의 다른 창고(`near`)로 보낸다. */
  async sendWithinPlant(lots: readonly IssuedMaterialLot[]): Promise<request.Response> {
    if (this.ids.near === undefined) {
      this.ids.near = await this.warehouse('N', false);
      this.ids.nearLocation = await this.location(this.ids.near, 'N1');
    }
    return this.sendTo({ warehouseId: this.ids.near, locationId: this.ids.nearLocation }, lots, 201);
  }

  /** 일반 창고의 LOT 을 통째로(10) 다른 공장 창고로 보낸다. */
  async sendToOtherPlant(lots: readonly IssuedMaterialLot[], status = 201, qty: number | readonly number[] = 10): Promise<request.Response> {
    return this.sendTo(await this.otherPlant(), lots, status, qty);
  }

  private sendTo(to: { warehouseId: bigint; locationId: bigint }, lots: readonly IssuedMaterialLot[], status: number, qty: number | readonly number[] = 10): request.Test {
    return this.session(this.http.post('/api/logistics/stock-transfers')).set('X-Worker-No', this.workerNo).send({
      transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(this.ids.unit), toBusinessUnitId: Number(this.ids.unit),
      fromWarehouseId: Number(this.ids.normal), toWarehouseId: Number(to.warehouseId), businessDate: this.day, occurredAt: new Date().toISOString(),
      lines: lots.map((lot, index) => ({
        itemId: Number(this.ids.item), lotId: lot.lotId, requestedQty: typeof qty === 'number' ? qty : qty[index], uomId: Number(this.ids.ea),
        fromLocationId: Number(this.ids.normalLocation), toLocationId: Number(to.locationId),
      })),
    }).expect(status);
  }

  /** 입하 → IQC 합격 → 적치 → 입고 마감까지 끝낸 LOT 들을 다른 공장으로 반출한 상태. */
  async sentToOtherPlant(lotCount: number): Promise<{ inbound: Omit<RejectedInbound, 'nonconformanceId'>; stockTransferId: number }> {
    const inbound = await this.closedInbound(lotCount);
    await this.judge(inbound, 'ACCEPTED');
    for (const lot of inbound.lots) await this.putaway(lot.lotId, this.ids.normalLocation);
    await this.finalize(inbound.inboundLotId);
    const sent = await this.sendToOtherPlant(inbound.lots);
    return { inbound, stockTransferId: (sent.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId };
  }

  /** 다른 공장에 도착해 도착 검사 의뢰가 선 상태 — `send` 를 주면 입하 LOT 의 LOT 가운데 앞에서 그만큼만 보낸다. */
  async arrivedAtOtherPlant(lotCount: number, send = lotCount): Promise<{ inbound: Omit<RejectedInbound, 'nonconformanceId'>; arrival: { requestId: number; lots: IssuedMaterialLot[] } }> {
    const inbound = await this.closedInbound(lotCount);
    await this.judge(inbound, 'ACCEPTED');
    for (const lot of inbound.lots) await this.putaway(lot.lotId, this.ids.normalLocation);
    await this.finalize(inbound.inboundLotId);
    const lots = inbound.lots.slice(0, send);
    const sent = await this.sendToOtherPlant(lots);
    const arrived = await this.arrive((sent.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId);
    const [request] = (arrived.body as { inspectionRequests: { inspectionRequestId: number }[] }).inspectionRequests;
    return { inbound, arrival: { requestId: request.inspectionRequestId, lots } };
  }

  /** IQC 불량 기록의 준비물 — 상세 불량 코드 하나와 두 공장의 IQC 공정(불량 기록의 발생 · 검출 공정이 검사 의뢰 공장의 IQC 공정이다). */
  async defectCode(): Promise<bigint> {
    if (this.ids.defectCode === undefined) {
      const { prisma, prefix } = this;
      const group = await prisma.defect_code.create({ data: { defect_code: `${prefix}-DEFG`, defect_name: `${prefix} 불량 대분류` } });
      this.ids.defectCode = (await prisma.defect_code.create({
        data: { defect_code: `${prefix}-DEF`, defect_name: `${prefix} 불량`, parent_defect_code_id: group.defect_code_id },
      })).defect_code_id;
      await ensureSystemProcess(prisma, this.ids.plant, 'IQC');
      await ensureSystemProcess(prisma, (await this.otherPlant()).plantId, 'IQC');
    }
    return this.ids.defectCode;
  }

  /** 다른 공장에 도착한 LOT 이 도착 검사에서 불합격하고 「반품」 처분까지 받은 상태 — `plan` 은 반품 구분이다. */
  async returnDecided(lotCount: number, plan?: string): Promise<{ inbound: Omit<RejectedInbound, 'nonconformanceId'>; arrival: { requestId: number; lots: IssuedMaterialLot[] }; nonconformanceId: bigint; decisionId: number }> {
    const { inbound, arrival } = await this.arrivedAtOtherPlant(lotCount);
    await this.judge(arrival, 'REJECTED');
    const nc = await this.prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
    const decided = await this.decide(nc.nonconformance_id, 'RETURN', lotCount * 10, 201, plan === undefined ? {} : { returnPlanCode: plan });
    return { inbound, arrival, nonconformanceId: nc.nonconformance_id, decisionId: (decided.body as { dispositionDecisionId: number }).dispositionDecisionId };
  }

  /** 공장간 반송 — 받는 공장 창고(`far`)의 LOT 을 보낸 공장의 불량창고로 통째로(10) 돌려보낸다. `over` 로 본문을 바꾼다. */
  async returnToSender(decisionId: number | null, lots: readonly IssuedMaterialLot[], status = 201, over: Body = {}, qty = 10): Promise<request.Response> {
    const far = await this.otherPlant();
    return this.session(this.http.post('/api/logistics/stock-transfers')).set('X-Worker-No', this.workerNo).send({
      transferTypeCode: 'INTERPLANT_RETURN', fromBusinessUnitId: Number(this.ids.unit), toBusinessUnitId: Number(this.ids.unit),
      fromWarehouseId: Number(far.warehouseId), toWarehouseId: Number(this.ids.defect), businessDate: this.day, occurredAt: new Date().toISOString(),
      ...(decisionId === null ? {} : { returnDecisionId: decisionId }),
      lines: lots.map((lot) => ({
        itemId: Number(this.ids.item), lotId: lot.lotId, requestedQty: qty, uomId: Number(this.ids.ea),
        fromLocationId: Number(far.locationId), toLocationId: Number(over.toLocationId ?? this.ids.defectLocation),
      })),
      ...Object.fromEntries(Object.entries(over).filter(([key]) => key !== 'toLocationId')),
    }).expect(status);
  }

  /** 공장간 이동의 교환품 후보(지난번 반송). */
  async transferReplacementCandidates(stockTransferId: number): Promise<Body[]> {
    return (await this.session(this.http.get(`/api/logistics/stock-transfers/${String(stockTransferId)}/replacement-candidates`)).expect(200)).body.items as Body[];
  }

  /** 공장간 이동의 교환품 표시를 통째로 바꾼다 — `[반송 전표, 수량]`. */
  async setTransferReplacements(stockTransferId: number, replacements: readonly (readonly [number, number])[], status = 200): Promise<request.Response> {
    return this.session(this.http.put(`/api/logistics/stock-transfers/${String(stockTransferId)}/replacements`))
      .send({ replacements: replacements.map(([returnStockTransferId, qty]) => ({ returnStockTransferId, qty })) }).expect(status);
  }

  /** 공장간 이동을 받는 공장에서 도착 확정한다 — `received` 를 비우면 줄 전부를 통째로 받는다. */
  async arrive(stockTransferId: number, received?: readonly number[], status = 200): Promise<request.Response> {
    const lines = await this.prisma.stock_transfer_line.findMany({ where: { stock_transfer_id: BigInt(stockTransferId) }, orderBy: { line_no: 'asc' } });
    return this.session(this.http.post(`/api/logistics/stock-transfers/${String(stockTransferId)}:arrive`)).set('X-Worker-No', this.workerNo).send({
      businessDate: this.day, occurredAt: new Date().toISOString(),
      lines: lines.map((line, index) => ({ stockTransferLineId: Number(line.stock_transfer_line_id), receivedQty: received?.[index] ?? Number(line.shipped_qty) })),
    }).expect(status);
  }

  /** 세션 쿠키와 멱등 키를 단다. */
  session(test: request.Test): request.Test {
    return test.set('Cookie', this.cookie).set('Idempotency-Key', idempotencyKey(this.inbound));
  }

  get http(): ReturnType<typeof request> {
    return request(this.app.getHttpServer());
  }

  /** 입하 마감까지 — 발주 한 줄(수량 = LOT 수 × 10)에 묶인 입하 LOT 과 그 IQC 요청. */
  /**
   * 입하 마감까지 한 입하 LOT. `from.supplierId` 를 주면 그 공급사로 다시 받는다(교환품) — 발주는 새로 만들지 않는다.
   * `from.orders` 는 발주마다 수량이고(발주일 순) 비우면 받은 만큼 한 건이다.
   */
  async closedInbound(lotCount: number, from: { supplierId?: bigint; orders?: readonly number[]; lotQty?: number } = {}): Promise<Omit<RejectedInbound, 'nonconformanceId'>> {
    const { prisma, prefix, ids } = this;
    this.seq += 1;
    const supplierId = from.supplierId
      ?? (await prisma.partner.create({ data: { partner_code: `${prefix}-S${String(this.seq)}`, partner_name: `${prefix} 공급사 ${String(this.seq)}`, erp_partner_code: `E${String(this.seq)}` } })).partner_id;
    const orderLineIds: bigint[] = [];
    for (const [index, orderedQty] of (from.orders ?? (from.supplierId === undefined ? [lotCount * 10] : [])).entries()) {
      const tail = index === 0 ? '' : `-${String(index + 1)}`;
      const order = await prisma.purchase_order.create({
        data: { purchase_order_no: `${prefix}-PO-${String(this.seq)}${tail}`, erp_purchase_order_no: `${prefix}-ERP-${String(this.seq)}${tail}`, supplier_id: supplierId,
          business_unit_id: ids.unit, plant_id: ids.plant, order_date: new Date(Date.UTC(2026, 10, 1 + index)), status_code: 'CONFIRMED',
          erp_purchase_group_code: 'P01', erp_io_type_code: 'DGR' },
      });
      const line = await prisma.purchase_order_line.create({
        data: { purchase_order_id: order.purchase_order_id, line_no: 1, item_id: ids.item, uom_id: ids.ea, ordered_qty: orderedQty, tolerance_over_qty: 0, erp_storage_location_code: 'S240' },
      });
      orderLineIds.push(line.purchase_order_line_id);
    }
    const { inboundLot, lots } = await issueAndReceive(this.inbound, { plantId: Number(ids.plant), supplierId: Number(supplierId), itemId: Number(ids.item), lotQty: from.lotQty ?? 10, lotCount });
    const closed = await closeInboundLotFixture(this.inbound, inboundLot.inboundLotId);
    if (closed.iqcRequestId === null) throw new Error('입하 마감이 IQC 요청을 세우지 않았다');
    return { requestId: closed.iqcRequestId, inboundLotId: inboundLot.inboundLotId, lots, supplierId, orderLineId: orderLineIds[0] ?? 0n, orderLineIds };
  }

  /** 불합격한 입하 LOT 의 LOT 을 모두 불량창고에 넣는다 — 반품 출고는 불량창고에서 낸다. */
  async rejectedInDefectWarehouse(lotCount: number, from: { supplierId?: bigint; orders?: readonly number[] } = {}): Promise<RejectedInbound> {
    const inbound = await this.closedInbound(lotCount, from);
    await this.judge(inbound, 'REJECTED');
    const nc = await this.prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(inbound.requestId), status_code: 'PENDING_DECISION' } });
    for (const lot of inbound.lots) await this.putaway(lot.lotId, this.ids.defectLocation);
    return { ...inbound, nonconformanceId: nc.nonconformance_id };
  }

  /** 문서 취소 — 취소 요청 → 결재 승인(자기 결재) → 취소 실행. `until` 로 요청까지만 갈 수 있다. 결재선은 시험이 심는다. */
  async cancelIssue(goodsIssueId: number, until: 'request' | 'cancel' = 'cancel', status = 200): Promise<request.Response> {
    const path = `/api/logistics/document-progress/GOODS_ISSUE/${String(goodsIssueId)}`;
    const version = async () => String((await this.prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(goodsIssueId) } })).version_no);
    const requested = await this.session(this.http.post(`${path}:request-cancel`)).set('If-Match', await version()).send({ reason: '잘못 냄' })
      .expect(until === 'request' ? status : 202);
    if (until === 'request') return requested;
    const approval = `/api/app/approval-requests/${String((requested.body as { approvalRequestId: number }).approvalRequestId)}`;
    const detail = await this.http.get(approval).set('Cookie', this.cookie).expect(200);
    await this.session(this.http.post(`${approval}:approve`)).set('If-Match', detail.headers.etag as string).send({}).expect(200);
    return this.session(this.http.post(`${path}:cancel`)).set('If-Match', await version()).expect(status);
  }

  /** 입고 마감 화면의 교환품 후보 — 이 입하 LOT 을 이을 수 있는 지난번 반품. */
  async replacementCandidates(inboundLotId: number): Promise<Body[]> {
    return (await this.http.get(`/api/logistics/inbound-lots/${String(inboundLotId)}/replacement-candidates`).set('Cookie', this.cookie).expect(200)).body.items as Body[];
  }

  /** 교환품 표시 수정 — 표시 전체를 갈아 끼운다. */
  async setReplacements(inboundLotId: number, replacements: readonly (readonly [number, number])[], status = 200): Promise<request.Response> {
    const row = await this.prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inboundLotId) } });
    return this.session(this.http.put(`/api/logistics/inbound-lots/${String(inboundLotId)}/replacements`))
      .send({ versionNo: row.version_no, replacements: replacements.map(([goodsIssueId, qty]) => ({ goodsIssueId, qty })) }).expect(status);
  }

  /** 입하 마감 취소 — 입하 LOT 을 다시 「입하 중」으로. */
  async reopen(inboundLotId: number, status = 200): Promise<request.Response> {
    const row = await this.prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inboundLotId) } });
    return this.session(this.http.post(`/api/logistics/inbound-lots/${String(inboundLotId)}:reopen-receipt`)).send({ versionNo: row.version_no }).expect(status);
  }

  /** 발주 줄의 받은 수량. */
  async poReceived(orderLineIds: readonly bigint[]): Promise<number[]> {
    const rows = await this.prisma.purchase_order_line.findMany({ where: { purchase_order_line_id: { in: [...orderLineIds] } } });
    return orderLineIds.map((id) => rows.find((row) => row.purchase_order_line_id === id)?.received_qty.toNumber() ?? NaN);
  }

  /** 입고 마감 화면(W-01-16)의 P/O 배정 수정 — 배정 전체를 갈아 끼운다. */
  async allocate(inboundLotId: number, allocations: readonly (readonly [bigint, number])[], status = 200): Promise<request.Response> {
    const row = await this.prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inboundLotId) } });
    return this.session(this.http.put(`/api/logistics/inbound-lots/${String(inboundLotId)}/po-allocations`))
      .send({ versionNo: row.version_no, allocations: allocations.map(([purchaseOrderLineId, qty]) => ({ purchaseOrderLineId: Number(purchaseOrderLineId), qty })) }).expect(status);
  }

  /** IQC 결과 하나를 넣고 확정한다 — LOT 전부에 매칭한다. `again` 이면 앞 결과를 덮는 재검사다(재작업 뒤). */
  async judge(inbound: { requestId: number; lots: IssuedMaterialLot[] }, verdict: 'ACCEPTED' | 'REJECTED' | 'HELD', again = false, qty = inbound.lots.length * 10): Promise<void> {
    const of = (code: string) => (verdict === code ? qty : 0);
    await this.session(this.http.post('/api/quality/inspection-results')).send({
      inspectionRequestId: inbound.requestId, heldQty: of('HELD'), uomId: Number(this.ids.ea), inspectedAt: new Date().toISOString(), statusCode: 'DRAFT',
      inspectedQty: qty, acceptedQty: of('ACCEPTED'), rejectedQty: of('REJECTED'), overallJudgmentCode: verdict, matchedLotIds: inbound.lots.map((lot) => lot.lotId),
      ...(again ? { reinspectionReasonCode: 'REWORKED' } : {}),
    }).expect(201);
    const { version_no: versionNo } = await this.prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(inbound.requestId) } });
    await this.session(this.http.post(`/api/quality/inspection-requests/${String(inbound.requestId)}:confirm`)).send({ versionNo }).expect(200);
  }

  /** 검사 단위 판정 확정을 취소한다. */
  async cancelConfirm(requestId: number, status = 200): Promise<request.Response> {
    const { version_no: versionNo } = await this.prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(requestId) } });
    return this.session(this.http.post(`/api/quality/inspection-requests/${String(requestId)}:cancel-confirm`)).send({ versionNo, reason: '다시 검사' }).expect(status);
  }

  /** IQC 불합격 확정까지 — 부적합(판정 대기)이 LOT 전부로 선다. */
  async rejected(lotCount: number): Promise<RejectedInbound> {
    const inbound = await this.closedInbound(lotCount);
    await this.judge(inbound, 'REJECTED');
    const nc = await this.prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(inbound.requestId), status_code: 'PENDING_DECISION' } });
    return { ...inbound, nonconformanceId: nc.nonconformance_id };
  }

  /** 처분 저장. 아래 도우미는 모두 기대한 상태 코드가 아니면 던진다. */
  async decide(nonconformanceId: bigint, dispositionTypeCode: string, decisionQty: number, status = 201, over: Body = {}): Promise<request.Response> {
    const { version_no: version } = await this.prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: nonconformanceId } });
    return this.session(this.http.post(`/api/quality/nonconformances/${String(nonconformanceId)}/disposition-decisions`)).set('If-Match', `W/"${String(version)}"`)
      .send({ uomId: Number(this.ids.ea), reason: '처분', dispositionTypeCode, decisionQty, ...over }).expect(status);
  }

  /** PDA 적치(= 입고). 불량 LOT 은 불량창고 위치로만 들어간다. */
  async putaway(lotId: number, locationId: bigint, status = 201): Promise<request.Response> {
    return this.http.post(`/api/logistics/putaway-pending-lots/${String(lotId)}:putaway`)
      .set('Authorization', `Bearer ${this.mobile}`).set('X-Worker-No', this.workerNo).set('Idempotency-Key', idempotencyKey(this.inbound))
      .send({ businessDate: this.day, occurredAt: this.at, locationId: Number(locationId) }).expect(status);
  }

  async goodsReceiptIdOf(lotId: number): Promise<number> {
    const line = await this.prisma.goods_receipt_line.findFirstOrThrow({ where: { lot_id: BigInt(lotId) }, orderBy: { goods_receipt_line_id: 'desc' } });
    return Number(line.goods_receipt_id);
  }

  /** 출고 등록 — 바로 전기한다. `lines` 는 [LOT, 수량] 이고 `from` 을 비우면 불량창고에서 낸다. */
  async issue(body: Body, lines: readonly (readonly [IssuedMaterialLot, number])[], status = 201, from?: { warehouseId: bigint; locationId: bigint }): Promise<request.Response> {
    const { warehouseId, locationId } = from ?? { warehouseId: this.ids.defect, locationId: this.ids.defectLocation };
    return this.session(this.http.post('/api/logistics/goods-issues')).send({
      issuedAt: this.at, businessDate: this.day, occurredAt: this.at, sourceWarehouseId: Number(warehouseId), postImmediately: true, ...body,
      lines: lines.map(([lot, qty]) => ({ itemId: Number(this.ids.item), lotId: lot.lotId, issueQty: qty, uomId: Number(this.ids.ea), sourceLocationId: Number(locationId) })),
    }).expect(status);
  }

  /** 공급사 반품 출고 — 원천은 반품 처분(`decisionId`)이거나 입고 전표다. */
  async supplierReturn(
    inbound: { supplierId: bigint }, lines: readonly (readonly [IssuedMaterialLot, number])[], source: { decisionId: number } | { goodsReceiptId: number }, status = 201,
    over: Body = {},
  ): Promise<request.Response> {
    return this.issue({
      ...over,
      issueTypeCode: 'SUPPLIER_RETURN', destinationTypeCode: 'PARTNER', destinationId: Number(inbound.supplierId), reasonCode: 'IQC_FAIL',
      ...('decisionId' in source
        ? { sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: source.decisionId }
        : { sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: source.goodsReceiptId }),
    }, lines, status);
  }

  /** 재고 재등록 — 불량창고 재고를 일반 창고로. 정상 처분이면 `releaseReasonCode` 를 줘 열린 보류를 닫는다(특채·재작업은 고르지 않는다). */
  async reinstate(lotId: number, dispositionDecisionId: number, qty: number, status = 201, releaseReasonCode?: string): Promise<request.Response> {
    const lot = await this.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) } });
    const hold = releaseReasonCode === undefined ? null : await this.prisma.lot_hold.findFirstOrThrow({ where: { lot_id: BigInt(lotId), released_at: null } });
    return this.session(this.http.post('/api/logistics/stock-reinstatements')).send({
      dispositionDecisionId, lot: { lotId, versionNo: lot.version_no }, toWarehouseId: Number(this.ids.normal), toLocationId: Number(this.ids.normalLocation),
      // 보류를 닫는 시각이 보류를 건 시각보다 앞서면 안 된다(`ck_lot_hold_release`) — 지금 시각을 쓴다.
      qty, uomId: Number(this.ids.ea), businessDate: this.day, occurredAt: new Date().toISOString(),
      ...(hold === null ? {} : { lotHoldId: Number(hold.lot_hold_id), releaseReasonCode }),
    }).expect(status);
  }

  /** 지금까지 쌓인 ERP 송신 묶음의 끝 — `erpRowsSince` 의 기준이다. */
  async erpMark(): Promise<bigint> {
    return (await this.prisma.integration_message.aggregate({ _max: { integration_message_id: true } }))._max.integration_message_id ?? 0n;
  }

  /** 기준 뒤에 쌓인 송신 묶음을 실제 바꾸개로 행으로 만든다 — [수불유형(구매입고는 'GR'), 수량]. 보낼 행이 없는 묶음은 안 나온다. */
  async erpRowsSince(mark: bigint): Promise<[string, number][]> {
    const builders = [goodsReceiptBuilder(this.prisma), otherIssueBuilder(this.prisma), matMoveBuilder(this.prisma)];
    const messages = await this.prisma.integration_message.findMany({ where: { integration_message_id: { gt: mark } }, orderBy: { integration_message_id: 'asc' } });
    const rows: [string, number][] = [];
    for (const message of messages) {
      const builder = builders.find((candidate) => candidate.interfaceCode === message.interface_code);
      if (builder === undefined) continue;
      const drafts = await builder.build({
        id: message.integration_message_id, interfaceCode: message.interface_code, targetTypeCode: message.target_type_code ?? '',
        targetId: message.target_id ?? 0n, payload: message.payload as never,
      });
      for (const { values } of drafts) rows.push([String(values.ERP_MOV_TYPE ?? 'GR'), Number(values.GR_QTY ?? values.ISSUE_QTY ?? values.MOVE_QTY)]);
    }
    return rows;
  }

  async inboundLotDetail(inboundLotId: number): Promise<Body> {
    return (await this.http.get(`/api/logistics/inbound-lots/${String(inboundLotId)}`).set('Cookie', this.cookie).expect(200)).body as Body;
  }

  async finalize(inboundLotId: number, status = 200, acknowledgeUnallocated = true): Promise<request.Response> {
    const row = await this.prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inboundLotId) } });
    return this.session(this.http.post(`/api/logistics/inbound-lots/${String(inboundLotId)}:finalize`))
      .send({ versionNo: row.version_no, acknowledgeUnallocated }).expect(status);
  }

  /** LOT 재고 — [창고, 품질 상태, 수량] (0 은 뺀다). */
  async stockOf(lotId: number): Promise<[string, string, number][]> {
    const rows = await this.prisma.inventory_balance.findMany({ where: { lot_id: BigInt(lotId), on_hand_qty: { not: 0 } }, orderBy: { warehouse_id: 'asc' } });
    return rows.map((row) => [row.warehouse_id === this.ids.defect ? 'defect' : row.warehouse_id === this.ids.far ? 'far' : 'normal', row.quality_status_code, row.on_hand_qty.toNumber()]);
  }

  async cleanup(): Promise<void> {
    const { prefix } = this;
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${prefix}%'`;
    const items = `SELECT item_id FROM mdm.item WHERE item_code LIKE '${prefix}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    const inboundLots = `SELECT inbound_lot_id FROM trace.inbound_lot WHERE plant_id IN (${plants})`;
    const receipts = `SELECT inbound_receipt_id FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`;
    const requests = `SELECT inspection_request_id FROM quality.inspection_request WHERE item_id IN (${items})`;
    const results = `SELECT inspection_result_id FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`;
    const ncs = `SELECT nonconformance_id FROM quality.nonconformance WHERE item_id IN (${items})`;
    const goodsReceipts = `SELECT goods_receipt_id FROM logistics.goods_receipt WHERE plant_id IN (${plants})`;
    const warehouses = `SELECT warehouse_id FROM mdm.warehouse WHERE warehouse_code LIKE '${prefix}%'`;
    const issues = `SELECT goods_issue_id FROM logistics.goods_issue WHERE source_warehouse_id IN (${warehouses})`;
    const transfers = `SELECT stock_transfer_id FROM logistics.stock_transfer WHERE from_warehouse_id IN (${warehouses})`;
    const ledgers = `SELECT inventory_transaction_id FROM inventory.inventory_transaction WHERE plant_id IN (${plants})`;
    const users = `SELECT app_user_id FROM app.app_user WHERE login_id LIKE '${prefix}%'`;
    const roles = `SELECT role_id FROM app.role WHERE role_code LIKE '${prefix}%'`;
    const approvals = `SELECT approval_request_id FROM app.approval_request WHERE requested_by IN (${users})`;
    const events = `SELECT notification_event_id FROM app.notification_event
      WHERE (aggregate_type_code = 'INBOUND_RECEIPT' AND aggregate_id IN (${receipts}))
         OR (aggregate_type_code = 'INSPECTION_REQUEST' AND aggregate_id IN (${requests}))
         OR (aggregate_type_code = 'GOODS_RECEIPT' AND aggregate_id IN (${goodsReceipts}))
         OR (aggregate_type_code = 'LOT' AND aggregate_id IN (${lots}))
         OR (aggregate_type_code = 'STOCK_TRANSFER' AND aggregate_id IN (${transfers}))
         OR (aggregate_type_code = 'APPROVAL_REQUEST' AND aggregate_id IN (${approvals}))`;
    const keyList = [...this.keys].map((key) => `'${key}'`).join(',');
    // 원장은 줄 삭제를 트리거가 막는다 — 이 일꾼 DB 의 원장을 통째로 비운다(`inbound-lot-finalize` e2e 와 같다).
    await this.prisma.$executeRawUnsafe(`DELETE FROM integration.integration_message WHERE target_type_code = 'INVENTORY_TRANSACTION' AND target_id IN (${ledgers})`);
    await this.prisma.$executeRawUnsafe('TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE');
    for (const sql of [
      // ERP 로 갈 묶음은 지운다 — 남기면 이 DB 에서 보내기를 켤 때 실제로 나간다.
      `DELETE FROM integration.integration_message WHERE target_type_code = 'INBOUND_LOT' AND target_id IN (${inboundLots})`,
      `DELETE FROM app.zalo_delivery WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification_event WHERE notification_event_id IN (${events})`,
      // 도착 검사 의뢰가 이동 전표를 가리킨다 — 전표를 지우기 전에 연결을 끊는다.
      `DELETE FROM quality.inspection_request_lot WHERE inspection_request_id IN (${requests})`,
      `UPDATE quality.inspection_request SET stock_transfer_id = NULL WHERE item_id IN (${items})`,
      `UPDATE quality.nonconformance SET return_stock_transfer_id = NULL WHERE item_id IN (${items})`,
      `DELETE FROM logistics.stock_transfer_replacement WHERE stock_transfer_id IN (${transfers})`,
      `DELETE FROM logistics.stock_transfer_line WHERE stock_transfer_id IN (${transfers})`,
      `DELETE FROM logistics.stock_transfer WHERE stock_transfer_id IN (${transfers})`,
      `DELETE FROM logistics.supplier_return_po_release WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM logistics.inbound_lot_replacement WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM logistics.goods_issue_line WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM logistics.goods_issue WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM inventory.inventory_balance WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.putaway_task WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt_line WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM quality.defect_record WHERE inspection_result_id IN (${results})`,
      `DELETE FROM app.attachment WHERE storage_key LIKE '${prefix}/%'`,
      `DELETE FROM quality.defect_code WHERE defect_code LIKE '${prefix}-DEF'`,
      `DELETE FROM quality.defect_code WHERE defect_code LIKE '${prefix}-DEFG'`,
      `DELETE FROM quality.concession WHERE nonconformance_id IN (${ncs})`,
      `DELETE FROM quality.disposition_decision WHERE nonconformance_id IN (${ncs})`,
      `DELETE FROM quality.nonconformance_lot WHERE nonconformance_id IN (${ncs})`,
      `DELETE FROM quality.nonconformance WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_measurement WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.inspection_result_lot WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.lot_four_m_change WHERE lot_id IN (${lots})`,
      `DELETE FROM quality.item_inspection_level_history WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_request_event WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_request WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (SELECT inspection_plan_id FROM quality.inspection_plan WHERE item_id IN (${items}))`,
      `DELETE FROM quality.inspection_plan WHERE item_id IN (${items})`,
      `DELETE FROM trace.inbound_lot_event WHERE inbound_lot_id IN (${inboundLots})`,
      `DELETE FROM trace.lot_lifecycle_history WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_status_event WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_hold WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_external_identifier WHERE lot_id IN (${lots})`,
      `UPDATE logistics.inbound_receipt_line SET lot_id = NULL WHERE inbound_receipt_id IN (${receipts})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.inbound_lot WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.inbound_receipt_po_allocation WHERE inbound_receipt_line_id IN (SELECT inbound_receipt_line_id FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts}))`,
      `DELETE FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts})`,
      `DELETE FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.purchase_order_line WHERE purchase_order_id IN (SELECT purchase_order_id FROM logistics.purchase_order WHERE plant_id IN (${plants}))`,
      `DELETE FROM logistics.purchase_order WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.material_lot_batch WHERE plant_id IN (${plants})`,
      `DELETE FROM mdm.location_item WHERE location_id IN (SELECT location_id FROM mdm.location WHERE location_code LIKE '${prefix}%')`,
      `DELETE FROM mdm.location WHERE location_code LIKE '${prefix}%'`,
      `DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${prefix}%'`,
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${prefix}%')`,
      `DELETE FROM mdm.terminal WHERE terminal_code LIKE '${prefix}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${prefix}%'`,
      ...(keyList === '' ? [] : [`DELETE FROM app.idempotency_record WHERE idempotency_key IN (${keyList})`]),
      `DELETE FROM app.document_cancellation WHERE cancelled_by IN (${users})`,
      `DELETE FROM app.approval_step WHERE approval_request_id IN (${approvals})`,
      `DELETE FROM app.approval_request WHERE requested_by IN (${users})`,
      `DELETE FROM app.idempotency_record WHERE app_user_id IN (${users})`,
      `DELETE FROM app.user_role WHERE app_user_id IN (${users})`,
      `DELETE FROM app.role_permission WHERE role_id IN (${roles})`,
      `DELETE FROM app.role WHERE role_code LIKE '${prefix}%'`,
      `DELETE FROM app.app_user WHERE login_id LIKE '${prefix}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${prefix}%'`,
      `DELETE FROM mdm.process WHERE plant_id IN (${plants})`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${prefix}%'`,
      `DELETE FROM mdm.plant WHERE plant_code LIKE '${prefix}%'`,
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${prefix}%'`,
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${prefix}%'`,
    ]) {
      await this.prisma.$executeRawUnsafe(sql);
    }
  }
}
