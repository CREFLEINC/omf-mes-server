/**
 * 자재별 재고 목록(W-01-07 · 고객사 구매·자재팀 요청 2026-12-25 · 사용자 승인). 잔액 조회는 잔액 행이 없는 품목을 내지 않는다 —
 * 이 목록은 자재에서 출발해 재고가 한 번도 없던 자재도 0 으로 싣는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `MST${randomUUID().slice(0, 6)}`;
const code = (key: string): string => `${PREFIX}-${key}`;
const USED_AT = '2026-12-20T03:00:00.000Z';

type Place = { warehouseId: bigint; locationId: bigint };
interface Row { itemCode: string; [field: string]: unknown }
interface Listing { items: Row[]; page: { total: number }; counts: Record<string, number>; producibleQty: number | null }

describe('자재별 재고 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let plantA: bigint;
  let plantB: bigint;
  let mat: Place;
  let prod: Place;
  let matB: Place;
  const item: Record<string, bigint> = {};
  const uom: Record<string, bigint> = {};
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: code('R') } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-01-07' } });
    for (const row of await prisma.uom.findMany({ where: { uom_code: { in: ['KG', 'GR', 'BOX'] } } })) uom[row.uom_code] = row.uom_id;

    plantA = await fx.plant('A');
    plantB = await fx.plant('B');
    mat = await fx.warehouse(plantA, 'A-MAT', 'MATERIAL');
    prod = await fx.warehouse(plantA, 'A-PROD', 'PRODUCTION');
    matB = await fx.warehouse(plantB, 'B-MAT', 'MATERIAL');

    Object.assign(item, fx.items, { FG: fx.ids.fg });
    const create = async (key: string, type: string, baseUomId = fx.ids.uom, spec: string | null = null): Promise<void> => {
      item[key] = (await prisma.item.create({
        data: { item_code: code(key), item_name: `자재 ${key}`, item_type_code: type, base_uom_id: baseUomId, fifo_policy_code: 'FIFO', erp_spec: spec },
      })).item_id;
    };
    await create('KG', 'RAW_MATERIAL', uom.KG);
    await create('SF', 'SEMI_FINISHED', fx.ids.uom, 'SPEC-77 반제품');
    await create('MD', 'MERCHANDISE');
    await create('FGB', 'FINISHED');
    // A 공장 기본 BOM: X · Y · KG — W·SF 는 BOM 에 없다. B 공장 기본 BOM: Z.
    // 준비 도우미가 만든 BOM(구성품 X·Y·Z·W·V)은 A 공장의 기본이 아닌 옛 Rev 로 둔다.
    await prisma.bom.update({ where: { bom_id: fx.ids.bom }, data: { plant_id: plantA } });
    await bom(plantA, item.FG, ['X', 'Y', 'KG']);
    await bom(plantB, item.FGB, ['Z']);

    await stock('X', mat, 10);
    await stock('X', mat, 4, { held: true });
    await stock('X', mat, 2, { quality: 'DEFECTIVE' });
    await stock('X', mat, 1, { judged: 'DEFECTIVE' });
    await stock('X', prod, 7);
    await stock('X', prod, 3, { status: 'IN_TRANSIT' });
    await stock('W', prod, 0, { usedAt: USED_AT });
    await stock('SF', prod, 3, { status: 'IN_TRANSIT' });
    await stock('MD', mat, 5);
    await stock('FG', mat, 5);
    await stock('Z', matB, 9);

    const supplier = (await prisma.partner.create({ data: { partner_code: code('SUP'), partner_name: '자재 공급사' } })).partner_id;
    await purchaseOrder(plantA, supplier, 'CONFIRMED', [
      { key: 'X', ordered: 100, received: 40 },
      { key: 'X', ordered: 50, received: 50 },
      { key: 'X', ordered: 30, cancelled: true },
      { key: 'KG', ordered: 5000, uomId: uom.GR },
      { key: 'Y', ordered: 3, uomId: uom.BOX },
    ]);
    await purchaseOrder(plantA, supplier, 'CLOSED', [{ key: 'X', ordered: 20 }]);
    await purchaseOrder(plantB, supplier, 'CONFIRMED', [{ key: 'X', ordered: 999 }]);
  }, 120_000);

  afterAll(async () => {
    await prisma.purchase_order_line.deleteMany({ where: { purchase_order: { purchase_order_no: { startsWith: PREFIX } } } });
    await prisma.purchase_order.deleteMany({ where: { purchase_order_no: { startsWith: PREFIX } } });
    await prisma.partner.deleteMany({ where: { partner_code: { startsWith: PREFIX } } });
    await prisma.lot_hold.deleteMany({ where: { lot: { lot_no: { startsWith: PREFIX } } } });
    await fx.cleanup();
    await app.close();
  });

  async function bom(plantId: bigint, parentItemId: bigint, components: string[]): Promise<void> {
    const created = await prisma.bom.create({
      data: {
        parent_item_id: parentItemId, plant_id: plantId, bom_code: code(`BOM-${plantId}`), bom_version: 1, status_code: 'CONFIRMED', is_default: true,
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: fx.ids.uom,
      },
    });
    await prisma.bom_component.createMany({
      data: components.map((key, index) => ({
        bom_id: created.bom_id, component_item_id: item[key], required_qty: 1, uom_id: key === 'KG' ? uom.KG : fx.ids.uom, sequence_no: index + 1,
      })),
    });
  }

  async function stock(key: string, at: Place, qty: number, as: { held?: boolean; quality?: string; judged?: string; status?: string; usedAt?: string } = {}): Promise<void> {
    const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: at.warehouseId } });
    const lot = await prisma.lot.create({
      data: {
        lot_no: code(`ML${++seq}`), item_id: item[key], lot_type_code: 'MATERIAL', plant_id: warehouse.plant_id, initial_qty: qty || 1,
        uom_id: fx.ids.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: as.judged ?? 'NORMAL',
      },
    });
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: warehouse.plant_id, warehouse_id: at.warehouseId,
        location_id: at.locationId, item_id: item[key], lot_id: lot.lot_id, quality_status_code: as.quality ?? 'NORMAL',
        inventory_status_code: as.status ?? 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: qty, uom_id: fx.ids.uom,
        last_transaction_at: as.usedAt ?? null,
      },
    });
    if (as.held) {
      await prisma.lot_hold.create({ data: { lot_id: lot.lot_id, held_by: fx.ids.user, reason_code: 'QUALITY', status_code: 'HELD', held_at: new Date() } });
    }
  }

  async function purchaseOrder(
    plantId: bigint, supplierId: bigint, statusCode: string,
    lines: { key: string; ordered: number; received?: number; cancelled?: boolean; uomId?: bigint }[],
  ): Promise<void> {
    const order = await prisma.purchase_order.create({
      data: {
        purchase_order_no: code(`PO${++seq}`), supplier_id: supplierId, business_unit_id: fx.ids.unit, plant_id: plantId,
        order_date: new Date('2026-12-01T00:00:00.000Z'), status_code: statusCode,
      },
    });
    await prisma.purchase_order_line.createMany({
      data: lines.map((line, index) => ({
        purchase_order_id: order.purchase_order_id, line_no: index + 1, item_id: item[line.key], uom_id: line.uomId ?? fx.ids.uom,
        ordered_qty: line.ordered, received_qty: line.received ?? 0, cancelled_at: line.cancelled ? new Date() : null,
      })),
    });
  }

  const list = async (query: string): Promise<Listing> =>
    (await request(app.getHttpServer()).get(`/api/inventory/material-stocks?${query}`).set('Cookie', fx.cookie).expect(200)).body as Listing;
  const codes = (listing: Listing): string[] => listing.items.map((row) => row.itemCode);
  const rowOf = (listing: Listing, key: string): Row => listing.items.find((row) => row.itemCode === code(key)) as Row;

  it('잔액 행이 한 번도 없던 BOM 자재를 수량 0 · 재고 없음으로 싣는다', async () => {
    const listing = await list(`plantId=${plantA}`);

    expect(rowOf(listing, 'Y')).toMatchObject({
      itemId: Number(item.Y), itemTypeCode: 'RAW_MATERIAL', uomId: Number(fx.ids.uom), onHandQty: 0, availableQty: 0, blockedQty: 0,
      inTransitQty: 0, lastTransactionAt: null, status: 'NONE', requiredQty: null, shortageQty: null, producibleQty: null,
    });
    expect(contractValidator('logistics-01자재창고.json', 'GET /inventory/material-stocks')(listing)).toBe(true);
  });

  it('BOM 에 없어도 잔액 행이 있는 자재는 싣고, 자재가 아닌 유형과 다른 공장의 BOM · 재고는 뺀다', async () => {
    // W 는 잔액 0 인 행만 있고 SF 는 BOM 에 없는 반제품이다. MD(상품)·FG(완제품)는 재고가 있어도 빠진다.
    // Z 는 B 공장 것이고 V 는 기본이 아닌 BOM 에만 있어 빠진다.
    expect(codes(await list(`plantId=${plantA}`))).toEqual(['KG', 'SF', 'W', 'X', 'Y'].map(code));
    expect(codes(await list(`plantId=${plantB}`))).toEqual([code('Z')]);
  });

  it('다 써서 수량 0 인 잔액만 남은 자재도 마지막 수불 시각과 함께 싣는다', async () => {
    expect(rowOf(await list(`plantId=${plantA}`), 'W')).toMatchObject({ onHandQty: 0, availableQty: 0, status: 'NONE', lastTransactionAt: USED_AT });
  });

  it('수량은 같은 조건의 잔액 조회와 같다 — 불량 줄 · 불량 판정 LOT · LOT 보류는 가용에서 빠지고 이동 중은 보유에 넣지 않는다', async () => {
    const stockOf = rowOf(await list(`plantId=${plantA}`), 'X');
    const balances = (await request(app.getHttpServer())
      .get(`/api/inventory/balances?plantId=${plantA}&itemId=${item.X}&groupBy=ITEM`).set('Cookie', fx.cookie).expect(200)).body.items as Row[];

    expect(stockOf).toMatchObject({ onHandQty: 24, availableQty: 17, blockedQty: 7, inTransitQty: 3 });
    expect(balances).toHaveLength(1);
    for (const field of ['onHandQty', 'availableQty', 'reservedQty', 'pickedQty', 'blockedQty', 'inTransitQty']) {
      expect(stockOf[field]).toBe(balances[0][field]);
    }
  });

  it('창고를 주면 수량은 그 창고 것만이고, 그 창고에 잔액 행이 없는 BOM 밖 자재는 빠진다 — 입고 예정은 공장 전체다', async () => {
    expect(rowOf(await list(`plantId=${plantA}&warehouseId=${prod.warehouseId}`), 'X')).toMatchObject({
      onHandQty: 7, availableQty: 7, inTransitQty: 3, openPurchaseQty: 60,
    });
    const material = await list(`plantId=${plantA}&warehouseId=${mat.warehouseId}`);
    expect(codes(material)).toEqual(['KG', 'X', 'Y'].map(code));
    expect(rowOf(material, 'X')).toMatchObject({ onHandQty: 17, availableQty: 10, blockedQty: 7, inTransitQty: 0 });
  });

  it('입고 예정은 남은 발주 라인의 남은 수량 합이다 — 다 받은 라인 · 취소 라인 · 끝난 발주 · 다른 공장 발주는 뺀다', async () => {
    const listing = await list(`plantId=${plantA}`);

    expect(rowOf(listing, 'X').openPurchaseQty).toBe(60);
    expect(rowOf(listing, 'W').openPurchaseQty).toBe(0);
    // 발주 5,000 GR → 재고 단위 5 KG. BOX 는 재고 단위로 바꿀 수 없어 셀 수 없다.
    expect(rowOf(listing, 'KG').openPurchaseQty).toBe(5);
    expect(rowOf(listing, 'Y').openPurchaseQty).toBeNull();
  });

  it('보유가 0 이어도 이동 중이 있으면 재고 없음이 아니다', async () => {
    expect(rowOf(await list(`plantId=${plantA}`), 'SF')).toMatchObject({ onHandQty: 0, inTransitQty: 3, status: 'ENOUGH' });
  });

  it('상태로 거르면 목록만 줄고 건수는 그대로다 — 검색은 건수까지 줄이고 규격으로도 찾는다', async () => {
    const none = await list(`plantId=${plantA}&status=NONE`);
    expect(codes(none)).toEqual(['KG', 'W', 'Y'].map(code));
    expect(none.page.total).toBe(3);
    expect(none.counts).toEqual({ all: 5, none: 3, short: 0, enough: 2, notRequired: 0, requestShort: 0, incoming: 3 });

    const searched = await list(`plantId=${plantA}&q=spec-77`);
    expect(codes(searched)).toEqual([code('SF')]);
    expect(searched.counts).toEqual({ all: 1, none: 0, short: 0, enough: 1, notRequired: 0, requestShort: 0, incoming: 0 });
  });

  it('품목 유형으로 거르면 목록 · page.total · 건수가 같이 줄어든다 — 여럿은 쉼표로 보내고, 상태 조건과 함께 써도 건수는 상태를 빼고 센다', async () => {
    const semi = await list(`plantId=${plantA}&itemTypeCode=SEMI_FINISHED`);
    expect(codes(semi)).toEqual([code('SF')]);
    expect(semi.page.total).toBe(1);
    expect(semi.counts).toEqual({ all: 1, none: 0, short: 0, enough: 1, notRequired: 0, requestShort: 0, incoming: 0 });

    const raw = await list(`plantId=${plantA}&itemTypeCode=RAW_MATERIAL,SUBSIDIARY_MATERIAL&status=NONE`);
    expect(codes(raw)).toEqual(['KG', 'W', 'Y'].map(code));
    expect(raw.counts).toMatchObject({ all: 4, none: 3, enough: 1 });
    // 대상 자재 안에서 거른다 — 재고가 있는 상품(MD)은 유형을 보내도 나오지 않는다. 빈 값은 거르지 않는다.
    expect((await list(`plantId=${plantA}&itemTypeCode=MERCHANDISE`)).counts.all).toBe(0);
    expect((await list(`plantId=${plantA}&itemTypeCode=`)).counts.all).toBe(5);
  });

  describe('창고 POP 단말 — 재고 조회(P-06-02 · omf-mes-client#2758 · 사용자 결정 2026-12-25)', () => {
    const tokens: Record<string, string> = {};
    const asTerminal = (key: string, query: string) =>
      request(app.getHttpServer()).get(`/api/inventory/material-stocks?${query}`).set('Authorization', `Bearer ${tokens[key]}`);

    beforeAll(async () => {
      for (const [key, type, warehouseId] of [['POP-WH', 'POP', mat.warehouseId], ['POP-LINE', 'POP', null], ['PDA', 'MOBILE', mat.warehouseId]] as const) {
        const terminal = await prisma.terminal.create({
          data: { terminal_code: code(key), plant_id: plantA, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouseId },
        });
        tokens[key] = app.get(JwtService).sign({
          sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plantA),
        });
      }
    });

    afterAll(async () => {
      await prisma.terminal.deleteMany({ where: { terminal_code: { startsWith: PREFIX } } });
    });

    it('창고 POP 은 보낸 공장과 상관없이 단말 공장의 자재를 읽고, 같은 공장의 다른 창고도 읽는다', async () => {
      // B 공장을 보내도 A 공장(단말 공장) 목록이다 — B 의 Z 는 없다.
      expect(codes((await asTerminal('POP-WH', `plantId=${plantB}`).expect(200)).body as Listing)).toEqual(['KG', 'SF', 'W', 'X', 'Y'].map(code));
      const other = (await asTerminal('POP-WH', `plantId=${plantA}&warehouseId=${prod.warehouseId}`).expect(200)).body as Listing;
      expect(rowOf(other, 'X')).toMatchObject({ onHandQty: 7, availableQty: 7 });
    });

    it('다른 공장의 창고 · 창고 없는 POP · PDA 는 401 이다', async () => {
      await asTerminal('POP-WH', `plantId=${plantA}&warehouseId=${matB.warehouseId}`).expect(401);
      await asTerminal('POP-LINE', `plantId=${plantA}`).expect(401);
      await asTerminal('PDA', `plantId=${plantA}`).expect(401);
    });
  });

  describe('출고 요청에서 아직 집지 않은 양(omf-mes-client#2758 · 사용자 결정 2026-12-25)', () => {
    let lineX: bigint;
    const inMat = (): string => `plantId=${plantA}&warehouseId=${mat.warehouseId}`;
    const unpicked = async (query: string, key: string): Promise<unknown> => rowOf(await list(query), key).unpickedRequestQty;

    /** 출고 요청 한 건 — 줄 하나. W/O 를 주면 W/O 출고 요청이고, 없으면 창고 보충 요청이다. */
    const requested = async (
      key: string, from: Place, qty: number, as: { status?: string; closed?: boolean; workOrderId?: bigint } = {},
    ): Promise<bigint> => {
      const created = await prisma.material_issue_request.create({
        data: {
          issue_request_no: code(`MIR${++seq}`), status_code: as.status ?? 'REGISTERED',
          ...(as.workOrderId === undefined
            ? { request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT' }
            : { request_type_code: 'WORK_ORDER', work_order_id: as.workOrderId }),
          source_warehouse_id: from.warehouseId, destination_location_id: (from === mat ? prod : mat).locationId, closed_at: as.closed === true ? new Date() : null,
          material_issue_request_line: { create: [{ line_no: 1, item_id: item[key], requested_qty: qty, uom_id: fx.ids.uom }] },
        },
        include: { material_issue_request_line: true },
      });
      return created.material_issue_request_line[0].material_issue_request_line_id;
    };

    const picked = async (requestLineId: bigint, key: string, qty: number): Promise<bigint> => {
      const balance = await prisma.inventory_balance.findFirstOrThrow({ where: { warehouse_id: mat.warehouseId, item_id: item[key], lot_id: { not: null } } });
      const order = await prisma.picking_order.create({
        data: {
          picking_order_no: code(`PK${++seq}`), picking_type_code: 'MATERIAL', source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: 1,
          warehouse_id: mat.warehouseId, status_code: 'REGISTERED',
          picking_line: { create: [{
            line_no: 1, item_id: item[key], lot_id: balance.lot_id as bigint, location_id: mat.locationId, planned_qty: qty, picked_qty: qty,
            uom_id: fx.ids.uom, status_code: 'PICKED', material_issue_request_line_id: requestLineId,
          }] },
        },
      });
      return order.picking_order_id;
    };

    beforeAll(async () => {
      lineX = await requested('X', mat, 8);
      const workOrderId = await fx.workOrder({ plantKey: 'A', lineId: await fx.line('A', 'L1', null), operation: 'X20', productionDate: '2026-12-29' });
      await requested('X', prod, 40, { workOrderId });
      await requested('X', prod, 2);
      await requested('X', matB, 500);
      // 재고가 한 번도 없던 자재의 대기 요청 — 집을 것이 없어 피킹 줄이 안 만들어진다.
      await requested('Y', mat, 12, { status: 'WAITING' });
      await requested('KG', mat, 100, { status: 'CANCELLED' });
      await requested('KG', mat, 200, { closed: true });
    });

    afterAll(async () => {
      await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: { issue_request_no: { startsWith: PREFIX } } } });
      await prisma.material_issue_request.deleteMany({ where: { issue_request_no: { startsWith: PREFIX } } });
    });

    it('요청에서 집지 않은 양이 품목 줄에 실리고 집으면 그만큼 준다', async () => {
      expect(await unpicked(inMat(), 'X')).toBe(8);
      const order = await picked(lineX, 'X', 3);
      try {
        expect(await unpicked(inMat(), 'X')).toBe(5);
        // 취소한 피킹 지시서가 집은 양은 되돌아온다.
        await prisma.picking_order.update({ where: { picking_order_id: order }, data: { status_code: 'CANCELLED' } });
        expect(await unpicked(inMat(), 'X')).toBe(8);
      } finally {
        await prisma.picking_line.deleteMany({ where: { picking_order_id: order } });
        await prisma.picking_order.delete({ where: { picking_order_id: order } });
      }
    });

    it('재고가 없어 피킹 줄이 안 만들어진 대기 요청의 수량도 들어간다', async () => {
      expect(rowOf(await list(inMat()), 'Y')).toMatchObject({ onHandQty: 0, availableQty: 0, unpickedRequestQty: 12 });
    });

    it('취소 · 마감된 요청과 다른 창고에서 나가는 요청은 들어가지 않는다', async () => {
      expect(await unpicked(inMat(), 'KG')).toBe(0);
    });

    it('창고를 주면 그 창고에서 나가는 W/O 요청과 창고 보충 요청을 모두 더한다', async () => {
      expect(await unpicked(`plantId=${plantA}&warehouseId=${prod.warehouseId}`, 'X')).toBe(42);
    });

    it('창고를 안 주면 공장 전체의 W/O 요청만이다 — 창고 보충을 더하면 같은 자재를 두 번 센다', async () => {
      const listing = await list(`plantId=${plantA}`);
      expect(rowOf(listing, 'X').unpickedRequestQty).toBe(40);
      // Y 는 보충 요청 12 뿐이다.
      expect(rowOf(listing, 'Y').unpickedRequestQty).toBe(0);
      const balances = (await request(app.getHttpServer())
        .get(`/api/inventory/balances?plantId=${plantA}&itemId=${item.X}`).set('Cookie', fx.cookie).expect(200)).body.items as Row[];
      expect(balances.map((row) => row.unpickedRequestQty)).toEqual([40]);
    });

    it('재고 관리 권한만으로 출고 예정 재고를 읽고, 그 요청 합이 목록의 값과 같다(omf-mes-client#3069)', async () => {
      const user = await prisma.app_user.create({ data: { login_id: code('STOCK'), user_name: '재고 관리', status_code: 'EMPLOYED' } });
      const role = await prisma.role.create({ data: { role_code: code('STOCK'), role_name: '재고 관리' } });
      await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-01-07' } });
      await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      const cookie = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
      const requestSum = async (scope: string): Promise<number> => {
        const { items } = (await request(app.getHttpServer())
          .get(`/api/logistics/material-issue-requests/planned-stock?plantId=${plantA}&itemId=${item.X}&${scope}`).set('Cookie', cookie).expect(200))
          .body as { items: { requests: { plannedQty: number }[] }[] };
        return items.flatMap((row) => row.requests).reduce((sum, row) => sum + row.plannedQty, 0);
      };

      expect(await requestSum('requestTypeCode=WORK_ORDER')).toBe(await unpicked(`plantId=${plantA}`, 'X'));
      expect(await requestSum(`sourceWarehouseId=${prod.warehouseId}`)).toBe(await unpicked(`plantId=${plantA}&warehouseId=${prod.warehouseId}`, 'X'));
    });

    it('요청 후 잔량으로 정렬하면 오름차순은 가장 모자란 자재가, 방향이 없으면 가장 많이 남는 자재가 먼저다', async () => {
      // 자재 창고의 가용 − 요청: Y 0 − 12, KG 0 − 0, X 10 − 8.
      expect(codes(await list(`${inMat()}&sort=afterRequestQty,asc`))).toEqual(['Y', 'KG', 'X'].map(code));
      expect(codes(await list(`${inMat()}&sort=afterRequestQty`))).toEqual(['X', 'KG', 'Y'].map(code));
    });

    it('requestShort 는 안 집은 양이 가용보다 큰 품목 수, incoming 은 입고 예정이 있는 품목 수다 — 상태로 걸러도 그대로다', async () => {
      // 자재 창고: X 는 가용 10 ≥ 8, Y 는 가용 0 < 12. 입고 예정은 X · KG 와 셀 수 없는 Y.
      expect((await list(`${inMat()}&status=ENOUGH`)).counts).toMatchObject({ all: 3, requestShort: 1, incoming: 3 });
      // 공장 전체: X 가용 17 < 40 만 든다 — Y 는 보충 요청뿐이다.
      expect((await list(`plantId=${plantA}`)).counts).toMatchObject({ all: 5, requestShort: 1, incoming: 3 });
      expect(contractValidator('logistics-01자재창고.json', 'GET /inventory/material-stocks')(await list(inMat()))).toBe(true);
    });

    it('재고 잔액의 품목 줄에 같은 값이 실리고 LOT 줄에는 비어 있다 — 재고 없는 줄에도 실린다', async () => {
      const balances = async (query: string): Promise<Row[]> =>
        (await request(app.getHttpServer()).get(`/api/inventory/balances?${inMat()}&${query}`).set('Cookie', fx.cookie).expect(200)).body.items as Row[];

      expect((await balances(`itemId=${item.X}`)).map((row) => row.unpickedRequestQty)).toEqual([8]);
      expect((await balances(`itemId=${item.X}&groupBy=LOT`)).map((row) => row.unpickedRequestQty)).toEqual([null, null, null, null]);
      const blank = (await balances('includeUnstocked=true')).find((row) => row.itemCode === code('Y')) as Row;
      expect(blank).toMatchObject({ unstocked: true, unpickedRequestQty: 12 });
    });
  });

  it('수량으로 정렬하면 큰 것부터이고, 값을 셀 수 없는 줄은 방향과 상관없이 맨 뒤다', async () => {
    expect(codes(await list(`plantId=${plantA}&sort=onHandQty`))[0]).toBe(code('X'));
    expect(codes(await list(`plantId=${plantA}&sort=openPurchaseQty,asc`))).toEqual(['SF', 'W', 'KG', 'X', 'Y'].map(code));
    expect(codes(await list(`plantId=${plantA}&sort=openPurchaseQty,desc`))).toEqual(['X', 'KG', 'SF', 'W', 'Y'].map(code));
  });
});
