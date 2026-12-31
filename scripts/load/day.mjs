// 하루치 생산을 부하 서버 API 로 실제로 돌린다(성능 계획 #1395 0-3a-2). ⛔ 부하 DB(load-db.sh) 전용 · 공장 PL11.
// 업무일을 옮기면 서버가 실적 시각을 거절한다 — 반복 점검은 LOAD_PLAN_OFFSET_DAYS 를 쓴다
//
//   node scripts/load/day.mjs     ERP W/O(사출기 × 2교대) → 계획·확정·배포 → 생산창고 LOT 통째 피킹·출고
//                                 → POP 작업·투입·실적·LOT 완료 → 작업 끝 → W/O 마감
//   LOAD_WO=1 LOAD_LOTS_PER_WO=3 node scripts/load/day.mjs     한 건만 시험
//
// ERP W/O 는 수신을 흉내 내 SQL 로 넣는다(서버에 만드는 길이 없다 — 시나리오 시드와 같다). 나머지는 전부 API.
// 「한 라인·한 날·한 교대에 계획 하나」라서 W/O 수 = 사출기 라인 × 교대 2.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { recordFailure } from './day-errors.mjs';
import { pathTemplate, shiftDate, shiftInstant } from './day-dates.mjs';

const DAY_OFFSET = Number(process.env.LOAD_DAY_OFFSET ?? 0);
const API = process.env.LOAD_API ?? 'http://localhost:3196/api';
const CONTAINER = process.env.LOAD_DB_CONTAINER ?? 'omf-mes-load-postgres-1';
const ADMIN = { loginId: 'admin', password: process.env.LOAD_ADMIN_PASSWORD ?? 'load-admin-1234' };
const LOT_SIZE = 20;
const LOTS_PER_WO = Number(process.env.LOAD_LOTS_PER_WO ?? 34);
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 8);
const VERBOSE = process.env.LOAD_VERBOSE === '1';
// 부하 실행기(run.mjs)가 쓰기 몫으로 돌릴 때 — 계획일을 오늘 뒤로 미뤄(오늘 라인·교대는 견본이 이미 찼다) 천천히 쓴다.
const PLAN_OFFSET_DAYS = Number(process.env.LOAD_PLAN_OFFSET_DAYS ?? 0);
const PACE_MS = Number(process.env.LOAD_PACE_MS ?? 0);

function sql(query) {
  return execFileSync('docker', ['exec', CONTAINER, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'omf', '-d', 'omf_mes', '-At', '-F', '\t', '-c', query], {
    encoding: 'utf8',
  }).trim();
}

const rows = (text) => (text === '' ? [] : text.split('\n').map((line) => line.split('\t')));
const nowIso = () => shiftInstant(new Date().toISOString(), DAY_OFFSET);

let cookie = '';
const summary = { calls: 0, errors: {}, handled: { skippedPicks: 0, recompleted: 0 }, workOrders: 0, lots: 0 };
let iqcSkipped = 0;

async function call(method, path, { as = 'admin', token, worker, ifMatch, body, onConflict } = {}) {
  const headers = { 'content-type': 'application/json', 'accept-language': 'ko' };
  if (method !== 'GET') headers['idempotency-key'] = randomUUID();
  if (as === 'admin') headers.cookie = cookie;
  else if (token) headers.authorization = `Bearer ${token}`;
  if (worker) headers['x-worker-no'] = worker;
  if (ifMatch !== undefined && ifMatch !== null) headers['if-match'] = String(ifMatch);
  summary.calls += 1;
  if (PACE_MS > 0) await new Promise((resolve) => setTimeout(resolve, PACE_MS));
  const response = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (VERBOSE) console.log(method, path, response.status, text.slice(0, 300));
  if (!response.ok) {
    const action = recordFailure(summary, `${method} ${pathTemplate(path)}`, response.status, text, onConflict);
    if (action) return action;
    throw Object.assign(new Error(`${method} ${path} → ${response.status} ${text.slice(0, 600)}`), { status: response.status, body: text });
  }
  return { json: text ? JSON.parse(text) : null, etag: response.headers.get('etag'), headers: response.headers };
}

async function login() {
  const response = await call('POST', '/app/sessions', { as: 'none', body: ADMIN });
  cookie = response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

function context() {
  const [[plantId, plantDate, businessUnitId]] = rows(sql(`
    SELECT p.plant_id, (now() AT TIME ZONE p.timezone_code)::date, p.business_unit_id
      FROM mdm.plant p WHERE p.plant_code = 'PL11'`));
  const shifts = rows(sql(`SELECT shift_id FROM mdm.shift WHERE plant_id = ${plantId} AND is_active ORDER BY start_time`)).map(([id]) => Number(id));
  const items = rows(sql(`
    SELECT i.item_id, i.base_uom_id, b.bom_id, r.routing_id
      FROM planning.routing r JOIN mdm.item i ON i.item_id = r.item_id
      JOIN planning.bom b ON b.parent_item_id = i.item_id AND b.is_default AND b.status_code = 'CONFIRMED' AND b.plant_id = ${plantId}
     WHERE r.routing_code LIKE 'LD-RT-%' ORDER BY i.item_code`)).map(([itemId, uomId, bomId, routingId]) => ({
    itemId: Number(itemId), uomId: Number(uomId), bomId: Number(bomId), routingId: Number(routingId),
  }));
  const lines = rows(sql(`
    SELECT l.production_line_id, e.equipment_id, t.terminal_id
      FROM mdm.terminal t JOIN mdm.equipment e ON e.equipment_id = t.equipment_id
      JOIN mdm.production_line l ON l.production_line_id = e.production_line_id
     WHERE t.plant_id = ${plantId} AND t.terminal_code LIKE 'LD-POP-%' ORDER BY t.terminal_code`)).map(([lineId, equipmentId, terminalId]) => ({
    lineId: Number(lineId), equipmentId: Number(equipmentId), terminalId: Number(terminalId),
  }));
  const workers = rows(sql(`SELECT worker_no FROM mdm.worker WHERE plant_id = ${plantId} AND is_active ORDER BY worker_no LIMIT 300`)).map(([no]) => no);
  // 생산창고마다 그 창고 PDA 하나 — PDA 는 자기 창고만 다룬다.
  const pdaByWarehouse = new Map(rows(sql(`
    SELECT DISTINCT ON (t.warehouse_id) t.warehouse_id, t.terminal_id FROM mdm.terminal t
     WHERE t.terminal_code LIKE 'LD-PDA-%' ORDER BY t.warehouse_id, t.terminal_code`)).map(([w, t]) => [Number(w), Number(t)]));
  const where = Object.fromEntries(rows(sql(`
    SELECT w.warehouse_code, w.warehouse_id, l.location_id FROM mdm.warehouse w
      JOIN mdm.location l ON l.warehouse_id = w.warehouse_id AND l.location_type_code = 'DEFAULT'
     WHERE w.plant_id = ${plantId} AND w.warehouse_code IN ('WH10', 'WH31')`)).map(([code, warehouseId, locationId]) => [
    code, { warehouseId: Number(warehouseId), locationId: Number(locationId) },
  ]));
  const [[productStagingId]] = rows(sql(`SELECT location_id FROM mdm.location WHERE warehouse_id = ${where.WH10.warehouseId} AND location_type_code = 'TEMP'`));
  where.WH10.stagingId = Number(productStagingId);
  const parts = rows(sql(`
    SELECT i.item_id, i.item_code, i.base_uom_id FROM mdm.item i
     WHERE i.item_id IN (SELECT c.component_item_id FROM planning.bom_component c
                          JOIN planning.routing r ON r.routing_code LIKE 'LD-RT-%'
                          JOIN planning.bom b ON b.parent_item_id = r.item_id AND b.is_default AND b.plant_id = ${plantId}
                         WHERE c.bom_id = b.bom_id)
       AND i.item_code NOT LIKE '%|%' ORDER BY i.item_code`)).map(([itemId, code, uomId]) => ({ itemId: Number(itemId), code, uomId: Number(uomId) }));
  const [supplier, customer] = rows(sql(`SELECT partner_id, partner_code FROM mdm.partner WHERE is_active AND partner_code NOT LIKE '%|%' ORDER BY partner_code LIMIT 2`))
    .map(([id, code]) => ({ partnerId: Number(id), code }));
  const today = shiftDate(plantDate, DAY_OFFSET);
  const planDate = shiftDate(today, PLAN_OFFSET_DAYS);
  return { plantId: Number(plantId), today, planDate, businessUnitId: Number(businessUnitId), shifts, items, lines, workers, pdaByWarehouse, where, parts, supplier, customer };
}

/** 동시에 CONCURRENCY 개씩 돌리고 실패는 모아 둔다. */
async function runAll(label, list, fn, failures) {
  let next = 0;
  let done = 0;
  const results = [];
  async function lane() {
    while (next < list.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(list[index], index);
        done += 1;
      } catch (error) {
        failures.push(`${label} #${index + 1}: ${error.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, lane));
  return { done, results };
}

/** ERP W/O 수신 흉내 — 돌릴 때마다 새 번호. */
function receiveErpOrders(ctx, count) {
  const run = Date.now().toString(36);
  const values = [];
  for (let i = 0; i < count; i += 1) {
    const item = ctx.items[i % ctx.items.length];
    values.push(`('LD-PO-${ctx.today}-${run}-${String(i + 1).padStart(3, '0')}', ${item.itemId}, ${item.uomId})`);
  }
  sql(`INSERT INTO planning.production_order (production_order_no, business_unit_id, plant_id, item_id, order_qty, uom_id, status_code, due_date, remarks)
       SELECT v.no, ${ctx.businessUnitId}, ${ctx.plantId}, v.item_id, ${LOT_SIZE * LOTS_PER_WO}, v.uom_id, 'RECEIVED', DATE '${ctx.today}', '부하 시험 — ERP 수신 흉내'
         FROM (VALUES ${values.join(',')}) v(no, item_id, uom_id)
       ON CONFLICT (production_order_no) DO NOTHING`);
  return rows(sql(`SELECT production_order_id, item_id FROM planning.production_order
                    WHERE production_order_no LIKE 'LD-PO-${ctx.today}-${run}-%' ORDER BY production_order_no LIMIT ${count}`))
    .map(([id, itemId]) => ({ productionOrderId: Number(id), itemId: Number(itemId) }));
}

async function issueTokens(terminalIds) {
  // 부하 실행기(run.mjs)와 같이 돌 때는 그쪽이 발급한 토큰을 쓴다 — 다시 발급하면 그쪽 토큰이 무효가 된다.
  if (process.env.LOAD_TOKENS_FILE) {
    return new Map(Object.entries(JSON.parse(readFileSync(process.env.LOAD_TOKENS_FILE, 'utf8'))).map(([id, token]) => [Number(id), token]));
  }
  const tokens = new Map();
  for (const id of terminalIds) tokens.set(id, (await call('POST', `/mdm/terminals/${id}:issue-token`)).json.token);
  return tokens;
}

/** 배포가 만든 출고 요청의 피킹 지시를 그 생산창고 PDA 가 LOT 통째로 집어 완료한다(완료가 출고를 전기한다). */
async function pickAndIssue(ctx, tokens, workOrderId, worker) {
  const { json: requests } = await call('GET', `/logistics/material-issue-requests?workOrderId=${workOrderId}`);
  for (const request of requests.items) {
    const { json: orders } = await call('GET', `/logistics/picking-orders?sourceDocumentId=${request.materialIssueRequestId}`);
    for (const summary of orders.items) {
      const pda = tokens.get(ctx.pdaByWarehouse.get(Number(summary.warehouseId)));
      const { json: picking } = await call('GET', `/logistics/picking-orders/${summary.pickingOrderId}`, { as: 'pda', token: pda });
      for (const lotNo of new Set(picking.lines.map((line) => line.lotNo).filter(Boolean))) {
        // 다른 지시서가 먼저 집었거나 다른 생산창고 LOT 이면(409) 현장처럼 건너뛰고 나머지로 완료한다.
        await call('POST', `/logistics/picking-orders/${summary.pickingOrderId}:pick-lot`, {
          as: 'pda', token: pda, worker, onConflict: 'skipPick',
          body: { lotNo, businessDate: ctx.today, occurredAt: nowIso() },
        });
      }
      const { json: preview } = await call('GET', `/logistics/picking-orders/${summary.pickingOrderId}/completion-preview`, { as: 'pda', token: pda });
      const complete = (token, onConflict) => call('POST', `/logistics/picking-orders/${summary.pickingOrderId}:complete`, {
        as: 'pda', token: pda, worker, onConflict, body: { token, businessDate: ctx.today, occurredAt: nowIso(), confirmUnpicked: true },
      });
      // 다른 지시서 완료로 목록이 바뀌면(409) 현장처럼 바뀐 목록을 보고 한 번 더 완료한다.
      const result = await complete(preview.token, 'retryComplete');
      if (result.counter === 'recompleted') await complete(result.preview.token);
    }
  }
}

async function runWorkOrder(ctx, tokens, order, index) {
  const item = ctx.items.find((candidate) => candidate.itemId === order.itemId);
  const line = ctx.lines[index % ctx.lines.length];
  const shiftId = ctx.shifts[Math.floor(index / ctx.lines.length) % ctx.shifts.length];
  const worker = ctx.workers[index % ctx.workers.length];
  const pop = tokens.get(line.terminalId);

  const plan = await call('POST', '/planning/production-plans', {
    body: {
      productionOrderId: order.productionOrderId, planDate: ctx.planDate, plannedQty: LOT_SIZE * LOTS_PER_WO, uomId: item.uomId,
      bomId: item.bomId, routingId: item.routingId, plannedLineId: line.lineId, plannedShiftId: shiftId,
    },
  });
  const planId = plan.json.productionPlanId;
  const planned = await call('GET', `/planning/production-plans/${planId}`);
  await call('POST', `/planning/production-plans/${planId}:confirm`, { ifMatch: planned.etag });
  const wo = (await call('GET', `/production/work-orders?productionPlanId=${planId}`)).json.items[0];
  await call('POST', `/production/work-orders/${wo.workOrderId}:release`, { ifMatch: wo.versionNo, body: { lotSize: LOT_SIZE } });

  await pickAndIssue(ctx, tokens, wo.workOrderId, worker);

  const session = await call('POST', '/production/work-sessions', {
    as: 'pop', token: pop, worker, body: { workOrderId: wo.workOrderId, startedAt: nowIso(), equipmentId: line.equipmentId },
  });
  const sessionId = session.json.workSessionId;
  // 투입할 LOT — 이 W/O 로 출고된 자재 LOT(출고 줄).
  const completed = [];
  const issued = rows(sql(`
    SELECT DISTINCT line.item_id, line.lot_id, line.uom_id
      FROM logistics.goods_issue_line line JOIN logistics.goods_issue issue ON issue.goods_issue_id = line.goods_issue_id
      JOIN logistics.picking_line pick ON pick.picking_line_id = line.picking_line_id
      JOIN logistics.material_issue_request_line request_line ON request_line.material_issue_request_line_id = pick.material_issue_request_line_id
      JOIN logistics.material_issue_request request ON request.material_issue_request_id = request_line.material_issue_request_id
     WHERE request.work_order_id = ${wo.workOrderId} AND issue.status_code = 'POSTED' ORDER BY 1, 2`));
  for (let slotIndex = 0; slotIndex < LOTS_PER_WO; slotIndex += 1) {
    for (let k = 0; issued.length > 0 && k < 2; k += 1) {
      const [itemId, lotId, uomId] = issued[(slotIndex * 2 + k) % issued.length];
      await call('POST', '/production/material-consumptions', {
        as: 'pop', token: pop, worker,
        body: { workOrderId: wo.workOrderId, workSessionId: sessionId, itemId: Number(itemId), lotId: Number(lotId), inputQty: 0.01, uomId: Number(uomId), occurredAt: nowIso() },
      });
    }
    // 일반 W/O 는 배포 때 LOT 을 만들지 않는다. 실적 응답에서 새 LOT 번호를 받는다.
    const { json: result } = await call('POST', '/production/production-results', {
      as: 'pop', token: pop, worker,
      body: {
        workOrderId: wo.workOrderId, workSessionId: sessionId, goodQty: LOT_SIZE, uomId: item.uomId, resultSourceCode: 'MANUAL',
        occurredAt: nowIso(), equipmentId: line.equipmentId, newLot: true,
      },
    });
    const lotId = result.lotAllocations?.[0]?.lotId;
    if (!lotId) throw new Error(`W/O ${wo.workOrderId} 의 ${slotIndex + 1}번째 실적 응답에 LOT ID가 없다`);
    const lot = await call('GET', `/trace/lots/${lotId}`, { as: 'pop', token: pop });
    await call('POST', `/trace/lots/${lotId}:complete`, { as: 'pop', token: pop, worker, ifMatch: lot.etag, body: { businessDate: ctx.today, occurredAt: nowIso() } });
    completed.push(lotId);
    summary.lots += 1;
  }
  await call('POST', `/production/work-sessions/${sessionId}:end`, { as: 'pop', token: pop, worker, body: { endedAt: nowIso() } });
  const current = await call('GET', `/production/work-orders/${wo.workOrderId}`, { as: 'pop', token: pop });
  await call('POST', `/production/work-orders/${wo.workOrderId}:close`, { as: 'pop', token: pop, worker, ifMatch: current.json.versionNo, body: {} });

  // 생산품 입고(제품창고 적치 대기) → PDA 적치. 완료 LOT 이 재고가 되는 자리다.
  const pda = tokens.get(ctx.pdaByWarehouse.get(ctx.where.WH10.warehouseId));
  const receipt = await call('POST', '/logistics/goods-receipts', {
    as: 'pda', token: pda, worker,
    body: {
      receiptTypeCode: 'PRODUCT', plantId: ctx.plantId, warehouseId: ctx.where.WH10.warehouseId, receiptDatetime: nowIso(), businessDate: ctx.today,
      lines: completed.map((lotId) => ({
        itemId: item.itemId, lotId, receiptQty: LOT_SIZE, uomId: item.uomId,
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: ctx.where.WH10.stagingId,
      })),
    },
  });
  for (const line of receipt.json.lines) {
    await call('POST', `/logistics/putaway-tasks/${line.putawayTaskId}:complete`, {
      as: 'pda', token: pda, worker, body: { actualLocationId: ctx.where.WH10.locationId, businessDate: ctx.today, occurredAt: nowIso() },
    });
  }
  summary.workOrders += 1;
  return { itemId: item.itemId, uomId: item.uomId, lotIds: completed };
}

const INBOUND_LOTS = Number(process.env.LOAD_INBOUND_LOTS ?? 200);
const INBOUND_LOT_QTY = 500;

/** 구매 입하 — ERP P/O(SQL 흉내) → PDA 라벨 스캔 입하 → 입하 마감(IQC 요청) → IQC 합격 → PDA 적치. */
async function runInbound(ctx, tokens, part, index, run, perItem) {
  const worker = ctx.workers[(index * 7) % ctx.workers.length];
  const pda = tokens.get(ctx.pdaByWarehouse.get(ctx.where.WH31.warehouseId));
  const poNo = `LD-PUR-${ctx.today}-${run}-${String(index + 1).padStart(3, '0')}`;
  sql(`WITH po AS (
         INSERT INTO logistics.purchase_order (purchase_order_no, erp_purchase_order_no, supplier_id, business_unit_id, plant_id, order_date, expected_receipt_date, status_code)
         VALUES ('${poNo}', '${poNo}', ${ctx.supplier.partnerId}, ${ctx.businessUnitId}, ${ctx.plantId}, DATE '${ctx.today}', DATE '${ctx.today}', 'REGISTERED')
         RETURNING purchase_order_id)
       INSERT INTO logistics.purchase_order_line (purchase_order_id, line_no, item_id, ordered_qty, uom_id, erp_storage_location_code)
       SELECT purchase_order_id, 1, ${part.itemId}, ${perItem * INBOUND_LOT_QTY}, ${part.uomId}, 'WH31' FROM po`);
  const yymmdd = ctx.today.slice(2).replaceAll('-', '');
  // 같은 날 다시 돌려도 라벨이 겹치지 않게 일련번호를 이어 붙인다.
  const [[taken]] = rows(sql(`SELECT count(*) FROM trace.lot WHERE item_id = ${part.itemId} AND lot_no LIKE '${part.code}|%|${yymmdd}|%'`));
  const lots = Array.from({ length: perItem }, (_, k) => ({
    lotNo: `${part.code}|${INBOUND_LOT_QTY}|${yymmdd}|${ctx.supplier.code}|${String(Number(taken) + k + 1).padStart(4, '0')}`,
  }));
  const received = await call('POST', '/logistics/inbound-lots:receive', {
    as: 'pda', token: pda, worker, body: { receiptDatetime: nowIso(), businessDate: ctx.today, occurredAt: nowIso(), lots },
  });
  const inbound = received.json.inboundLots[0];
  const lotIds = received.json.inboundLots.flatMap((entry) => entry.lots.map((lot) => lot.lotId));
  const detail = await call('GET', `/logistics/inbound-lots/${inbound.inboundLotId}`, { as: 'pda', token: pda });
  const closed = await call('POST', `/logistics/inbound-lots/${inbound.inboundLotId}:close-receipt`, {
    as: 'pda', token: pda, worker, body: { versionNo: detail.json.versionNo, occurredAt: nowIso() },
  });
  const requestId = closed.json.iqcRequestId;
  const request = await call('GET', `/quality/inspection-requests/${requestId}`);
  if (request.json.statusCode === 'REQUESTED') {
    const qty = request.json.targetQty ?? perItem * INBOUND_LOT_QTY;
    await call('POST', '/quality/inspection-results', {
      body: {
        inspectionRequestId: requestId, inspectedQty: qty, acceptedQty: qty, rejectedQty: 0, heldQty: 0, uomId: request.json.uomId ?? part.uomId,
        inspectedAt: nowIso(), statusCode: 'DRAFT', overallJudgmentCode: 'ACCEPTED', matchedLotIds: lotIds,
      },
    });
    const fresh = await call('GET', `/quality/inspection-requests/${requestId}`);
    await call('POST', `/quality/inspection-requests/${requestId}:confirm`, { body: { versionNo: fresh.json.versionNo } });
  } else {
    iqcSkipped += 1;
  }
  for (const lotId of lotIds) {
    await call('POST', `/logistics/putaway-pending-lots/${lotId}:putaway`, {
      as: 'pda', token: pda, worker, body: { locationId: ctx.where.WH31.locationId, businessDate: ctx.today, occurredAt: nowIso() },
    });
  }
  return lotIds.length;
}

const SHIPMENT_LOTS = 3;

/** 출하 — ERP S/O(SQL 흉내) → 출하 요청 → PDA LOT 피킹 → POP 출하 완료(출고 전기). */
async function runShipment(ctx, tokens, output, index, run) {
  const worker = ctx.workers[(index * 11) % ctx.workers.length];
  const pda = tokens.get(ctx.pdaByWarehouse.get(ctx.where.WH10.warehouseId));
  const pop = tokens.get(ctx.lines[index % ctx.lines.length].terminalId);
  const qty = LOT_SIZE * SHIPMENT_LOTS;
  const soNo = `LD-SO-${ctx.today}-${run}-${String(index + 1).padStart(3, '0')}`;
  const [[salesOrderId, salesOrderLineId]] = rows(sql(`WITH so AS (
         INSERT INTO logistics.sales_order (sales_order_no, erp_sales_order_no, customer_id, ship_to_partner_id, order_date, status_code, erp_movement_type_code)
         VALUES ('${soNo}', '${soNo}', ${ctx.customer.partnerId}, ${ctx.customer.partnerId}, DATE '${ctx.today}', 'RECEIVED', 'S01')
         RETURNING sales_order_id)
       INSERT INTO logistics.sales_order_line (sales_order_id, line_no, item_id, ordered_qty, uom_id, erp_storage_location_code, requested_delivery_date)
       SELECT sales_order_id, 1, ${output.itemId}, ${qty}, ${output.uomId}, 'WH10', DATE '${ctx.today}' FROM so
       RETURNING sales_order_id, sales_order_line_id`));
  const created = await call('POST', '/logistics/shipment-requests', {
    body: {
      businessUnitId: ctx.businessUnitId, salesOrderId: Number(salesOrderId), customerId: ctx.customer.partnerId, shipToPartnerId: ctx.customer.partnerId,
      requestedShipDate: ctx.today,
      lines: [{
        salesOrderLineId: Number(salesOrderLineId), itemId: output.itemId, requestedQty: qty, allocatedQty: qty, uomId: output.uomId,
        warehouseId: ctx.where.WH10.warehouseId, shippingInspectionRequired: false,
      }],
    },
  });
  const requestId = created.json.shipmentRequestId;
  const lineId = created.json.lines[0].shipmentRequestLineId;
  for (const lotId of output.lotIds.slice(0, SHIPMENT_LOTS)) {
    await call('POST', `/logistics/shipment-requests/${requestId}/lines/${lineId}:pick-lot`, { as: 'pda', token: pda, worker, body: { lotId } });
  }
  await call('POST', `/logistics/shipment-requests/${requestId}:complete`, { as: 'pop', token: pop, worker, body: { businessDate: ctx.today, occurredAt: nowIso() } });
}

const started = Date.now();
async function main() {
  if (!Number.isSafeInteger(DAY_OFFSET)) throw new Error('LOAD_DAY_OFFSET은 정수여야 합니다.');
  await login();
  const ctx = context();
  const run = Date.now().toString(36);
  const count = Number(process.env.LOAD_WO ?? ctx.lines.length * ctx.shifts.length);
  const shipments = Number(process.env.LOAD_SHIPMENTS ?? 50);
  const orders = receiveErpOrders(ctx, count);
  const used = ctx.lines.slice(0, Math.min(ctx.lines.length, Math.max(orders.length, shipments))).map((line) => line.terminalId);
  const tokens = await issueTokens([...new Set([...used, ...ctx.pdaByWarehouse.values()])]);
  const failures = [];

  const production = await runAll('W/O', orders, (order, index) => runWorkOrder(ctx, tokens, order, index), failures);
  // 원자재마다 입하 하나 — 같은 품목을 동시에 받으면 열린 입하 LOT 하나를 나눠 쓰게 된다.
  const perItem = Math.ceil(INBOUND_LOTS / ctx.parts.length);
  const inbound = await runAll('입하', INBOUND_LOTS > 0 ? ctx.parts : [], (part, index) => runInbound(ctx, tokens, part, index, run, perItem), failures);
  const outputs = production.results.filter((output) => output && output.lotIds.length >= SHIPMENT_LOTS).slice(0, shipments);
  const shipped = await runAll('출하', outputs, (output, index) => runShipment(ctx, tokens, output, index, run), failures);

  const inboundLots = inbound.results.reduce((sum, n) => sum + (n ?? 0), 0);
  console.log(`날짜 ${ctx.today} · W/O ${production.done}/${orders.length} · 입하 LOT ${inboundLots}(IQC 건너뜀 ${iqcSkipped}) · 출하 ${shipped.done}/${outputs.length}`);
  console.log(`API ${summary.calls}건 · 피킹 건너뜀 ${summary.handled.skippedPicks} · 다시 완료 ${summary.handled.recompleted} · ${((Date.now() - started) / 1000).toFixed(0)}초`);
  for (const failure of failures.slice(0, 5)) console.log(`실패 ${failure}`);
  if (failures.length > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (process.env.LOAD_SUMMARY_JSON === '1') {
    const seconds = (Date.now() - started) / 1000;
    console.log('SUMMARY ' + JSON.stringify({ ...summary, seconds, ok: !process.exitCode }));
  }
}
