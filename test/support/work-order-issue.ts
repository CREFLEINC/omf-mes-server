/**
 * 피처 020 FR-021 — 투입 스캔 사용 공정의 자재 투입은 그 W/O 로 출고된 자재 LOT 만 받는다. 투입이 주제가 아닌 시험이
 * 투입 전에 W/O 출고 경로(출고 요청 WORK_ORDER → 피킹 → 출고, 전기)를 심는 도우미다. 출고 흐름 자체는 그 피처의 e2e 가 본다.
 */
import { randomUUID } from 'node:crypto';
import type request from 'supertest';

import { PrismaService } from '../../src/prisma/prisma.service';

/** 그 W/O 로 그 자재 LOT 이 출고된 적이 없으면 `qty` 만큼 출고 한 줄을 심는다. 반제품·제품 LOT 은 건너뛴다. */
export async function ensureIssuedToWorkOrder(
  prisma: PrismaService, input: { workOrderId: bigint; lotId: bigint; qty: number; at: string; locationId: bigint; prefix?: string },
): Promise<void> {
  const lot = await prisma.lot.findUnique({ where: { lot_id: input.lotId }, select: { item_id: true, uom_id: true, lot_type_code: true } });
  if (lot === null || lot.lot_type_code !== 'MATERIAL') return;
  const issued = await prisma.goods_issue_line.count({ where: {
    lot_id: input.lotId, goods_issue: { status_code: 'POSTED', cancelled_at: null },
    picking_line: { material_issue_request_line: { material_issue_request: { request_type_code: 'WORK_ORDER', work_order_id: input.workOrderId } } },
  } });
  if (issued > 0) return;
  const location = await prisma.location.findUniqueOrThrow({ where: { location_id: input.locationId }, select: { warehouse_id: true } });
  // 번호 접두어 — 정리하는 시험은 자기 접두어를 넘겨 함께 지운다.
  const no = `${input.prefix ?? 'E2E-ISS'}-${randomUUID().slice(0, 12)}`;
  const req = await prisma.material_issue_request.create({ data: {
    issue_request_no: `${no}-R`, work_order_id: input.workOrderId, status_code: 'RELEASED', request_type_code: 'WORK_ORDER', source_warehouse_id: location.warehouse_id,
    material_issue_request_line: { create: [{ line_no: 1, item_id: lot.item_id, requested_qty: input.qty, uom_id: lot.uom_id }] },
  }, include: { material_issue_request_line: true } });
  const order = await prisma.picking_order.create({ data: {
    picking_order_no: `${no}-P`, picking_type_code: 'MATERIAL', source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
    source_document_id: req.material_issue_request_id, warehouse_id: location.warehouse_id, status_code: 'COMPLETED',
    picking_line: { create: [{
      line_no: 1, item_id: lot.item_id, lot_id: input.lotId, location_id: input.locationId, planned_qty: input.qty, picked_qty: input.qty, uom_id: lot.uom_id,
      status_code: 'PICKED', material_issue_request_line_id: req.material_issue_request_line[0].material_issue_request_line_id,
    }] },
  }, include: { picking_line: true } });
  await prisma.goods_issue.create({ data: {
    goods_issue_no: `${no}-G`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER', source_document_id: order.picking_order_id,
    source_warehouse_id: location.warehouse_id, issued_at: new Date(input.at), status_code: 'POSTED',
    goods_issue_line: { create: [{
      line_no: 1, picking_line_id: order.picking_line[0].picking_line_id, item_id: lot.item_id, lot_id: input.lotId, issue_qty: input.qty,
      uom_id: lot.uom_id, source_location_id: input.locationId,
    }] },
  } });
}

/** `ensureIssuedToWorkOrder` 가 `prefix` 로 심은 출고 경로를 지운다(LOT·W/O 를 지우기 전에). */
export async function deleteIssuesByPrefix(prisma: PrismaService, prefix: string): Promise<void> {
  await prisma.goods_issue_line.deleteMany({ where: { goods_issue: { goods_issue_no: { startsWith: prefix } } } });
  await prisma.goods_issue.deleteMany({ where: { goods_issue_no: { startsWith: prefix } } });
  await prisma.picking_line.deleteMany({ where: { picking_order: { picking_order_no: { startsWith: prefix } } } });
  await prisma.picking_order.deleteMany({ where: { picking_order_no: { startsWith: prefix } } });
  await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: { issue_request_no: { startsWith: prefix } } } });
  await prisma.material_issue_request.deleteMany({ where: { issue_request_no: { startsWith: prefix } } });
}

/**
 * 준비(출고 심기)를 마친 뒤 보내는 요청 — `.expect(status)` 와 `await` 를 `request.Test` 처럼 쓴다.
 * ⚠ 준비 함수는 Test 를 `{ test }` 로 감싸 돌려준다 — Test 는 thenable 이라 async 함수가 그대로 돌려주면 응답으로 풀려 버린다.
 */
export class PreparedTest implements PromiseLike<request.Response> {
  constructor(private readonly start: () => Promise<{ test: request.Test }>) {}

  expect(status: number): Promise<request.Response> {
    return this.start().then(({ test }) => test.expect(status));
  }

  then<A = request.Response, B = never>(
    onFulfilled?: ((value: request.Response) => A | PromiseLike<A>) | null, onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.start().then(({ test }) => test as PromiseLike<request.Response>).then(onFulfilled, onRejected);
  }
}
