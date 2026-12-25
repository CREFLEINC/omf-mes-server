/**
 * 공장이 다른 창고 사이의 재고 이동(사용자 결정 2026-12-24) — 같은 LOT · 같은 라벨로 넘기고, 받은 LOT 은 도착 때 받는 공장 소속이 된다.
 * 그래서 LOT 은 통째로 보내고 통째로 받는다. 같은 공장 안의 이동에는 아무 규칙도 더하지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `IPT${randomUUID().slice(0, 6)}`;
const DAY = '2026-11-05';

interface Line { lotId: bigint; qty: number; from?: Place }

describe('공장간 재고 이동 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    fx.ids.p2 = await fx.plant('P2');
    w.A = await fx.warehouse(fx.ids.p1, 'A', 'MATERIAL');
    w.A2 = await fx.warehouse(fx.ids.p1, 'A2', 'MATERIAL');
    w.BAD = await fx.warehouse(fx.ids.p1, 'BAD');
    w.B = await fx.warehouse(fx.ids.p2, 'B', 'MATERIAL');
    w.WIP = await fx.warehouse(fx.ids.p2, 'WIP', 'IN_PROCESS');
    await prisma.warehouse.update({ where: { warehouse_id: w.BAD.warehouseId }, data: { is_defect: true } });
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK`, worker_name: '현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: base.role_id, permission_code: 'M-01-10' } });

    w.B2 = await fx.warehouse(fx.ids.p2, 'B2', 'MATERIAL');
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK2`, worker_name: '받는 현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p2, status_code: 'EMPLOYED' } });
    const jwt = app.get(JwtService);
    const pda = async (key: string, plantId: bigint, warehouseId: bigint | null) => {
      const row = await prisma.terminal.create({ data: { terminal_code: `${PREFIX}-${key}`, plant_id: plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId } });
      tokens[key] = jwt.sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plantId) });
    };
    await pda('P1', fx.ids.p1, null);
    await pda('P2', fx.ids.p2, null);
    await pda('P1-A2', fx.ids.p1, w.A2.warehouseId);
    await pda('P2-B2', fx.ids.p2, w.B2.warehouseId);
  });

  afterAll(async () => {
    await prisma.in_transit_resolution.deleteMany({ where: { reason: { startsWith: PREFIX } } });
    await prisma.lot_hold.deleteMany({ where: { lot: { lot_no: { startsWith: PREFIX } } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: `${PREFIX}-WK` } } });
    const transfer = { stock_transfer: { warehouse_stock_transfer_from_warehouse_idTowarehouse: { warehouse_code: { startsWith: PREFIX } } } };
    await prisma.stock_transfer_line.deleteMany({ where: transfer });
    await prisma.stock_transfer.deleteMany({ where: transfer.stock_transfer });
    await fx.cleanup();
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  /** 관리웹 세션으로, `terminal` 을 주면 그 PDA 로 부른다(작업자는 단말 공장 사람). */
  const as = (test: request.Test, terminal?: string) => (terminal === undefined
    ? test.set('Cookie', fx.cookie).set('X-Worker-No', `${PREFIX}-WK`)
    : test.set('Authorization', `Bearer ${tokens[terminal]}`).set('X-Worker-No', terminal.startsWith('P2') ? `${PREFIX}-WK2` : `${PREFIX}-WK`)
  ).set('Idempotency-Key', randomUUID());
  const send = (from: Place, to: Place, lines: Line[], terminal?: string) =>
    as(http().post('/api/logistics/stock-transfers'), terminal)
      .send({
        transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(fx.ids.unit), toBusinessUnitId: Number(fx.ids.unit),
        fromWarehouseId: Number(from.warehouseId), toWarehouseId: Number(to.warehouseId), businessDate: DAY, occurredAt: new Date().toISOString(),
        lines: lines.map((line) => ({
          itemId: Number(fx.items.Z), lotId: Number(line.lotId), requestedQty: line.qty, uomId: Number(fx.ids.uom),
          fromLocationId: Number((line.from ?? from).locationId), toLocationId: Number(to.locationId),
        })),
      });
  const arrive = (res: { body: { stockTransfer: { stockTransferId: number }; lines: { stockTransferLineId: number }[] } }, received: number[], terminal?: string) =>
    as(http().post(`/api/logistics/stock-transfers/${res.body.stockTransfer.stockTransferId}:arrive`), terminal)
      .send({ businessDate: DAY, occurredAt: new Date().toISOString(), lines: res.body.lines.map((line, index) => ({ stockTransferLineId: line.stockTransferLineId, receivedQty: received[index] })) });
  const plantOf = async (lotId: bigint) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).plant_id;
  /** LOT 의 재고가 지금 어디에 얼마나 있는가 — `창고코드 재고상태 수량`. */
  async function stockOf(lotId: bigint): Promise<string[]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId, on_hand_qty: { gt: 0 } }, include: { warehouse: true }, orderBy: { inventory_balance_id: 'asc' } });
    return rows.map((row) => `${row.warehouse.warehouse_code.slice(PREFIX.length + 1)} ${row.inventory_status_code} ${row.on_hand_qty.toNumber()}`);
  }
  const fields = (res: { body: { errors: { field: string; code: string }[] } }) => res.body.errors.map((error) => `${error.field} ${error.code}`);

  it('⭐ 도착 처리하면 받은 LOT 의 소속이 받는 공장으로 바뀌고, 돌려보내면 다시 보낸 공장 소속이 된다 — 안 받은 LOT 은 보낸 공장 소속 그대로 이동 중에 남는다', async () => {
    const [came, missing] = [await fx.stock(w.A, 'Z', 5), await fx.stock(w.A, 'Z', 4)];
    const sent = await send(w.A, w.B, [{ lotId: came, qty: 5 }, { lotId: missing, qty: 4 }]).expect(201);
    expect(sent.body.stockTransfer.interPlant).toBe(true);
    // 이동 중에는 아직 보낸 공장 LOT 이다.
    expect(await plantOf(came)).toBe(fx.ids.p1);

    const done = await arrive(sent, [5, 0]).expect(200);
    expect(done.body.stockTransfer.interPlant).toBe(true);
    expect([await plantOf(came), await plantOf(missing)]).toEqual([fx.ids.p2, fx.ids.p1]);
    expect([await stockOf(came), await stockOf(missing)]).toEqual([['B AVAILABLE 5'], ['B IN_TRANSIT 4']]);

    // 안 온 LOT 을 보낸 창고로 되돌리면 원래 자리의 보낸 공장 재고로 돌아간다.
    const header = await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: sent.body.stockTransfer.stockTransferId } });
    await http().post('/api/logistics/warehouse-movements/differences:resolve')
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        documentTypeCode: 'STOCK_TRANSFER', documentLineId: sent.body.lines[1].stockTransferLineId, versionNo: header.version_no,
        resolutionCode: 'RETURN_TO_SENDER', qty: 4, reason: `${PREFIX} 안 옴`, businessDate: DAY, occurredAt: new Date().toISOString(),
      })
      .expect(201);
    expect([await plantOf(missing), await stockOf(missing)]).toEqual([fx.ids.p1, ['A AVAILABLE 4']]);

    // 받은 LOT 은 받는 공장 것이라 돌려보내면 다시 보낸 공장 소속이 된다.
    const back = await send(w.B, w.A, [{ lotId: came, qty: 5 }]).expect(201);
    await arrive(back, [5]).expect(200);
    expect([await plantOf(came), await stockOf(came)]).toEqual([fx.ids.p1, ['A AVAILABLE 5']]);
  });

  it('LOT 의 일부만 보내면 400 이고 재고는 그대로다 — 두 자리에 나뉜 LOT · 두 줄에 실은 LOT 도 같다', async () => {
    const lot = await fx.stock(w.A, 'Z', 10);
    expect(fields(await send(w.A, w.B, [{ lotId: lot, qty: 4 }]).expect(400))).toEqual(['lines[0].requestedQty INVALID']);
    expect(fields(await send(w.A, w.B, [{ lotId: lot, qty: 4 }, { lotId: lot, qty: 6 }]).expect(400))).toEqual(['lines[0].requestedQty INVALID', 'lines[1].lotId INVALID']);
    expect(await stockOf(lot)).toEqual(['A AVAILABLE 10']);

    // 같은 공장 다른 창고에 일부가 가 있으면, 이 자리 재고를 전부 실어도 LOT 통째가 아니다.
    await arrive(await send(w.A, w.A2, [{ lotId: lot, qty: 3 }]).expect(201), [3]).expect(200);
    expect(fields(await send(w.A, w.B, [{ lotId: lot, qty: 7 }]).expect(400))).toEqual(['lines[0].requestedQty INVALID']);
    expect(await stockOf(lot)).toEqual(['A AVAILABLE 7', 'A2 AVAILABLE 3']);
  });

  it('보류 · 불량 · 검사 대기 LOT 과 예약된 재고는 공장을 넘기지 못한다', async () => {
    const [held, defective, pending, reserved] = await Promise.all([1, 2, 3, 4].map(() => fx.stock(w.A, 'Z', 2)));
    await prisma.lot_hold.create({ data: { lot_id: held, reason_code: 'QUALITY', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
    await prisma.lot.update({ where: { lot_id: defective }, data: { status_code: 'DEFECTIVE' } });
    await prisma.lot.update({ where: { lot_id: pending }, data: { status_code: 'INSPECTION_PENDING' } });
    await prisma.inventory_balance.updateMany({ where: { lot_id: reserved }, data: { reserved_qty: 1 } });

    const res = await send(w.A, w.B, [held, defective, pending, reserved].map((lotId) => ({ lotId, qty: 2 }))).expect(400);
    expect(fields(res)).toEqual(['lines[0].lotId STATE_LOCKED', 'lines[1].lotId STATE_LOCKED', 'lines[2].lotId STATE_LOCKED', 'lines[3].lotId STATE_LOCKED']);
    expect(await stockOf(held)).toEqual(['A AVAILABLE 2']);
  });

  it('불량창고 · 재공창고가 낀 공장간 이동은 400 이다', async () => {
    const [good, inDefect] = [await fx.stock(w.A, 'Z', 2), await fx.stock(w.BAD, 'Z', 2)];
    expect(fields(await send(w.BAD, w.B, [{ lotId: inDefect, qty: 2 }]).expect(400))).toEqual(['fromWarehouseId INVALID']);
    expect(fields(await send(w.A, w.WIP, [{ lotId: good, qty: 2 }]).expect(400))).toEqual(['toWarehouseId INVALID']);
    expect(await stockOf(good)).toEqual(['A AVAILABLE 2']);
  });

  it('도착에서 LOT 의 일부만 받으면 400 이고 아무것도 받지 않는다', async () => {
    const lot = await fx.stock(w.A, 'Z', 5);
    const sent = await send(w.A, w.B, [{ lotId: lot, qty: 5 }]).expect(201);
    expect(fields(await arrive(sent, [3]).expect(400))).toEqual(['lines[0].receivedQty INVALID']);
    expect([await plantOf(lot), await stockOf(lot)]).toEqual([fx.ids.p1, ['B IN_TRANSIT 5']]);
  });

  it('받는 공장에 같은 번호의 LOT 이 있으면 보낼 때 400, 이동 중에 생겼으면 도착 때 409 다', async () => {
    const [first, second] = [await fx.stock(w.A, 'Z', 2), await fx.stock(w.A, 'Z', 2)];
    const twin = async (lotId: bigint) => {
      const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
      await prisma.lot.create({
        data: {
          lot_no: lot.lot_no, item_id: lot.item_id, lot_type_code: 'MATERIAL', plant_id: fx.ids.p2, initial_qty: 1, uom_id: lot.uom_id,
          source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL',
        },
      });
    };
    await twin(first);
    expect(fields(await send(w.A, w.B, [{ lotId: first, qty: 2 }]).expect(400))).toEqual(['lines[0].lotId UNIQUE_VIOLATION']);

    const sent = await send(w.A, w.B, [{ lotId: second, qty: 2 }]).expect(201);
    await twin(second);
    const res = await arrive(sent, [2]).expect(409);
    expect(res.body.code).toBe('LOT_NO_TAKEN');
    expect([await plantOf(second), await stockOf(second)]).toEqual([fx.ids.p1, ['B IN_TRANSIT 2']]);
  });

  it('같은 공장 안의 이동은 일부 수량 · 보류 LOT · 일부 도착 모두 지금처럼 된다', async () => {
    const lot = await fx.stock(w.A, 'Z', 10);
    await prisma.lot_hold.create({ data: { lot_id: lot, reason_code: 'QUALITY', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
    const sent = await send(w.A, w.A2, [{ lotId: lot, qty: 4 }]).expect(201);
    expect(sent.body.stockTransfer.interPlant).toBe(false);
    await arrive(sent, [3]).expect(200);
    expect([await plantOf(lot), await stockOf(lot)]).toEqual([fx.ids.p1, ['A AVAILABLE 6', 'A2 IN_TRANSIT 1', 'A2 AVAILABLE 3']]);
  });

  describe('PDA', () => {
    const pending = async (terminal: string): Promise<number[]> => {
      const res = await http().get('/api/logistics/stock-transfers').query({ inTransitOnly: 'true', size: 100 }).set('Authorization', `Bearer ${tokens[terminal]}`).expect(200);
      return (res.body.items as { stockTransferId: number }[]).map((row) => row.stockTransferId);
    };

    it('⭐ 보낸 공장 PDA 가 다른 공장 창고로 보내면 받는 공장 PDA 의 도착 목록에 뜨고 그 PDA 가 받는다 — 보낸 공장 PDA 는 받지 못하고 목록에도 없다', async () => {
      const lot = await fx.stock(w.A, 'Z', 5);
      const sent = await send(w.A, w.B, [{ lotId: lot, qty: 5 }], 'P1').expect(201);
      const id = sent.body.stockTransfer.stockTransferId as number;
      expect([(await pending('P2')).includes(id), (await pending('P1')).includes(id)]).toEqual([true, false]);
      // 보낸 쪽도 자기가 보낸 이동의 줄은 본다.
      await http().get(`/api/logistics/stock-transfers/${id}/lines`).set('Authorization', `Bearer ${tokens.P1}`).expect(200);

      await arrive(sent, [5], 'P1').expect(401);
      await arrive(sent, [5], 'P2').expect(200);
      expect([await plantOf(lot), await stockOf(lot)]).toEqual([fx.ids.p2, ['B AVAILABLE 5']]);
    });

    it('남의 공장 창고의 재고는 보내지 못한다', async () => {
      const lot = await fx.stock(w.A, 'Z', 5);
      await send(w.A, w.B, [{ lotId: lot, qty: 5 }], 'P2').expect(401);
      expect(await stockOf(lot)).toEqual(['A AVAILABLE 5']);
    });

    it('창고가 지정된 PDA 는 자기 창고에서만 다른 공장으로 보내고, 다른 공장에서 자기 창고로 온 것만 받는다 — 같은 공장 안 이동은 지금처럼 된다', async () => {
      const [other, own, local] = [await fx.stock(w.A, 'Z', 5), await fx.stock(w.A2, 'Z', 5), await fx.stock(w.A, 'Z', 5)];
      await send(w.A, w.B, [{ lotId: other, qty: 5 }], 'P1-A2').expect(401);
      // 같은 공장 안에서는 지정 창고가 아닌 창고의 반출도 지금처럼 된다.
      await send(w.A, w.A2, [{ lotId: local, qty: 2 }], 'P1-A2').expect(201);

      const sent = await send(w.A2, w.B, [{ lotId: own, qty: 5 }], 'P1-A2').expect(201);
      await arrive(sent, [5], 'P2-B2').expect(401);
      expect(await pending('P2-B2')).not.toContain(sent.body.stockTransfer.stockTransferId);
      await arrive(sent, [5], 'P2').expect(200);

      const toOwn = await send(w.A, w.B2, [{ lotId: other, qty: 5 }], 'P1').expect(201);
      expect(await pending('P2-B2')).toContain(toOwn.body.stockTransfer.stockTransferId);
      await arrive(toOwn, [5], 'P2-B2').expect(200);
      expect(await plantOf(other)).toBe(fx.ids.p2);
    });
  });
});
