/**
 * 창고 PDA 의 LOT 보류(사용자 결정 2026-12-25) — 창고 작업자가 파손되거나 잘못 온 자재를 자기 창고에서 바로 막는다.
 * 보류와 상태 사건만 지운다 — 보류 목록 시험(quality-lot-hold)이 조건 없이 열린 보류를 센다. 나머지는 접두어로 갈린다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const PREFIX = 'PDAH';
const OWN_WAREHOUSE_ONLY = '지금 작업 창고에 있는 자재만 보류할 수 있습니다.';

describe('창고 PDA 의 LOT 보류 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let pda: string;
  let pdaWithoutWarehouse: string;
  let otherPlantPda: string;
  let worker: { worker_id: bigint; worker_no: string; worker_name: string };
  let coworker: { worker_id: bigint; worker_no: string };
  let accountId: bigint;
  const lot = { mine: 0, second: 0, otherWarehouse: 0, inTransit: 0, awaitingIqc: 0, twice: 0, byAccount: 0, judged: 0 };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await seed();
  });

  afterAll(async () => {
    const lotIds = Object.values(lot).map(BigInt);
    await prisma.lot_status_event.deleteMany({ where: { lot_id: { in: lotIds } } });
    await prisma.lot_hold.deleteMany({ where: { lot_id: { in: lotIds } } });
    await app.close();
  });

  it('창고 PDA 가 자기 창고에 있는 LOT 을 보류하면 LOT 이 검사 대기가 되고 등록 작업자가 남는다', async () => {
    const response = await expectOnceAfterFailure(prisma, sameKey(() => hold(pda, lot.mine, { reasonCode: 'DAMAGED', remarks: '상자가 찌그러짐' })), 201);

    expect(response.body).toEqual([expect.objectContaining({
      lotId: lot.mine, reasonCode: 'DAMAGED', lotStatusCode: 'INSPECTION_PENDING', heldWorkerNo: worker.worker_no, heldWorkerName: worker.worker_name,
    })]);
    expect(response.body[0]).not.toHaveProperty('heldBy');
    const validate = contractOf('quality-03품질.json', '/quality/lot-holds', 'post', 201);
    expect(validate(response.body) ? [] : validate.errors).toEqual([]);
    expect(await statusOf(lot.mine)).toBe('INSPECTION_PENDING');
    expect(await prisma.lot_status_event.findFirstOrThrow({ where: { lot_id: BigInt(lot.mine) } })).toMatchObject({
      previous_status_code: 'NORMAL', new_status_code: 'INSPECTION_PENDING', changed_worker_id: worker.worker_id, changed_by: null,
    });
  });

  it('PDA 가 읽는 LOT 별 보류 목록이 등록한 작업자의 사번과 이름을 싣는다', async () => {
    const response = await request(app.getHttpServer())
      .get(`/api/trace/lots/${lot.mine}/holds`).set('Authorization', `Bearer ${pda}`).expect(200);

    expect(response.body.items).toEqual([expect.objectContaining({
      lotId: lot.mine, heldBy: null, heldWorkerNo: worker.worker_no, heldWorkerName: worker.worker_name, releasedWorkerName: null,
    })]);
    const validate = contractOf('logistics-01자재창고.json', '/trace/lots/{lotId}/holds', 'get', 200);
    expect(validate(response.body) ? [] : validate.errors).toEqual([]);
  });

  it('다른 창고에만 있는 LOT 은 401 이다', async () => {
    const refused = await hold(pda, lot.otherWarehouse).expect(401);
    expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: OWN_WAREHOUSE_ONLY })]);
    expect(await statusOf(lot.otherWarehouse)).toBe('NORMAL');
  });

  it('이동 중이라 아직 받지 않은 LOT 은 401 이다', async () => {
    const refused = await hold(pda, lot.inTransit).expect(401);
    expect(refused.body.errors).toEqual([expect.objectContaining({ message: OWN_WAREHOUSE_ONLY })]);
    expect(await statusOf(lot.inTransit)).toBe('NORMAL');
  });

  it('창고가 지정되지 않은 PDA 는 401 이다', async () => {
    const refused = await hold(pdaWithoutWarehouse, lot.second).expect(401);
    expect(refused.body.errors).toEqual([expect.objectContaining({ message: '창고가 지정된 기기에서만 보류할 수 있습니다.' })]);
  });

  it('불량 확정이나 일부 수량 보류를 보내면 401 이다', async () => {
    await hold(pda, lot.second, { targetLotStatusCode: 'DEFECTIVE' }).expect(401);
    const uom = await prisma.uom.findFirstOrThrow();
    await hold(pda, lot.second, { holdQty: 3, uomId: Number(uom.uom_id) }).expect(401);
    expect(await statusOf(lot.second)).toBe('NORMAL');
    expect(await prisma.lot_hold.count({ where: { lot_id: BigInt(lot.second) } })).toBe(0);
  });

  describe('등록 취소', () => {
    it('건 작업자가 취소하면 LOT 이 정상으로 돌아가고 열린 보류가 남지 않는다', async () => {
      const holdId = await openHoldOf(lot.mine);
      const response = await expectOnceAfterFailure(prisma, sameKey(() => cancel(holdId)), 200);

      expect(response.body).toMatchObject({
        lotHoldId: holdId, releaseReasonCode: 'REGISTRATION_CANCELLED', heldWorkerNo: worker.worker_no, releasedWorkerName: worker.worker_name,
      });
      expect(response.body).toHaveProperty('releasedAt');
      const validate = contractOf('quality-03품질.json', '/quality/lot-holds/{lotHoldId}:cancel', 'post', 200);
      expect(validate(response.body) ? [] : validate.errors).toEqual([]);
      expect(await statusOf(lot.mine)).toBe('NORMAL');
      // 피킹은 열린 보류가 있는 LOT 만 막는다.
      expect(await prisma.lot_hold.count({ where: { lot_id: BigInt(lot.mine), released_at: null } })).toBe(0);
      expect(await prisma.lot_status_event.findFirstOrThrow({ where: { lot_id: BigInt(lot.mine) }, orderBy: { lot_status_event_id: 'desc' } })).toMatchObject({
        previous_status_code: 'INSPECTION_PENDING', new_status_code: 'NORMAL', transition_code: 'C37', changed_worker_id: worker.worker_id,
      });
      expect(await prisma.lot_hold.findUniqueOrThrow({ where: { lot_hold_id: BigInt(holdId) } })).toMatchObject({
        released_worker_id: worker.worker_id, released_by: null, release_target_lot_status_code: 'NORMAL',
      });
    });

    it('이미 취소한 보류는 다시 취소하지 못한다', async () => {
      const closed = await prisma.lot_hold.findFirstOrThrow({ where: { lot_id: BigInt(lot.mine) } });
      const refused = await cancel(Number(closed.lot_hold_id)).expect(400);
      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message: '이미 해제된 보류입니다.' })]);
    });

    it('수입검사 대기 LOT 에 건 보류를 취소하면 검사 대기 그대로다', async () => {
      await hold(pda, lot.awaitingIqc).expect(201);
      await cancel(await openHoldOf(lot.awaitingIqc)).expect(200);

      expect(await statusOf(lot.awaitingIqc)).toBe('INSPECTION_PENDING');
      const closed = await prisma.lot_hold.findFirstOrThrow({ where: { lot_id: BigInt(lot.awaitingIqc) } });
      expect(closed).toMatchObject({ release_reason_code: 'REGISTRATION_CANCELLED', release_target_lot_status_code: null });
      expect(closed.released_at).not.toBeNull();
    });

    it('다른 열린 보류가 남아 있으면 내 보류만 닫힌다', async () => {
      await hold(pda, lot.twice).expect(201);
      const mine = await openHoldOf(lot.twice);
      const theirs = await prisma.lot_hold.create({
        data: { lot_id: BigInt(lot.twice), reason_code: 'OTHER', status_code: 'HELD', hold_qty: 3, uom_id: (await prisma.uom.findFirstOrThrow()).uom_id, held_by: accountId, held_at: new Date() },
      });
      await cancel(mine).expect(200);

      expect(await statusOf(lot.twice)).toBe('INSPECTION_PENDING');
      expect(await prisma.lot_hold.findMany({ where: { lot_id: BigInt(lot.twice), released_at: null }, select: { lot_hold_id: true } }))
        .toEqual([{ lot_hold_id: theirs.lot_hold_id }]);
    });

    it('다른 작업자는 취소하지 못한다', async () => {
      await hold(pda, lot.second).expect(201);
      const holdId = await openHoldOf(lot.second);
      const refused = await cancel(holdId, coworker.worker_no).expect(400);

      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message: '보류를 건 작업자만 취소할 수 있습니다.' })]);
      expect(await statusOf(lot.second)).toBe('INSPECTION_PENDING');
      expect(await openHoldOf(lot.second)).toBe(holdId);
    });

    it('관리웹에서 건 보류는 PDA 에서 취소하지 못한다', async () => {
      const byAccount = await prisma.lot_hold.create({
        data: { lot_id: BigInt(lot.byAccount), reason_code: 'OTHER', status_code: 'HELD', held_by: accountId, held_at: new Date(), target_lot_status_code: 'INSPECTION_PENDING' },
      });
      const refused = await cancel(Number(byAccount.lot_hold_id)).expect(400);
      expect(refused.body.errors).toEqual([expect.objectContaining({ message: '보류를 건 작업자만 취소할 수 있습니다.' })]);
    });

    it('보류한 뒤 LOT 상태가 바뀌면 취소하지 못한다', async () => {
      await hold(pda, lot.judged).expect(201);
      const holdId = await openHoldOf(lot.judged);
      // 보류가 걸린 채로 수입검사가 불합격을 확정했다.
      await prisma.lot.update({ where: { lot_id: BigInt(lot.judged) }, data: { status_code: 'DEFECTIVE' } });
      await prisma.lot_status_event.create({
        data: { lot_id: BigInt(lot.judged), previous_status_code: 'INSPECTION_PENDING', new_status_code: 'DEFECTIVE', transition_code: 'C6', changed_by: accountId, changed_at: new Date() },
      });
      const refused = await cancel(holdId).expect(400);

      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message: '보류한 뒤 LOT 상태가 바뀌어 취소할 수 없습니다. 품질 담당자에게 알리세요.' })]);
      expect(await statusOf(lot.judged)).toBe('DEFECTIVE');
      expect(await openHoldOf(lot.judged)).toBe(holdId);
    });

    it('다른 공장의 PDA 는 401 이다', async () => {
      await request(app.getHttpServer())
        .post(`/api/quality/lot-holds/${await openHoldOf(lot.second)}:cancel`)
        .set('Authorization', `Bearer ${otherPlantPda}`).set('X-Worker-No', worker.worker_no).set('Idempotency-Key', randomUUID())
        .expect(401);
    });

    function cancel(lotHoldId: number, workerNo = worker.worker_no): request.Test {
      return request(app.getHttpServer())
        .post(`/api/quality/lot-holds/${lotHoldId}:cancel`)
        .set('Authorization', `Bearer ${pda}`)
        .set('X-Worker-No', workerNo)
        .set('Idempotency-Key', randomUUID());
    }

    async function openHoldOf(lotId: number): Promise<number> {
      const open = await prisma.lot_hold.findFirstOrThrow({ where: { lot_id: BigInt(lotId), released_at: null, held_worker_id: { not: null } } });
      return Number(open.lot_hold_id);
    }
  });

  function hold(token: string, lotId: number, extra: Record<string, unknown> = {}): request.Test {
    return request(app.getHttpServer())
      .post('/api/quality/lot-holds')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Worker-No', worker.worker_no)
      .set('Idempotency-Key', randomUUID())
      // 해제 조건은 POP 자재 불량 보류처럼 PDA 가 정해진 문구를 채워 보낸다.
      .send({ lots: [{ lotId, versionNo: 1 }], reasonCode: 'WRONG_ITEM', targetLotStatusCode: 'INSPECTION_PENDING', releaseCondition: '품질 판정 후 해제', ...extra });
  }

  async function statusOf(lotId: number): Promise<string> {
    return (await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) }, select: { status_code: true } })).status_code;
  }

  function contractOf(file: string, path: string, method: string, status: number) {
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts', file), 'utf8')) as object;
    const pointer = `/paths/${path.replace(/\//g, '~1')}/${method}/responses/${status}/content/application~1json/schema`;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const format of ['int64', 'int32', 'double', 'float']) ajv.addFormat(format, true);
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  }

  async function seed(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: 'PDA 보류 법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: 'PDA 보류 사업부' },
    });
    const [plant, otherPlant] = await Promise.all(['P', 'Q'].map((code) => prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-${code}`, plant_name: `PDA 보류 공장 ${code}`, timezone_code: 'Asia/Ho_Chi_Minh' },
    })));
    const [mine, other] = await Promise.all(['A', 'B'].map(async (code) => {
      const warehouse = await prisma.warehouse.create({
        data: {
          plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-WH${code}`,
          warehouse_name: `PDA 보류 창고 ${code}`, warehouse_type_code: 'RAW', management_level_code: 'LOCATION',
        },
      });
      const location = await prisma.location.create({
        data: { warehouse_id: warehouse.warehouse_id, location_code: `${PREFIX}-LOC${code}`, location_name: `위치 ${code}`, location_type_code: 'BIN' },
      });
      return { warehouseId: warehouse.warehouse_id, locationId: location.location_id };
    }));
    const uom = await prisma.uom.findFirstOrThrow();
    const item = await prisma.item.create({
      data: { item_code: `${PREFIX}-ITEM`, item_name: 'PDA 보류 자재', item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id, lot_controlled: true, negative_stock_allowed: false },
    });
    const stock = async (key: keyof typeof lot, at: typeof mine, inventoryStatusCode = 'AVAILABLE', statusCode = 'NORMAL'): Promise<void> => {
      const created = await prisma.lot.create({
        data: {
          lot_no: `${PREFIX}-${key}`, item_id: item.item_id, lot_type_code: 'MATERIAL', plant_id: plant.plant_id,
          initial_qty: 10, uom_id: uom.uom_id, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 1, status_code: statusCode,
        },
      });
      lot[key] = Number(created.lot_id);
      await prisma.inventory_balance.create({
        data: {
          legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id,
          warehouse_id: at.warehouseId, location_id: at.locationId, item_id: item.item_id, lot_id: created.lot_id,
          quality_status_code: 'NORMAL', inventory_status_code: inventoryStatusCode, ownership_type_code: 'OWNED', on_hand_qty: 10, uom_id: uom.uom_id,
        },
      });
    };
    await stock('mine', mine);
    await stock('second', mine);
    await stock('otherWarehouse', other);
    // 다른 창고가 보내 아직 받지 않은 재고 — 도착 창고(내 창고)에 이동 중으로 서 있다.
    await stock('inTransit', mine, 'IN_TRANSIT');
    // 입고는 됐지만 수입검사를 아직 안 한 자재.
    await stock('awaitingIqc', mine, 'AVAILABLE', 'INSPECTION_PENDING');
    await stock('twice', mine);
    await stock('byAccount', mine, 'AVAILABLE', 'INSPECTION_PENDING');
    await stock('judged', mine);
    [worker, coworker] = await Promise.all(['W', 'W2'].map((code) => prisma.worker.create({
      data: { worker_no: `${PREFIX}-${code}`, worker_name: `PDA 보류 작업자 ${code}`, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id, status_code: 'EMPLOYED' },
    })));
    accountId = (await prisma.app_user.create({ data: { login_id: `${PREFIX}-qa`, user_name: 'PDA 보류 품질 담당자', status_code: 'EMPLOYED' } })).app_user_id;
    pda = await terminalToken('PDA1', plant.plant_id, mine.warehouseId);
    pdaWithoutWarehouse = await terminalToken('PDA2', plant.plant_id, null);
    otherPlantPda = await terminalToken('PDA3', otherPlant.plant_id, other.warehouseId);
  }

  async function terminalToken(code: string, plantId: bigint, warehouseId: bigint | null): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plantId),
    });
  }
});
