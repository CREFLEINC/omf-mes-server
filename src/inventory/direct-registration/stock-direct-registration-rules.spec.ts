import { ContractException } from '../../common/errors';
import { StockDirectRegistrationCreate, checkRegistration } from './stock-direct-registration-rules';

type ItemRow = { is_active: boolean; item_type_code: string; base_uom_id: bigint } | null;

function db(seed: {
  item?: ItemRow;
  target?: { routing_id: bigint; operation_seq: number } | null;
  siblings?: { operation_seq: number; is_subcontract: boolean; process: { process_id: bigint; process_code: string; process_name: string } }[];
  location?: boolean;
}) {
  return {
    code_value: { findMany: async () => [{ code: 'OTHER', code_group: { group_code: 'STOCK_DIRECT_REGISTRATION_REASON' } }] },
    item: { findUnique: async () => (seed.item === undefined ? { is_active: true, item_type_code: 'RAW_MATERIAL', base_uom_id: 5n } : seed.item) },
    uom: { findUnique: async () => ({ uom_id: 9n }) },
    warehouse: { findUnique: async () => ({ plant_id: 2n, is_active: true }) },
    location: { findFirst: async () => (seed.location === false ? null : { location_id: 31n }) },
    plant: { findUnique: async () => ({ plant_id: 2n }) },
    routing_operation: {
      findFirst: async () => (seed.target === undefined ? { routing_id: 70n, operation_seq: 20 } : seed.target),
      findMany: async () => seed.siblings ?? [
        { operation_seq: 10, is_subcontract: false, process: { process_id: 101n, process_code: 'INJ', process_name: '사출' } },
        { operation_seq: 20, is_subcontract: false, process: { process_id: 102n, process_code: 'ASM', process_name: '조립' } },
      ],
    },
  } as never;
}

const material = (extra: Partial<StockDirectRegistrationCreate> = {}): StockDirectRegistrationCreate => ({
  lotTypeCode: 'MATERIAL', itemId: 1, quantity: 100, warehouseId: 3, locationId: 31, reasonCode: 'OTHER', ...extra,
});
const wip = (extra: Partial<StockDirectRegistrationCreate> = {}): StockDirectRegistrationCreate => ({
  lotTypeCode: 'WIP', itemId: 1, quantity: 300, plantId: 2, targetRoutingOperationId: 77, reasonCode: 'OTHER', ...extra,
});
const FINISHED: ItemRow = { is_active: true, item_type_code: 'FINISHED', base_uom_id: 5n };

async function errorsOf(promise: Promise<unknown>): Promise<string[]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ContractException) return (error.getResponse() as { errors: { field?: string }[] }).errors.map((e) => e.field ?? '');
    throw error;
  }
  return [];
}

describe('재고 직접 등록 검사 (omf-all-around#376)', () => {
  it('자재 — 공장은 창고에서, 단위는 품목 기본 단위에서 정한다', async () => {
    const checked = await checkRegistration(db({}), material({ manufacturedOn: '2026-12-02' }), '2026-12-02');
    expect(checked.plantId).toBe(2n);
    expect(checked.uomId).toBe(5n);
    expect(checked.locationId).toBe(31n);
    expect(checked.sourceProcessId).toBeNull();
    expect(checked.manufacturedOn?.toISOString().slice(0, 10)).toBe('2026-12-02');
  });

  it('품목 유형이 LOT 종류와 맞지 않으면 거절한다(자재 종류에 제품 품목)', async () => {
    expect(await errorsOf(checkRegistration(db({ item: FINISHED }), material(), '2026-12-02'))).toEqual(['itemId']);
  });

  it('생산 종류는 원자재 품목을 받지 않는다', async () => {
    expect(await errorsOf(checkRegistration(db({}), material({ lotTypeCode: 'PRODUCTION' }), '2026-12-02'))).toEqual(['itemId']);
  });

  it('포장은 셋 다 넣거나 다 비운다', async () => {
    expect(await errorsOf(checkRegistration(db({}), material({ packageUomId: 9, packageCount: 4 }), '2026-12-02'))).toEqual(['packageUomId']);
    const full = await checkRegistration(db({}), material({ packageUomId: 9, packageCount: 4, qtyPerPackage: 25 }), '2026-12-02');
    expect([full.packageCount, String(full.qtyPerPackage)]).toEqual([4, '25']);
  });

  it('포장 수 × 포장당 수량이 수량과 정확히 같아야 한다 — 반올림 차이도 거절한다(LOT 의 ck_lot_package)', async () => {
    expect(await errorsOf(checkRegistration(db({}), material({ quantity: 6, packageUomId: 9, packageCount: 2, qtyPerPackage: 4 }), '2026-12-02'))).toEqual(['qtyPerPackage']);
    expect(await errorsOf(checkRegistration(db({}), material({ quantity: 10, packageUomId: 9, packageCount: 3, qtyPerPackage: 3.333333 }), '2026-12-02'))).toEqual(['qtyPerPackage']);
    const exact = await checkRegistration(db({}), material({ quantity: 10, packageUomId: 9, packageCount: 4, qtyPerPackage: 2.5 }), '2026-12-02');
    expect([exact.packageCount, String(exact.qtyPerPackage)]).toEqual([4, '2.5']);
  });

  it('포장당 수량 소수 7자리 · 정수 15자리, 포장 수 int4 초과는 막는다', async () => {
    expect(await errorsOf(checkRegistration(db({}), material({ quantity: 0.000001, packageUomId: 9, packageCount: 10, qtyPerPackage: 0.0000001 }), '2026-12-02'))).toEqual(['qtyPerPackage']);
    expect(await errorsOf(checkRegistration(db({}), material({ quantity: 10, packageUomId: 9, packageCount: 1, qtyPerPackage: 1e15 }), '2026-12-02'))).toEqual(['qtyPerPackage']);
    expect(await errorsOf(checkRegistration(db({}), material({ quantity: 10, packageUomId: 9, packageCount: 3_000_000_000, qtyPerPackage: 1 }), '2026-12-02'))).toEqual(['packageCount']);
  });

  it('수량 0 · 소수 7자리는 막는다', async () => {
    expect(await errorsOf(checkRegistration(db({}), material({ quantity: 0 }), '2026-12-02'))).toEqual(['quantity']);
    expect(await errorsOf(checkRegistration(db({}), material({ quantity: 1.1234567 }), '2026-12-02'))).toEqual(['quantity']);
  });

  it('위치가 그 창고의 사용 중 위치가 아니면 거절한다', async () => {
    expect(await errorsOf(checkRegistration(db({ location: false }), material(), '2026-12-02'))).toEqual(['locationId']);
  });

  it('반제품 — 투입할 공정의 바로 앞 공정을 출처 공정으로 정하고 창고를 받지 않는다', async () => {
    const checked = await checkRegistration(db({ item: FINISHED }), wip(), '2026-12-02');
    expect(checked.sourceProcessId).toBe(101n);
    expect(checked.targetRoutingOperationId).toBe(77n);
    expect([checked.warehouseId, checked.locationId]).toEqual([null, null]);
  });

  it('반제품 — 첫 공정에는 넣을 수 없다', async () => {
    expect(await errorsOf(checkRegistration(db({ item: FINISHED, target: { routing_id: 70n, operation_seq: 10 } }), wip(), '2026-12-02')))
      .toEqual(['targetRoutingOperationId']);
  });

  it('반제품 — 그 품목의 사용 중 Routing 공정이 아니면 거절한다', async () => {
    expect(await errorsOf(checkRegistration(db({ item: FINISHED, target: null }), wip(), '2026-12-02'))).toEqual(['targetRoutingOperationId']);
  });

  it('반제품 — 공장 · 투입할 공정이 없거나 창고를 보내면 거절한다', async () => {
    expect(await errorsOf(checkRegistration(db({ item: FINISHED }), wip({ plantId: null, targetRoutingOperationId: null, warehouseId: 3 }), '2026-12-02')))
      .toEqual(['warehouseId', 'plantId', 'targetRoutingOperationId']);
  });
});
