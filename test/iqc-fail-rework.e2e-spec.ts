/**
 * 수입검사 불합격 → 재작업 처분 → 재검사 합격 뒤, 불량창고에 넣어 둔 자재를 일반 창고로 되돌린다(사용자 결정 2026-12-25).
 * 재검 합격이 LOT 을 정상으로 올리고 보류를 닫지만 재고는 불량창고에 불량으로 남는다 — 꺼내는 길이 재고 재등록이다(12-25 점검 6).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'IQRW';

describe('IQC 불합격 뒤 재작업 — 재검 합격분 재등록 (e2e)', () => {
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

  /** 불합격 LOT 하나를 불량창고에 넣고 재작업 처분한다. */
  async function reworkInDefectWarehouse() {
    const rejected = await fx.rejected(1);
    const [lot] = rejected.lots;
    await fx.putaway(lot.lotId, fx.ids.defectLocation);
    const decisionId = (await fx.decide(rejected.nonconformanceId, 'REWORK', 10)).body.dispositionDecisionId as number;
    return { rejected, lot, decisionId };
  }

  const decisions = async (query: string): Promise<number[]> => {
    const response = await fx.session(fx.http.get(`/api/quality/disposition-decisions?itemId=${String(fx.ids.item)}&size=200&${query}`)).expect(200);
    return (response.body.items as { dispositionDecisionId: number }[]).map((row) => row.dispositionDecisionId);
  };

  it('⭐ 재검 합격 뒤 재작업 처분으로 재등록 — 불량창고 재고가 일반 창고로 정상·가용으로 가고, 나눠 옮겨도 된다', async () => {
    const { rejected, lot, decisionId } = await reworkInDefectWarehouse();
    await fx.judge(rejected, 'ACCEPTED', true);
    expect(await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) } })).toMatchObject({ status_code: 'NORMAL' });
    expect(await prisma.lot_hold.count({ where: { lot_id: BigInt(lot.lotId), released_at: null } })).toBe(0);
    expect(await fx.stockOf(lot.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
    expect(await decisions('reinstatable=true')).toContain(decisionId);
    expect(await decisions('actionPending=true')).toContain(decisionId);

    const first = await fx.reinstate(lot.lotId, decisionId, 4);
    expect(first.body).toMatchObject({ lotStatusCode: 'NORMAL', releasedLotHoldId: null, reinstatedQty: 4 });
    expect((await fx.stockOf(lot.lotId)).sort()).toEqual([['defect', 'DEFECTIVE', 6], ['normal', 'NORMAL', 4]]);
    await fx.reinstate(lot.lotId, decisionId, 7, 400);

    await fx.reinstate(lot.lotId, decisionId, 6);
    expect(await fx.stockOf(lot.lotId)).toEqual([['normal', 'NORMAL', 10]]);
    // 옮길 것이 없으면 재등록 대상 · 처리 대기에서 빠진다.
    expect(await decisions('reinstatable=true')).not.toContain(decisionId);
    expect(await decisions('actionPending=true')).not.toContain(decisionId);
    const transfer = await prisma.stock_transfer.findFirstOrThrow({ where: { disposition_decision_id: BigInt(decisionId) }, orderBy: { stock_transfer_id: 'desc' } });
    expect(transfer).toMatchObject({ transfer_type_code: 'DEFECT_RETURN', status_code: 'POSTED' });
  });

  it('⭐ 재검 합격 전에는 409 DISPOSITION_NOT_REINSTATABLE — 재고는 그대로이고 재등록 대상에 없다. 재검 불합격이어도 같다', async () => {
    const { rejected, lot, decisionId } = await reworkInDefectWarehouse();
    const before = await fx.reinstate(lot.lotId, decisionId, 10, 409);
    expect(before.body).toMatchObject({ code: 'DISPOSITION_NOT_REINSTATABLE', message: '재작업한 LOT 은 재검사에 합격한 뒤에 재등록할 수 있습니다.' });
    expect(await decisions('reinstatable=true')).not.toContain(decisionId);
    expect(await decisions('actionPending=true')).not.toContain(decisionId);

    await fx.judge(rejected, 'REJECTED', true);
    await fx.reinstate(lot.lotId, decisionId, 10, 409);
    expect(await fx.stockOf(lot.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
  });

  it('재작업 재등록은 보류를 고르지 않는다(400) · 창고에 넣기 전에 재작업한 LOT 은 재등록 대상이 아니다', async () => {
    const { rejected, lot, decisionId } = await reworkInDefectWarehouse();
    await fx.judge(rejected, 'ACCEPTED', true);
    const current = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) } });
    const hold = await prisma.lot_hold.findFirstOrThrow({ where: { lot_id: BigInt(lot.lotId) } });
    const withHold: request.Response = await fx.session(fx.http.post('/api/logistics/stock-reinstatements')).send({
      dispositionDecisionId: decisionId, lot: { lotId: lot.lotId, versionNo: current.version_no }, lotHoldId: Number(hold.lot_hold_id), releaseReasonCode: 'RETEST_PASS',
      toWarehouseId: Number(fx.ids.normal), toLocationId: Number(fx.ids.normalLocation), qty: 10, uomId: Number(fx.ids.ea), businessDate: '2026-12-25', occurredAt: new Date().toISOString(),
    }).expect(400);
    expect((withHold.body.errors as { field: string }[]).map((error) => error.field)).toEqual(['lotHoldId']);

    const atDock = await fx.rejected(1);
    const dockDecision = (await fx.decide(atDock.nonconformanceId, 'REWORK', 10)).body.dispositionDecisionId as number;
    await fx.judge(atDock, 'ACCEPTED', true);
    expect(await decisions('reinstatable=true')).not.toContain(dockDecision);
    expect(await decisions('actionPending=true')).not.toContain(dockDecision);
  });

  describe('불량으로 입고한 재고의 재고 이동(12-25 점검 10)', () => {
    const move = (lotId: number, to: { warehouseId: bigint; locationId: bigint }) =>
      fx.session(fx.http.post('/api/logistics/stock-transfers')).set('X-Worker-No', `${PREFIX}-W1`).send({
        transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(fx.ids.unit), toBusinessUnitId: Number(fx.ids.unit),
        fromWarehouseId: Number(fx.ids.defect), toWarehouseId: Number(to.warehouseId), businessDate: fx.day, occurredAt: new Date().toISOString(),
        lines: [{ itemId: Number(fx.ids.item), lotId, requestedQty: 10, uomId: Number(fx.ids.ea), fromLocationId: Number(fx.ids.defectLocation), toLocationId: Number(to.locationId) }],
      });
    const normal = () => ({ warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation });

    it('⭐ 일반 창고로 옮기면 409 DEFECTIVE_STOCK_STAYS 이고 재고는 그대로다 — 재검 합격으로 LOT 이 정상이 된 뒤에도 같다', async () => {
      const { rejected, lot } = await reworkInDefectWarehouse();
      const refused: request.Response = await move(lot.lotId, normal()).expect(409);
      expect(refused.body.code).toBe('DEFECTIVE_STOCK_STAYS');

      await fx.judge(rejected, 'ACCEPTED', true);
      await move(lot.lotId, normal()).expect(409);
      expect(await fx.stockOf(lot.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
      expect(await prisma.stock_transfer.count({ where: { from_warehouse_id: fx.ids.defect, transfer_type_code: 'NORMAL' } })).toBe(0);
    });

    it('다른 불량창고로 옮기는 것은 된다', async () => {
      const { lot } = await reworkInDefectWarehouse();
      const other = await prisma.warehouse.create({
        data: { plant_id: fx.ids.plant, business_unit_id: fx.ids.unit, warehouse_code: `${PREFIX}-WHD2`, warehouse_name: '불량창고 2', warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION', is_defect: true },
      });
      const place = await prisma.location.create({ data: { warehouse_id: other.warehouse_id, location_code: `${PREFIX}-D2`, location_name: 'D2' } });
      await move(lot.lotId, { warehouseId: other.warehouse_id, locationId: place.location_id }).expect(201);
      const [balance] = await prisma.inventory_balance.findMany({ where: { lot_id: BigInt(lot.lotId), on_hand_qty: { gt: 0 } } });
      expect(balance).toMatchObject({ warehouse_id: other.warehouse_id, quality_status_code: 'DEFECTIVE', inventory_status_code: 'IN_TRANSIT' });
    });
  });
});
