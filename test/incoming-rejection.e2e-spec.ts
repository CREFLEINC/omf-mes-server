/**
 * 「불합격 처리 이력」(사용자 결정 2026-12-25) — 수입검사에서 불합격한 건 하나가 한 줄이고, 처분 · 반품(반송) · 교환이 어디까지 갔는지를 본다.
 * 준비물의 `plant` 가 공급사에서 자재를 받는 공장, `otherPlant()` 가 그 자재를 넘겨받는 공장이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'INRJ';

describe('불합격 처리 이력 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, PREFIX);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  type Row = Record<string, unknown> & { nonconformanceId: number };
  const list = async (query: Record<string, unknown> = {}) =>
    (await fx.session(fx.http.get('/api/quality/incoming-rejections')).query({ itemId: Number(fx.ids.item), size: 100, ...query }).expect(200)).body as { items: Row[]; page: { total: number } };
  const rowOf = async (nonconformanceId: bigint | number): Promise<Row> => {
    const found = (await list()).items.find((row) => row.nonconformanceId === Number(nonconformanceId));
    if (found === undefined) throw new Error('목록에 없는 건');
    return found;
  };
  const transferIdOf = (response: { body: unknown }) => (response.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId;

  it('⭐ 공급사 입하 · 공장간 도착 · 돌아온 불량이 한 목록에 나온다', async () => {
    const far = await fx.otherPlant();
    const supplied = await fx.rejectedInDefectWarehouse(1);
    const moved = await fx.returnDecided(1);
    const returnId = transferIdOf(await fx.returnToSender(moved.decisionId, moved.arrival.lots));
    await fx.arrive(returnId);
    const home = await prisma.nonconformance.findFirstOrThrow({ where: { return_stock_transfer_id: BigInt(returnId) } });
    // 수입검사와 무관한 부적합은 이 목록에 없다.
    const unrelated = await prisma.nonconformance.create({
      data: { nonconformance_no: `${PREFIX}-NC-ETC`, item_id: fx.ids.item, severity_code: 'MAJOR', description: '공정 부적합', status_code: 'PENDING_DECISION', opened_at: new Date() },
    });

    expect(await rowOf(supplied.nonconformanceId)).toMatchObject({
      originCode: 'SUPPLIER', plantId: Number(fx.ids.plant), supplierId: Number(supplied.supplierId), inboundLotId: supplied.inboundLotId,
      fromPlantId: null, stockTransferId: null, itemId: Number(fx.ids.item), rejectedQty: 10,
    });
    expect(await rowOf(moved.nonconformanceId)).toMatchObject({
      originCode: 'TRANSFER', plantId: Number(far.plantId), fromPlantId: Number(fx.ids.plant), supplierId: null, inboundLotId: null, rejectedQty: 10,
    });
    expect((await rowOf(moved.nonconformanceId)).stockTransferId).not.toBe(returnId);
    expect(await rowOf(home.nonconformance_id)).toMatchObject({
      originCode: 'RETURNED', plantId: Number(fx.ids.plant), fromPlantId: Number(far.plantId), stockTransferId: returnId, supplierId: null, rejectedQty: 10,
    });
    expect((await list()).items.map((row) => row.nonconformanceId)).not.toContain(Number(unrelated.nonconformance_id));
  });

  it('공장 · 출처 · 공급사 · 기간으로 거르고, 전체 건수는 거른 결과를 센다', async () => {
    const far = await fx.otherPlant();
    const rejected = await fx.rejectedInDefectWarehouse(1);
    const moved = await fx.returnDecided(1);
    const idsOf = async (query: Record<string, unknown>) => (await list(query)).items.map((row) => row.nonconformanceId);
    const [mine, theirs] = [Number(rejected.nonconformanceId), Number(moved.nonconformanceId)];

    expect(await idsOf({ originCode: 'SUPPLIER' })).toEqual(expect.arrayContaining([mine]));
    expect(await idsOf({ originCode: 'SUPPLIER' })).not.toContain(theirs);
    expect(await idsOf({ originCode: 'TRANSFER' })).not.toContain(mine);
    expect(await idsOf({ plantId: Number(far.plantId) })).toContain(theirs);
    expect(await idsOf({ plantId: Number(far.plantId) })).not.toContain(mine);
    expect(await idsOf({ supplierId: Number(rejected.supplierId) })).toContain(mine);
    expect(await idsOf({ supplierId: Number(rejected.supplierId) })).not.toContain(theirs);
    const opened = (await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: rejected.nonconformanceId } })).opened_at;
    // 끝 경계는 «미만»이다.
    expect(await idsOf({ openedFrom: opened.toISOString(), openedTo: new Date(opened.getTime() + 1).toISOString() })).toContain(mine);
    expect(await idsOf({ openedFrom: new Date(opened.getTime() - 60_000).toISOString(), openedTo: opened.toISOString() })).not.toContain(mine);

    const paged = await list({ originCode: 'SUPPLIER', size: 1 });
    expect(paged.items).toHaveLength(1);
    expect(paged.page.total).toBe((await idsOf({ originCode: 'SUPPLIER' })).length);
  });
});
