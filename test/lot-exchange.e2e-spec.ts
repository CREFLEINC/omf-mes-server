/** LOT 사이 재고 교환 코어 — 불량을 떼어 불량 LOT 으로, 다른 LOT 의 제품을 그 자리로(생산 창고 OQC · 사용자 결정 2026-12-25). */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { LotExchangeInput, exchangeLotStockWithin, reverseLotExchangeWithin, voidExchangedLotWithin } from '../src/core/lot';
import { PrismaService } from '../src/prisma/prisma.service';
import { ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';

const BUSINESS_DATE = '2026-12-25';
const qty = (value: number) => new Prisma.Decimal(value);

describe('LOT 사이 재고 교환 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let posting: InventoryPostingService;
  let f: ShipmentSimplifiedFixture;

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    posting = app.get(InventoryPostingService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
  }, 120_000);

  afterAll(() => app.close());

  const make = async (balances: Parameters<typeof f.lot>[0]['balances']) => BigInt((await f.lot({ balances })).lotId);
  const exchange = (input: Pick<LotExchangeInput, 'lotId' | 'defectLotId' | 'refills'>) =>
    prisma.$transaction((tx) => exchangeLotStockWithin(tx, posting, {
      locationId: f.ids.loc1a, removedQty: qty(2), uomId: f.ids.uom, businessDate: BUSINESS_DATE, occurredAt: new Date(),
      sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: input.lotId, transactionNo: `${f.run}-${input.lotId}-X`, ...input,
    }));
  const sourceOf = (lotId: bigint) => ({ occurredAt: new Date(), sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: lotId });
  const reverse = (lotId: bigint) => prisma.$transaction((tx) => reverseLotExchangeWithin(tx, posting, sourceOf(lotId)));
  const stock = async (lotId: bigint) => (await prisma.inventory_balance.findMany({
    where: { lot_id: lotId }, orderBy: { inventory_balance_id: 'asc' },
  })).map((row) => [row.location_id, row.quality_status_code, row.on_hand_qty.toNumber()]);

  it('불량은 뺀 자리에 불량 LOT 으로 서고, 다른 창고에서 가져온 제품은 불량이 빠진 자리로 들어간다', async () => {
    const [lotId, defectLotId, donor] = [await make([{ warehouse: 'wh1', qty: 25 }]), await make([]), await make([{ warehouse: 'wh2', qty: 10 }])];
    await prisma.inventory_balance.updateMany({ where: { lot_id: lotId }, data: { quality_status_code: 'INSPECTION_PENDING' } });

    await exchange({ lotId, defectLotId, refills: [{ lotId: donor, locationId: f.ids.loc2, qty: qty(2) }] });

    expect(await stock(lotId)).toEqual([[f.ids.loc1a, 'INSPECTION_PENDING', 25]]);
    expect(await stock(defectLotId)).toEqual([[f.ids.loc1a, 'INSPECTION_PENDING', 2]]);
    expect(await stock(donor)).toEqual([[f.ids.loc2, 'NORMAL', 8]]);
    const ledger = await prisma.inventory_transaction.findFirstOrThrow({ where: { transaction_no: `${f.run}-${lotId}-X` } });
    expect(await prisma.integration_message.count({ where: { target_id: ledger.inventory_transaction_id, target_type_code: 'INVENTORY_TRANSACTION' } })).toBe(0);

    await reverse(lotId);
    expect([await stock(lotId), await stock(defectLotId), await stock(donor)]).toEqual([
      [[f.ids.loc1a, 'INSPECTION_PENDING', 25]], [[f.ids.loc1a, 'INSPECTION_PENDING', 0]], [[f.ids.loc2, 'NORMAL', 10]],
    ]);
    const reversal = await prisma.inventory_transaction.findFirstOrThrow({ where: { reversal_of_transaction_id: ledger.inventory_transaction_id } });
    expect(reversal.business_date).toEqual(ledger.business_date);
    await prisma.$transaction((tx) => voidExchangedLotWithin(tx, { defectLotId, ...sourceOf(lotId) }));
    expect(await prisma.lot.findUniqueOrThrow({ where: { lot_id: defectLotId } })).toMatchObject({ lifecycle_status_code: 'VOIDED' });
    expect(await prisma.lot_lifecycle_history.findFirstOrThrow({ where: { lot_id: defectLotId } })).toMatchObject({ transition_code: 'L8', to_lifecycle_status_code: 'VOIDED' });
    await expect(reverse(lotId)).rejects.toThrow('이미 되돌린 교환');
  });

  it('두 LOT 의 불량을 한 불량 LOT 에 담고 하나만 되돌리면 그 수량만 돌아가고 불량 LOT 은 살아 있다', async () => {
    const [first, second, defectLotId] = [await make([{ warehouse: 'wh1', qty: 25 }]), await make([{ warehouse: 'wh1', qty: 25 }]), await make([])];
    await exchange({ lotId: first, defectLotId, refills: [] });
    await exchange({ lotId: second, defectLotId, refills: [] });
    expect(await stock(defectLotId)).toEqual([[f.ids.loc1a, 'NORMAL', 4]]);

    await reverse(first);

    expect([await stock(first), await stock(second), await stock(defectLotId)].map(([row]) => row[2])).toEqual([25, 23, 2]);
    expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: defectLotId } })).lifecycle_status_code).not.toBe('VOIDED');
  });

  it('⭐ 검사 대기 재고와 정상 재고에서 뺀 불량도 불량 LOT 에는 한 줄로 서고, 되돌리면 저마다 제 상태로 돌아간다', async () => {
    const [pending, normal, defectLotId] = [await make([{ warehouse: 'wh1', qty: 25 }]), await make([{ warehouse: 'wh1', qty: 25 }]), await make([])];
    await prisma.inventory_balance.updateMany({ where: { lot_id: pending }, data: { quality_status_code: 'INSPECTION_PENDING' } });
    await exchange({ lotId: normal, defectLotId, refills: [] });
    await exchange({ lotId: pending, defectLotId, refills: [] });
    expect(await stock(defectLotId)).toEqual([[f.ids.loc1a, 'NORMAL', 4]]);

    await reverse(normal);
    expect(await stock(defectLotId)).toEqual([[f.ids.loc1a, 'NORMAL', 2]]);
    await reverse(pending);

    expect([await stock(normal), await stock(pending), await stock(defectLotId)]).toEqual([
      [[f.ids.loc1a, 'NORMAL', 25]], [[f.ids.loc1a, 'INSPECTION_PENDING', 25]], [[f.ids.loc1a, 'NORMAL', 0]],
    ]);
  });

  it('불량 LOT 의 재고가 다른 자리에 있어도 뺀 불량은 뺀 자리에 선다', async () => {
    const [lotId, defectLotId] = [await make([{ warehouse: 'wh1', qty: 25 }]), await make([{ warehouse: 'wh2', qty: 3 }])];
    await exchange({ lotId, defectLotId, refills: [] });
    expect(await stock(defectLotId)).toEqual([[f.ids.loc2, 'NORMAL', 3], [f.ids.loc1a, 'NORMAL', 2]]);
  });

  it('집어 둔 수량과 이동 중 수량은 옮기지 않는다', async () => {
    const defectLotId = await make([]);
    const picked = await make([{ warehouse: 'wh1', qty: 25, picked: 24 }]);
    await expect(exchange({ lotId: picked, defectLotId, refills: [] })).rejects.toThrow('옮길 재고가 모자라다');
    // 일부만 집힌 재고는 품목을 나눠 쓰는 다른 스위트가 비우지 못한다 — 여기서 치운다.
    await prisma.inventory_balance.updateMany({ where: { lot_id: picked }, data: { picked_qty: 0, on_hand_qty: 0 } });
    const moving = await make([{ warehouse: 'wh1', qty: 25, inTransit: true }]);
    await expect(exchange({ lotId: moving, defectLotId, refills: [] })).rejects.toThrow('옮길 재고가 모자라다');
  });
});
