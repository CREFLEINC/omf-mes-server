// 주간이 672 중 400 을 채우고 마감한 LOT 을 야간이 272 로 마저 채웠다(사용자 결정 2026-12-29) — LOT 을 만든 W/O 만 보면 야간 자재가 빠진다.
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { conformsTo } from './support/trace-tree-fixture';

const AT = (hour: number) => `2026-11-27T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Material = { lotId: bigint; itemId: bigint };
type Edge = { from: string; to: string; kind: string; qty: number | null; materialQty?: number | null };

describe('두 W/O 가 채운 생산 LOT 의 추적 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'TSL');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const get = async (path: string, template: string, query: Record<string, unknown> = {}) => {
    const { body } = await fx.http().get(`/api/trace/${path}`).set('Cookie', fx.cookie).query(query).expect(200);
    conformsTo(`/trace/${template}`, 'get', body);
    return body;
  };
  const tree = (path: 'forward-tree' | 'backward-tree', lotId: bigint) => get(path, path, { plantId: Number(fx.wip.ids.plant), lotId: Number(lotId) });
  const inputs = (lotId: bigint) => get(`lots/${lotId}/input-materials`, 'lots/{lotId}/input-materials');
  const affected = (lotId: bigint) => get(`lots/${lotId}/affected-production-lots`, 'lots/{lotId}/affected-production-lots');
  const edges = (body: { edges: Edge[] }, kind: string) => body.edges.filter((edge) => edge.kind === kind).map((edge) => [edge.from, edge.to, edge.materialQty ?? edge.qty]);

  async function workOrderOf(id: bigint): Promise<{ workOrderId: number; workOrderNo: string }> {
    const row = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: id }, select: { work_order_no: true } });
    return { workOrderId: Number(id), workOrderNo: row.work_order_no };
  }

  async function use(workOrderId: bigint, lot: Material, qty: number, hour: number) {
    await fx.issue(lot.lotId, qty, workOrderId, AT(hour));
    await fx.consume(workOrderId, lot, qty, AT(hour)).expect(201);
  }

  /** 주간 400(자재 a) → 마감 → 야간이 자재 b1 로 272 를 마저 채우고, 자재 b2 로 자기 LOT 을 채운다. */
  async function shared(a: Material, b1: Material) {
    const day = await fx.released('x_10', 672, 1);
    await use(day.workOrderId, a, 400, 1);
    await fx.result(day.workOrderId, day.slots[0].lot_id, 400, AT(2)).expect(201);
    expect((await fx.close(day.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const half = await tree('backward-tree', day.slots[0].lot_id);

    const night = await fx.released('x_10', 672, 1);
    const b2 = await fx.materialLot('A');
    await use(night.workOrderId, b1, 272, 10);
    await fx.result(night.workOrderId, day.slots[0].lot_id, 272, AT(11)).expect(201);
    await use(night.workOrderId, b2, 400, 12);
    await fx.result(night.workOrderId, night.slots[0].lot_id, 400, AT(13)).expect(201);
    return { half, day: day.workOrderId, night: night.workOrderId, lot: day.slots[0], own: night.slots[0], b2 };
  }

  it('역추적은 두 W/O 와 각각의 자재를 내고, 정추적은 야간 자재에서도 그 LOT 에 닿는다', async () => {
    const [a, b1] = [await fx.materialLot('A'), await fx.materialLot('A')];
    const s = await shared(a, b1);
    const [LOT, DAY, NIGHT] = [`L:${s.lot.lot_id}`, `W:${s.day}`, `W:${s.night}`];
    const nodeOf = (body: { nodes: { nodeKey: string }[] }, key: string) => body.nodes.find((node) => node.nodeKey === key);
    // 덜 찬 LOT 은 계획 672 가 아니라 담은 400 으로 보인다.
    expect(nodeOf(s.half, LOT)).toMatchObject({ qty: 400 });

    const { body: preview } = await fx.preview(s.night).expect(200);
    expect(preview.productionLots).toEqual([
      { lotId: Number(s.lot.lot_id), lotNo: s.lot.lot_no, producedQty: 272 }, { lotId: Number(s.own.lot_id), lotNo: s.own.lot_no, producedQty: 400 },
    ]);

    // 야간만 최종 마감 — 주간 자재가 아직 없다는 것을 함께 알린다.
    expect((await fx.finalize(s.night)).status).toBe(200);
    const partial = await tree('backward-tree', s.lot.lot_id);
    expect(edges(partial, 'PRODUCED_BY')).toEqual([[LOT, DAY, 400], [LOT, NIGHT, 272]]);
    expect(edges(partial, 'CONSUMED')).toEqual([[NIGHT, `L:${b1.lotId}`, 272]]);
    expect(nodeOf(partial, DAY)).toMatchObject({ workOrder: { traceBlockedCode: 'NOT_FINALIZED' } });
    expect(nodeOf(partial, NIGHT)).toMatchObject({ workOrder: { traceBlockedCode: null } });
    const [dayWo, nightWo] = await Promise.all([s.day, s.night].map((id) => workOrderOf(id)));
    expect(await inputs(s.lot.lot_id)).toMatchObject({
      items: [{ lotId: Number(b1.lotId), workOrders: [nightWo] }], traceBlockedCode: 'NOT_FINALIZED', pendingWorkOrders: [{ ...dayWo, statusCode: 'CLOSED' }],
    });

    expect((await fx.finalize(s.day)).status).toBe(200);
    const full = await tree('backward-tree', s.lot.lot_id);
    expect(edges(full, 'CONSUMED').sort()).toEqual([[DAY, `L:${a.lotId}`, 400], [NIGHT, `L:${b1.lotId}`, 272]].sort());
    expect(full.endRows.map((row: { lot: { lotId: number } }) => row.lot.lotId).sort()).toEqual([Number(a.lotId), Number(b1.lotId)].sort());
    const all = await inputs(s.lot.lot_id);
    expect(all.items.map((item: { lotId: number }) => item.lotId).sort()).toEqual([Number(a.lotId), Number(b1.lotId)].sort());
    expect(new Map(all.items.map((item: { lotId: number; workOrders: unknown }) => [item.lotId, item.workOrders]))).toEqual(new Map([[Number(a.lotId), [dayWo]], [Number(b1.lotId), [nightWo]]]));
    expect(all.pendingWorkOrders).toEqual([]);
    expect(Object.keys(all)).not.toContain('traceBlockedCode');
    // 야간 자기 LOT 에는 먼저 쓴 b1 이 섞이지 않는다.
    expect((await inputs(s.own.lot_id)).items.map((item: { lotId: number }) => item.lotId)).toEqual([Number(s.b2.lotId)]);

    const fromNight = await tree('forward-tree', b1.lotId);
    expect(edges(fromNight, 'CONSUMED')).toEqual([[`L:${b1.lotId}`, NIGHT, 272]]);
    expect(edges(fromNight, 'PRODUCED')).toEqual([[NIGHT, LOT, 272]]);
    expect(nodeOf(fromNight, LOT)).toMatchObject({ qty: 672 });
    expect(edges(await tree('forward-tree', a.lotId), 'PRODUCED')).toEqual([[DAY, LOT, 400]]);
    expect((await affected(b1.lotId)).items).toEqual([expect.objectContaining({ lotId: Number(s.lot.lot_id), workOrderId: Number(s.night) })]);
    expect((await affected(a.lotId)).items).toEqual([expect.objectContaining({ lotId: Number(s.lot.lot_id), workOrderId: Number(s.day) })]);
  });

  it('두 W/O 가 같은 자재로 채웠어도 영향 LOT·시리얼은 한 번씩만 나온다', async () => {
    const both = await fx.materialLot('A');
    const s = await shared(both, both);
    const serialNo = `${fx.prefix}-${fx.run}-SN`;
    await prisma.serial_number.create({ data: { serial_no: serialNo, lot_id: s.lot.lot_id, item_id: fx.wip.ids.itemX, status_code: 'NORMAL', produced_at: new Date(AT(11)) } });
    expect((await fx.finalize(s.day)).status).toBe(200);
    expect((await fx.finalize(s.night)).status).toBe(200);

    expect((await affected(both.lotId)).items).toEqual([expect.objectContaining({
      lotId: Number(s.lot.lot_id), workOrderId: Number(s.day), sourceLots: [expect.objectContaining({ lotId: Number(both.lotId) })],
    })]);
    expect((await get(`lots/${both.lotId}/used-serials`, 'lots/{lotId}/used-serials')).items).toEqual([expect.objectContaining({ serialNo })]);
    const ofSerial = await fx.http().get(`/api/trace/serial-numbers/${serialNo}/input-materials`).set('Cookie', fx.cookie).expect(200);
    expect(ofSerial.body.items).toEqual([
      expect.objectContaining({ lotId: Number(both.lotId), workOrders: await Promise.all([s.day, s.night].map((id) => workOrderOf(id))) }),
    ]);
  });
});
