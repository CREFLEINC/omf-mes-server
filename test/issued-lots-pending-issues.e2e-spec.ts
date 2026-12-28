/**
 * W/O 출고 LOT 조회의 출고 대기 줄(pendingIssues · 사용자 결정 2026-12-17) — 출고 요청은 있는데 아직 덜 나간 품목.
 * POP 투입 화면이 출고 LOT 만 보고 「모든 자재 투입 완료」를 띄우지 않게 한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';

describe('W/O 출고 LOT — 출고 대기 줄 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'PEND17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 출고 요청 한 건(줄 하나) — 요청 `requested` · 출고 `issued`. */
  const request = async (workOrderId: bigint, status: string, requested: number, issued: number, extra: Record<string, unknown> = {}) =>
    prisma.material_issue_request.create({ data: {
      issue_request_no: `PEND17-${fx.wip.next()}-${Date.now()}`, work_order_id: workOrderId, status_code: status, request_type_code: 'WORK_ORDER',
      issue_work_date: new Date('2026-12-18'), ...extra,
      material_issue_request_line: { create: [{ line_no: 1, item_id: fx.itemA, requested_qty: requested, issued_qty: issued, uom_id: fx.uom }] },
    } });
  const read = async (workOrderId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(response.body)).toBe(true);
    return response.body as { items: unknown[]; pendingIssues: Record<string, unknown>[] };
  };

  it('대기·배포 요청에서 덜 나간 줄만 남은 양과 함께 — 다 나간 줄 · 출고 완료 · 취소 · 닫힌 요청 · 다른 W/O 는 빠진다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    const { workOrderId: other } = await fx.released('x_10', 100, 1);
    // 배포가 만든 출고 요청은 피킹 전이라 처음부터 남은 줄이다.
    const released = (await read(workOrderId)).pendingIssues;
    expect(released).toEqual([expect.objectContaining({ statusCode: 'REGISTERED', issuedQty: 0, remainingQty: 100 })]);

    const waiting = await request(workOrderId, 'WAITING', 300, 0);
    const partial = await request(workOrderId, 'REGISTERED', 100, 40);
    await request(workOrderId, 'REGISTERED', 50, 50);
    await request(workOrderId, 'POSTED', 80, 0);
    await request(workOrderId, 'CANCELLED', 80, 0, { cancelled_at: new Date() });
    await request(workOrderId, 'REGISTERED', 80, 0, { closed_at: new Date() });
    await request(other, 'WAITING', 70, 0);

    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    const { pendingIssues } = await read(workOrderId);
    expect(pendingIssues).toEqual([
      ...released,
      {
        materialIssueRequestId: Number(waiting.material_issue_request_id), materialIssueRequestNo: waiting.issue_request_no, statusCode: 'WAITING',
        issueWorkDate: '2026-12-18', itemId: Number(fx.itemA), itemCode: item.item_code, itemName: item.item_name,
        requestedQty: 300, issuedQty: 0, remainingQty: 300, uomId: Number(fx.uom), uomCode: 'EA',
      },
      expect.objectContaining({ materialIssueRequestNo: partial.issue_request_no, statusCode: 'REGISTERED', requestedQty: 100, issuedQty: 40, remainingQty: 60 }),
    ]);
  });

  const planned = async (qty: number) => {
    const { workOrderId: from } = await fx.released('x_10', 440, 1);
    const { workOrderId: to } = await fx.released('x_10', 440, 1);
    const mir = await prisma.material_issue_request.findFirstOrThrow({ where: { work_order_id: to } });
    await prisma.work_order_transfer_plan.create({ data: {
      from_work_order_id: from, to_work_order_id: to, item_id: fx.itemA, uom_id: fx.uom,
      planned_qty: qty, material_issue_request_id: mir.material_issue_request_id,
    } });
    return { from, to };
  };

  it('요청 440을 앞 W/O의 넘김 예정 3,440이 모두 덮으면 대기 줄이 없다', async () => {
    const { to } = await planned(3440);
    expect((await read(to)).pendingIssues).toEqual([]);
  });

  it('예정이 소진된 뒤에도 받은 넘김 3,440이 요청 440을 모두 덮는다', async () => {
    const { from, to } = await planned(3440);
    const { lotId } = await fx.materialLot('A', 3440);
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: fx.wip.workerNo } });
    await prisma.work_order_close_adjustment.create({ data: {
      work_order_id: from, to_work_order_id: to, kind_code: 'TRANSFER', item_id: fx.itemA, lot_id: lotId,
      qty: 3440, uom_id: fx.uom, reason_text: '후속 작업지시로 넘김', worker_id: worker.worker_id, terminal_kind_code: 'POP',
    } });
    await prisma.work_order_transfer_plan.updateMany({
      where: { to_work_order_id: to }, data: { status_code: 'SETTLED', settled_at: new Date(), settle_reason_code: 'STEP_DONE' },
    });
    expect((await read(to)).pendingIssues).toEqual([]);
  });

  it('요청 440에서 넘김 예정 100을 뺀 340만 남는다', async () => {
    const { to } = await planned(100);
    expect((await read(to)).pendingIssues).toEqual([expect.objectContaining({ requestedQty: 440, issuedQty: 0, remainingQty: 340 })]);
  });

  it('다른 W/O로 가는 넘김은 보내는 쪽의 출고 대기 양을 줄이지 않는다', async () => {
    const { from } = await planned(3440);
    expect((await read(from)).pendingIssues).toEqual([expect.objectContaining({ remainingQty: 440 })]);
  });
});
