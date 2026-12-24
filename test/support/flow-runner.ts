import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { DocumentCancelExecuteService } from '../../src/logistics/document-progress/document-cancel-execute.service';
import { DocumentCancelService } from '../../src/logistics/document-progress/document-cancel.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './final-close-fixture';
import { FlowBag, ledgerMismatches } from './flow-ledger';

export interface FlowWorkOrder { id: bigint; slots: bigint[] }
type Preview = {
  blockers: string[]; returnNotReceivedLotNos: string[]; materials: { diffQty: number; judgement: string }[];
  lots: { lotId: number; lotNo: string; inputState: string; remainingQty: number; fieldReturnQty: number }[];
};
export interface FlowDeps { app: INestApplication; prisma: PrismaService; fx: FinalCloseFixture; pop: PopTerminal; pda: PopTerminal; reasons: { purge: string; cancel: string } }

const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);

/** 같은 씨앗이면 같은 순서다(mulberry32). */
function randomOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WEIGHTS: Record<string, number> = {
  input: 10, cancelInput: 6, pick: 10, unpick: 2, completePicking: 8, cancelIssue: 4, transfer: 10, fieldReturn: 4, scrap: 2, confirmInput: 2, fill: 2,
  cancelAdjustment: 8, warehouseReturn: 6, purge: 2, cancelPurge: 2, start: 6, cancelStart: 2, end: 4, result: 6, correctResult: 2, cancelResult: 2,
  close: 1, finalize: 1, cancelWorkOrder: 1,
};

/** W/O 셋과 봉지 여럿에 현장 동작을 아무 순서로 부르고, 부를 때마다 장부를 맞춰 본다. 거절(4xx)은 정상이고 5xx 와 장부 어긋남만 실패다. */
export class FlowRunner {
  private readonly rand: () => number;
  private readonly trace: string[] = [];

  constructor(private readonly deps: FlowDeps, seed: number, private readonly workOrders: readonly FlowWorkOrder[], private readonly bags: readonly FlowBag[]) {
    this.rand = randomOf(seed);
  }

  async run(steps: number): Promise<void> {
    const names = Object.entries(WEIGHTS).flatMap(([name, weight]) => Array<string>(weight).fill(name));
    for (let step = 0; step < steps; step += 1) await (this.actions[this.pick(names) as string])();
  }

  /** 열린 작업을 닫고 W/O 마다 대조를 맞춰 최종 마감한다. 모자란 자재를 채울 재고가 없어 못 끝낸 W/O 가 있으면 false. */
  async settle(): Promise<boolean> {
    for (const session of await this.openSessions()) await this.endSession(session);
    let done = true;
    for (const { id } of this.workOrders) done = (await this.settleOne(id)) && done;
    return done;
  }

  fail(message: string): never {
    const named = message.replace(/#(\d+)/g, (_, id: string) => this.name(BigInt(id)));
    throw new Error(`${named}\n--- 순서\n${this.trace.join('\n')}`);
  }

  private get ids() { return this.workOrders.map((row) => row.id); }
  private name(id: bigint | number): string {
    const order = this.ids.indexOf(BigInt(id));
    const bag = this.bags.findIndex((row) => row.lotId === BigInt(id));
    return order >= 0 ? `WO${order + 1}` : bag >= 0 ? `봉지${bag + 1}(${this.bags[bag].qty})` : String(id);
  }
  private pick<T>(rows: readonly T[]): T | undefined { return rows[Math.floor(this.rand() * rows.length)]; }
  private async onOne<T>(rows: PromiseLike<T[]>, call: (row: T) => PromiseLike<unknown>): Promise<void> {
    const row = this.pick(await rows);
    if (row !== undefined) await call(row);
  }
  private upTo(max: number): number { return Math.floor(this.rand() * max) + 1; }
  private get workOrder() { return this.pick(this.workOrders) as FlowWorkOrder; }
  private get bag() { return this.pick(this.bags) as FlowBag; }

  private web(path: string): request.Test {
    const { fx } = this.deps;
    return fx.http().post(`/api/production/${path}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo);
  }
  private terminal(path: string, terminal = this.deps.pop): request.Test {
    return this.deps.fx.asPop(this.deps.fx.http().post(`/api/${path}`).set('Idempotency-Key', randomUUID()), terminal);
  }

  private picking(id: bigint, action: string) { return this.terminal(`logistics/picking-orders/${id}:${action}`, this.deps.pda); }

  private async act(what: string, ids: (bigint | number)[], call: PromiseLike<request.Response>): Promise<request.Response> {
    const res = await call;
    const body = res.body as { errors?: { message: string }[]; message?: string };
    const refused = res.status < 400 ? '' : ` ${body.errors?.[0]?.message ?? body.message ?? ''}`;
    this.trace.push(`${this.trace.length + 1}. ${what} ${ids.map((id) => this.name(id)).join(' ')} → ${res.status}${refused}`);
    if (res.status >= 500) this.fail('서버 오류');
    await this.verify();
    return res;
  }
  private async verify(): Promise<void> {
    const problems = await ledgerMismatches(this.deps.prisma, this.ids, this.bags);
    if (problems.length > 0) this.fail(problems.join('\n'));
  }
  private adjust(what: string, workOrderId: bigint, lotId: bigint, body: object, ...more: bigint[]) {
    return this.act(what, [workOrderId, lotId, ...more], this.web(`work-orders/${workOrderId}/close-adjustments`).send({ lotId: Number(lotId), ...body }));
  }

  /** W/O 가 받은 적 있는 봉지를 주로 고른다 — 아무 짝이나 고르면 거의 다 「가진 봉지가 아님」으로 끝난다. */
  private async heldPair(): Promise<[bigint, FlowBag]> {
    const rows = this.rand() < 0.15 ? [] : await this.deps.prisma.$queryRaw<{ wo: bigint; lot: bigint }[]>`
      SELECT r.work_order_id AS wo, gl.lot_id AS lot FROM logistics.goods_issue_line gl JOIN logistics.goods_issue g USING (goods_issue_id)
        JOIN logistics.picking_line pl ON pl.picking_line_id = gl.picking_line_id JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
        JOIN logistics.material_issue_request r ON r.material_issue_request_id = po.source_document_id
       WHERE g.status_code = 'POSTED' AND r.work_order_id = ANY(${this.ids}::bigint[]) AND gl.lot_id = ANY(${this.bags.map((bag) => bag.lotId)}::bigint[])
      UNION SELECT to_work_order_id, lot_id FROM production.work_order_close_adjustment
       WHERE kind_code = 'TRANSFER' AND cancelled_at IS NULL AND to_work_order_id = ANY(${this.ids}::bigint[]) ORDER BY 1, 2`;
    const row = this.pick(rows);
    return row === undefined ? [this.workOrder.id, this.bag] : [row.wo, this.bags.find((bag) => bag.lotId === row.lot) as FlowBag];
  }
  private openPickings(picked: boolean) {
    return this.deps.prisma.$queryRaw<{ id: bigint; wo: bigint }[]>`
      SELECT po.picking_order_id AS id, r.work_order_id AS wo FROM logistics.picking_order po JOIN logistics.material_issue_request r ON r.material_issue_request_id = po.source_document_id
       WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND po.status_code = 'REGISTERED' AND r.work_order_id = ANY(${this.ids}::bigint[])
         AND (NOT ${picked} OR EXISTS (SELECT 1 FROM logistics.picking_line pl WHERE pl.picking_order_id = po.picking_order_id AND pl.picked_qty > 0)) ORDER BY 1`;
  }
  private openSessions() {
    return this.deps.prisma.work_session.findMany({ where: { work_order_id: { in: this.ids }, ended_at: null }, orderBy: { work_session_id: 'asc' } });
  }
  private results() {
    return this.deps.prisma.production_result.findMany({
      where: { work_order_id: { in: this.ids }, corrected_by_production_results: { none: {} } }, orderBy: { production_result_id: 'asc' },
    });
  }
  private startSession(id: bigint) { return this.act('작업 시작', [id], this.terminal('production/work-sessions').send({ workOrderId: Number(id), startedAt: now() })); }
  private endSession(row: { work_session_id: bigint; work_order_id: bigint }) {
    return this.act('작업 종료', [row.work_order_id], this.terminal(`production/work-sessions/${row.work_session_id}:end`).send({ endedAt: now() }));
  }
  private async cancelWorkOrder(id: bigint) {
    const version = String(await this.deps.fx.version(id));
    return this.act('W/O 취소', [id], this.web(`work-orders/${id}:cancel`).set('If-Match', version).send({ reasonCode: this.deps.reasons.cancel }));
  }
  private async closeWith(what: '마감' | '최종 마감', id: bigint) {
    const good = (await this.results()).filter((row) => row.work_order_id === id).reduce((sum, row) => sum + Number(row.good_qty), 0);
    const body = good < 60 ? FinalCloseFixture.UNDER : good > 60 ? { reasonCode: 'OVER_PRODUCTION' } : {};
    return this.act(what, [id], what === '마감' ? this.deps.fx.close(id, body) : this.deps.fx.finalize(id, body));
  }
  private returnBag(lotId: bigint, returnQty: number, workOrderId?: bigint) {
    const line = { lotId: Number(lotId), returnQty, ...(workOrderId === undefined ? {} : { workOrderId: Number(workOrderId) }) };
    return this.act(`창고 반납 ${returnQty}`, [lotId], this.web('material-returns').send({ businessDate: today(), occurredAt: now(), lines: [line] }));
  }

  private readonly actions: Record<string, () => Promise<unknown>> = {
    input: () => { const [id, bag] = [this.workOrder.id, this.bag]; return this.act('투입', [id, bag.lotId], this.deps.fx.wip.consumeOnly(id, bag, bag.qty, now())); },
    cancelInput: () => this.onOne(this.deps.prisma.material_consumption.findMany({
      where: { work_order_id: { in: this.ids }, status_code: 'RECORDED', NOT: { consumption_type_code: 'CANCEL' } }, orderBy: { material_consumption_id: 'asc' },
    }), (row) => this.act('투입 취소', [row.work_order_id, row.lot_id],
      this.web(`material-consumptions/${row.material_consumption_id}:cancel`).send({ reasonCode: 'WRONG_LOT', occurredAt: now() }))),
    pick: () => this.onOne(this.openPickings(false), (order) => {
      const bag = this.bag;
      return this.act('집기', [order.wo, bag.lotId], this.picking(order.id, 'pick-lot').send({ lotNo: bag.lotNo, businessDate: today(), occurredAt: now() }));
    }),
    unpick: () => this.onOne(this.deps.prisma.picking_line.findMany({
      where: { lot_id: { in: this.bags.map((bag) => bag.lotId) }, picked_qty: { gt: 0 }, picking_order: { status_code: 'REGISTERED' } }, orderBy: { picking_line_id: 'asc' },
    }), (line) => this.act('집기 취소', [line.lot_id as bigint], this.picking(line.picking_order_id, 'unpick-lot').send({ lotId: Number(line.lot_id) }))),
    completePicking: () => this.onOne(this.openPickings(true), async (order) => {
      const { body } = await this.deps.fx.asPop(this.deps.fx.http().get(`/api/logistics/picking-orders/${order.id}/completion-preview`), this.deps.pda);
      await this.act('출고 완료', [order.wo],
        this.picking(order.id, 'complete').send({ businessDate: today(), occurredAt: now(), token: (body as { token: string }).token, confirmUnpicked: true }));
    }),
    cancelIssue: () => this.onOne(this.deps.prisma.goods_issue.findMany({
      where: { status_code: 'POSTED', goods_issue_line: { some: { lot_id: { in: this.bags.map((bag) => bag.lotId) } } } },
      select: { goods_issue_id: true, goods_issue_line: { select: { lot_id: true } } }, orderBy: { goods_issue_id: 'asc' },
    }), (issue) => this.act('출고 취소', issue.goods_issue_line.map((line) => line.lot_id), this.cancelIssue(issue.goods_issue_id))),
    transfer: async () => {
      const [[from, bag], to] = [await this.heldPair(), this.workOrder.id];
      const qty = this.rand() < 0.5 ? bag.qty : this.upTo(bag.qty);
      if (from !== to) await this.adjust(`이관 ${qty}`, from, bag.lotId, { kind: 'TRANSFER', qty, toWorkOrderId: Number(to) }, to);
    },
    fieldReturn: async () => { const [id, bag] = await this.heldPair(); const qty = this.upTo(bag.qty); await this.adjust(`현장 반납 ${qty}`, id, bag.lotId, { kind: 'FIELD_RETURN', qty }); },
    scrap: async () => { const [id, bag] = await this.heldPair(); const qty = this.upTo(bag.qty / 2); await this.adjust(`폐기 ${qty}`, id, bag.lotId, { kind: 'SCRAP', qty, reason: '버림' }); },
    confirmInput: async () => { const [id, bag] = await this.heldPair(); await this.adjust('투입 확인', id, bag.lotId, { kind: 'INPUT_CONFIRM', reason: '확인' }); },
    fill: () => { const [id, bag, qty] = [this.workOrder.id, this.bag, this.upTo(10)]; return this.adjust(`채움 ${qty}`, id, bag.lotId, { kind: 'FILL', qty }); },
    cancelAdjustment: () => this.onOne(this.deps.prisma.work_order_close_adjustment.findMany({
      where: { work_order_id: { in: this.ids }, cancelled_at: null }, orderBy: { work_order_close_adjustment_id: 'asc' },
    }), (row) => this.cancelAdjustment(row)),
    warehouseReturn: async () => { const [, bag] = await this.heldPair(); await this.returnBag(bag.lotId, this.upTo(bag.qty)); },
    purge: async () => {
      const [id, bag] = await this.heldPair();
      await this.act('퍼지', [id, bag.lotId], this.web('purges').send({
        workOrderId: Number(id), lotId: Number(bag.lotId), purgeQty: this.upTo(5), uomId: Number(this.deps.fx.uom), reasonCode: this.deps.reasons.purge, occurredAt: now(),
      }));
    },
    cancelPurge: () => this.onOne(this.deps.prisma.material_purge.findMany({ where: { work_order_id: { in: this.ids }, cancelled_at: null }, orderBy: { material_purge_id: 'asc' } }),
      (row) => this.act('퍼지 취소', [row.work_order_id, row.lot_id], this.web(`purges/${row.material_purge_id}:cancel`).send())),
    start: () => this.startSession(this.workOrder.id),
    cancelStart: () => this.onOne(this.openSessions(),
      (row) => this.act('작업 시작 취소', [row.work_order_id], this.terminal(`production/work-sessions/${row.work_session_id}:cancel-start`).send())),
    end: () => this.onOne(this.openSessions(), (row) => this.endSession(row)),
    result: () => {
      const { id, slots } = this.workOrder;
      return this.act('실적', [id], this.deps.fx.result(id, this.pick(slots) as bigint, this.upTo(20), now(), this.rand() < 0.3 ? this.upTo(3) : 0));
    },
    correctResult: () => this.onOne(this.results(), (row) => this.act('실적 정정', [row.work_order_id],
      this.web(`production-results/${row.production_result_id}:correct`).send({ reasonCode: 'MISENTRY', goodQty: this.upTo(20) - 1 }))),
    cancelResult: () => this.onOne(this.results(), (row) => this.act('실적 취소', [row.work_order_id],
      this.web(`production-results/${row.production_result_id}:cancel`).send({ reasonCode: 'MISENTRY' }))),
    close: () => this.closeWith('마감', this.workOrder.id),
    finalize: () => this.closeWith('최종 마감', this.workOrder.id),
    cancelWorkOrder: () => this.cancelWorkOrder(this.workOrder.id),
  };

  private cancelAdjustment(row: { work_order_id: bigint; lot_id: bigint; kind_code: string; work_order_close_adjustment_id: bigint }) {
    return this.act(`${row.kind_code} 취소`, [row.work_order_id, row.lot_id], this.web(`work-orders/${row.work_order_id}/close-adjustments/${row.work_order_close_adjustment_id}:cancel`).send());
  }

  /** 출고 취소는 결재를 거친다 — 요청과 실행은 서비스로 바로 부르고 결재만 승인으로 바꾼다. */
  private async cancelIssue(id: bigint): Promise<request.Response> {
    const { app, prisma, fx } = this.deps;
    const version = async () => (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } })).version_no;
    const userId = Number(fx.wip.ids.userId);
    try {
      const approval = await app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', id, await version(), '취소', userId);
      await prisma.approval_request.update({ where: { approval_request_id: approval.approvalRequestId }, data: { status_code: 'APPROVED' } });
      await app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', id, await version(), userId);
      return { status: 200, body: {} } as request.Response;
    } catch (error) {
      const { response } = error as { response?: object };
      return { status: response === undefined ? 500 : 409, body: response ?? { message: String(error) } } as request.Response;
    }
  }

  private async settleOne(id: bigint): Promise<boolean> {
    const { prisma, fx } = this.deps;
    const status = async () => (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: id } })).status_code;
    if ((await prisma.work_order_final_close.count({ where: { work_order_id: id } })) > 0) return true;
    // 배포 상태로는 마감할 수 없다 — 취소하고, 취소가 안 되면 시작했다가 끝낸다.
    if ((await status()) === 'RELEASED' && (await this.cancelWorkOrder(id)).status >= 400 && (await this.startSession(id)).status === 201) {
      for (const session of await this.openSessions()) await this.endSession(session);
    }
    for (let round = 0; round < 10; round += 1) {
      const res = await this.closeWith('최종 마감', id);
      if (res.status < 300 || (res.status === 400 && (await status()) === 'CANCELLED')) return true;
      if (!(await this.resolveBlocker(id, (await fx.preview(id)).body as Preview))) return false;
    }
    return this.fail(`최종 마감이 풀리지 않음 #${id}`);
  }

  /** 미리보기가 알려 준 까닭 하나를 현장이 하듯 푼다. */
  private async resolveBlocker(id: bigint, view: Preview): Promise<boolean> {
    const remaining = view.lots.filter((lot) => lot.remainingQty > 0);
    if (view.blockers.includes('RETURN_NOT_RECEIVED')) {
      for (const lot of view.lots.filter((row) => view.returnNotReceivedLotNos.includes(row.lotNo))) {
        const where = { work_order_id: id, lot_id: BigInt(lot.lotId) };
        const { _sum } = await this.deps.prisma.material_return_line.aggregate({ where: { ...where, material_return: { auto_consumption_id: null } }, _sum: { return_qty: true } });
        if ((await this.returnBag(where.lot_id, lot.fieldReturnQty - Number(_sum.return_qty ?? 0), id)).status < 300) continue;
        const rows = await this.deps.prisma.work_order_close_adjustment.findMany({ where: { ...where, kind_code: 'FIELD_RETURN', cancelled_at: null } });
        for (const row of rows) await this.cancelAdjustment(row);
      }
      return true;
    }
    if (view.blockers.includes('CONSUMPTION_MISMATCH')) {
      const row = view.materials.find((material) => ['SURPLUS', 'SHORTAGE'].includes(material.judgement)) as Preview['materials'][number];
      const gap = Math.abs(row.diffQty);
      if (row.judgement === 'SURPLUS') {
        // 채운 뒤 실적을 줄였으면 남는 것은 채움이다.
        const fills = await this.deps.prisma.work_order_close_adjustment.findMany({ where: { work_order_id: id, kind_code: 'FILL', cancelled_at: null } });
        if (remaining.length === 0 && fills.length === 0) this.fail(`자재가 남는다는데 남은 봉지가 없음 #${id}`);
        if (remaining.length === 0) return (await this.cancelAdjustment(fills[0])).status < 300;
        const lot = remaining.sort((a, b) => b.remainingQty - a.remainingQty)[0];
        const qty = Math.min(lot.remainingQty, gap);
        await this.adjust(`폐기 ${qty}`, id, BigInt(lot.lotId), { kind: 'SCRAP', qty, reason: '남음' });
        return true;
      }
      for (const bag of this.bags) {
        const { _sum } = await this.deps.prisma.inventory_balance.aggregate({ where: { lot_id: bag.lotId }, _sum: { available_qty: true } });
        const qty = Math.min(Number(_sum.available_qty ?? 0), gap);
        if (qty > 0 && (await this.adjust(`채움 ${qty}`, id, bag.lotId, { kind: 'FILL', qty })).status < 300) return true;
      }
      return false;
    }
    if (!view.blockers.includes('INPUT_UNCONFIRMED')) this.fail(`모르는 막힘 ${view.blockers.join()} #${id}`);
    for (const lot of remaining.filter((row) => row.inputState === 'NONE')) await this.adjust('투입 확인', id, BigInt(lot.lotId), { kind: 'INPUT_CONFIRM', reason: '확인' });
    return true;
  }
}
