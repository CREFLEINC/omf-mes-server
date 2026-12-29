/**
 * 피처 017 추적 — 최종 마감 전 W/O 에서 멈추고(NOT_FINALIZED), 최종 마감 뒤에는 매칭을 따라간다(omf-all-around#363).
 * 시험 이름 앞의 ID 는 verification.md 의 것이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Workbook } from 'exceljs';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { conformsTo } from './support/trace-tree-fixture';

const AT = (hour: number, minute = 0) => `2026-11-27T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

type Node = { nodeKey: string; kind: string; workOrder?: { finalized: boolean; traceBlockedCode: string | null }; lot?: { lotNo: string } };
type Edge = { from: string; to: string; kind: string; basis: string; materialQty?: number | null; materialUomCode?: string | null; allocationMethodCode?: string | null };
type Graph = { nodes: Node[]; edges: Edge[]; endRows: { lot: { lotNo: string }; fate?: string }[] };

describe('피처 017 최종 마감 — 추적 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCT17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const tree = async (path: 'forward-tree' | 'backward-tree', lotId: bigint): Promise<Graph> => {
    const response = await fx.http().get(`/api/trace/${path}`).set('Cookie', fx.cookie).query({ plantId: Number(fx.wip.ids.plant), lotId: Number(lotId) }).expect(200);
    conformsTo(`/trace/${path}`, 'get', response.body);
    return response.body as Graph;
  };

  /** quickstart 독립 시험 — A-LOT1 120(반납 20)·A-LOT2 100 투입, P1·P2 각 100. 최종 마감은 하지 않는다. */
  async function scenario() {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const [a1, a2] = [await fx.materialLot('A'), await fx.materialLot('A')];
    await fx.issue(a1.lotId, 120, workOrderId, AT(0, 10));
    await fx.issue(a2.lotId, 100, workOrderId, AT(0, 20));
    await fx.consume(workOrderId, a1, 120, AT(1)).expect(201);
    await fx.consume(workOrderId, a2, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(3)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(4)).expect(201);
    await fx.returnLot(a1.lotId, 20).expect(201);
    return { workOrderId, p1: slots[0].lot_id, p2: slots[1].lot_id, a1, a2 };
  }

  it('Q4·US2-4·US2-5·FR-005 최종 마감 전 — W-02-14 P1 / W-02-13 A-LOT1 은 W/O 에서 멈춘다(NOT_FINALIZED, 그 아래 펼침·끝 표 몫 없음)', async () => {
    const s = await scenario();
    const wo = `W:${s.workOrderId}`;
    const backward = await tree('backward-tree', s.p1);
    expect(backward.nodes.find((node) => node.nodeKey === wo)?.workOrder).toMatchObject({ finalized: false, traceBlockedCode: 'NOT_FINALIZED' });
    expect(backward.edges.filter((edge) => edge.from === wo)).toEqual([]);
    expect(backward.endRows).toEqual([]);

    const forward = await tree('forward-tree', s.a1.lotId);
    expect(forward.nodes.find((node) => node.nodeKey === wo)?.workOrder).toMatchObject({ finalized: false, traceBlockedCode: 'NOT_FINALIZED' });
    expect(forward.edges.filter((edge) => edge.from === wo)).toEqual([]);
    expect(forward.endRows).toEqual([]);
    // 투입 기록(LOT → W/O)은 보인다 — 매칭 양은 아직 없다.
    expect(forward.edges.find((edge) => edge.kind === 'CONSUMED' && edge.to === wo)).toMatchObject({ materialQty: null, allocationMethodCode: null });

    // 엑셀 — 그 W/O 줄 비고에 「최종 마감 전」.
    const exported = await fx.http().post('/api/trace/backward-exports').set('Cookie', fx.cookie)
      .send({ plantId: Number(fx.wip.ids.plant), lotIds: [Number(s.p1)] }).buffer(true)
      .parse((response, done) => { const chunks: Buffer[] = []; response.on('data', (c: Buffer) => chunks.push(c)); response.on('end', () => done(null, Buffer.concat(chunks))); })
      .expect(200);
    const book = new Workbook();
    await book.xlsx.load(exported.body as ArrayBuffer);
    const notes: unknown[] = [];
    book.getWorksheet('LOT 계보')?.eachRow((row) => notes.push((row.values as unknown[]).slice(1)));
    expect(notes.some((row) => (row as unknown[]).includes('최종 마감 전'))).toBe(true);
  });

  it('Q6·SC-002 최종 마감 뒤 — P1 ← A-LOT1 100, P2 ← A-LOT2 100 을 두 추적이 따라간다(간선 materialQty·단위·방식, basis FINAL_CLOSE_ESTIMATE)', async () => {
    const s = await scenario();
    expect((await fx.finalize(s.workOrderId)).status).toBe(200);
    const wo = `W:${s.workOrderId}`;
    const backward = await tree('backward-tree', s.p1);
    expect(backward.nodes.find((node) => node.nodeKey === wo)?.workOrder).toMatchObject({ finalized: true, traceBlockedCode: null });
    expect(backward.edges.filter((edge) => edge.from === wo && edge.kind === 'CONSUMED')).toEqual([expect.objectContaining({
      to: `L:${s.a1.lotId}`, basis: 'FINAL_CLOSE_ESTIMATE', materialQty: 100, materialUomCode: 'EA', allocationMethodCode: 'FINAL_CLOSE_ISSUE_ORDER',
    })]);

    const forward = await tree('forward-tree', s.a1.lotId);
    expect(forward.edges.find((edge) => edge.kind === 'CONSUMED' && edge.to === wo)).toMatchObject({
      materialQty: 100, materialUomCode: 'EA', allocationMethodCode: 'FINAL_CLOSE_ISSUE_ORDER',
    });
    // A-LOT1 → P1 만(P2 는 A-LOT2 몫이다).
    expect(forward.edges.filter((edge) => edge.from === wo && edge.kind === 'PRODUCED').map((edge) => [edge.to, edge.basis]))
      .toEqual([[`L:${s.p1}`, 'FINAL_CLOSE_ESTIMATE']]);
  });

  it('Q18·SC-006 스캔 미사용 공정 — 투입 기록 없이도 출고 LOT → W/O → 생산 LOT 을 잇고 방식은 「출고 순서」', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    const b1 = await fx.materialLot('B');
    await fx.issue(b1.lotId, 100, workOrderId, AT(1));
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    const forward = await tree('forward-tree', b1.lotId);
    const wo = `W:${workOrderId}`;
    expect(forward.edges.find((edge) => edge.kind === 'CONSUMED' && edge.to === wo)).toMatchObject({
      basis: 'FINAL_CLOSE_ESTIMATE', materialQty: 100, allocationMethodCode: 'FINAL_CLOSE_ISSUE_ORDER',
    });
    expect(forward.edges.filter((edge) => edge.from === wo && edge.kind === 'PRODUCED').map((edge) => edge.to)).toEqual([`L:${slots[0].lot_id}`]);
  });

  it('G-4 반제품을 만든 W/O 가 최종 마감 전이면 「다음 공정 투입 전 · 남은 n」 끝 행이 없고, 최종 마감 뒤에는 선다', async () => {
    const op10 = await fx.released('abc1_10', 100, 1);
    const a = await fx.materialLot('A');
    await fx.consume(op10.workOrderId, a, 100, AT(1)).expect(201);
    await fx.result(op10.workOrderId, op10.slots[0].lot_id, 100, AT(2)).expect(201);
    const before = await tree('forward-tree', op10.slots[0].lot_id);
    expect(before.endRows).toEqual([]);
    expect((await fx.finalize(op10.workOrderId)).status).toBe(200);
    const after = await tree('forward-tree', op10.slots[0].lot_id);
    expect(after.endRows).toEqual([expect.objectContaining({ fate: 'WIP_PENDING', wipRemainingQty: 100 })]);
  });

  it('Q4 LOT 투입 자재·영향 생산 LOT 조회도 최종 마감 전 W/O 에서 멈추고, 최종 마감 뒤 매칭을 낸다', async () => {
    const s = await scenario();
    const inputs = (lotId: bigint) => fx.http().get(`/api/trace/lots/${lotId}/input-materials`).set('Cookie', fx.cookie);
    const affected = (lotId: bigint) => fx.http().get(`/api/trace/lots/${lotId}/affected-production-lots`).set('Cookie', fx.cookie);
    const blocked = await inputs(s.p1).expect(200);
    const pendingWorkOrders = [expect.objectContaining({ workOrderId: Number(s.workOrderId) })];
    expect(blocked.body).toEqual({ basis: 'FINAL_CLOSE_ESTIMATE', items: [], traceBlockedCode: 'NOT_FINALIZED', pendingWorkOrders });
    conformsTo('/trace/lots/{lotId}/input-materials', 'get', blocked.body);
    expect((await affected(s.a1.lotId).expect(200)).body.items).toEqual([]);
    expect((await fx.finalize(s.workOrderId)).status).toBe(200);
    const opened = (await inputs(s.p1).expect(200)).body;
    expect(opened.items.map((row: { lotId: number }) => row.lotId)).toEqual([Number(s.a1.lotId)]);
    expect(opened).not.toHaveProperty('traceBlockedCode');
    const hit = (await affected(s.a1.lotId).expect(200)).body;
    conformsTo('/trace/lots/{lotId}/affected-production-lots', 'get', hit);
    expect(hit).toMatchObject({
      basis: 'FINAL_CLOSE_ESTIMATE',
      items: [expect.objectContaining({ lotId: Number(s.p1), sourceLots: [{ lotId: Number(s.a1.lotId), lotNo: s.a1.lotNo }] })],
    });
  });

  it('Q18·US7-1·US7-2·I-8·SC-006 시리얼 투입 자재·자재 LOT → 시리얼 — 최종 마감 전 NOT_FINALIZED 빈 목록, 뒤에는 시리얼 생산 LOT 의 계보(피처 020)', async () => {
    const s = await scenario();
    const serialNo = `${fx.prefix}-${fx.run}-SN${fx.wip.next()}`;
    await prisma.serial_number.create({ data: { serial_no: serialNo, item_id: fx.wip.ids.itemX, lot_id: s.p2, status_code: 'REGISTERED', produced_at: new Date(AT(4)) } });
    const inputs = () => fx.http().get(`/api/trace/serial-numbers/${serialNo}/input-materials`).set('Cookie', fx.cookie).expect(200);
    const used = (lotId: bigint) => fx.http().get(`/api/trace/lots/${lotId}/used-serials`).set('Cookie', fx.cookie).expect(200);
    const pendingWorkOrders = [expect.objectContaining({ workOrderId: Number(s.workOrderId) })];
    expect((await inputs()).body).toEqual({ basis: 'FINAL_CLOSE_ESTIMATE', items: [], traceBlockedCode: 'NOT_FINALIZED', pendingWorkOrders });
    expect((await used(s.a2.lotId)).body).toMatchObject({ basis: 'FINAL_CLOSE_ESTIMATE', items: [], traceBlockedCode: 'NOT_FINALIZED' });

    expect((await fx.finalize(s.workOrderId)).status).toBe(200);
    // 매칭 P1 ← A-LOT1 100 · P2 ← A-LOT2 100 — 시리얼(P2)은 A-LOT2, A-LOT1 로 찾으면 시리얼이 없다.
    const after = await inputs();
    expect(after.body).toEqual({ basis: 'FINAL_CLOSE_ESTIMATE', items: [expect.objectContaining({ lotId: Number(s.a2.lotId) })], pendingWorkOrders: [] });
    const hit = await used(s.a2.lotId);
    expect(hit.body).toMatchObject({ basis: 'FINAL_CLOSE_ESTIMATE', page: { total: 1 }, items: [expect.objectContaining({ serialNo, lotId: Number(s.p2) })] });
    expect(hit.body).not.toHaveProperty('traceBlockedCode');
    expect((await used(s.a1.lotId)).body.page.total).toBe(0);
  });
});
