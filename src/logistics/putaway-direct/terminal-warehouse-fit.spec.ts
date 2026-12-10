import { FitWarehouse, TerminalWarehouseFacts, showsOnTerminal } from './terminal-warehouse-fit';

/** 창고가 정해진 PDA 의 적치 대기 거르기(2026-12-11) — 지정 위치가 있는 창고 먼저, 없으면 둘 수 있는 창고 전부. */
const warehouse = (id: bigint, typeCode: string, patch: Partial<FitWarehouse> = {}): FitWarehouse =>
  ({ warehouseId: id, typeCode, isDefect: false, wholeDesignated: false, ...patch });
const RAW = 31n;
const SUB = 32n;
const GENERAL = 20n;
const PRODUCT = 10n;
const DEFECT = 55n;
const facts = (designated: Record<string, bigint[]> = {}, patch: Partial<Record<string, Partial<FitWarehouse>>> = {}): TerminalWarehouseFacts => ({
  warehouses: [
    warehouse(RAW, 'MATERIAL', patch.raw), warehouse(SUB, 'MATERIAL', patch.sub), warehouse(GENERAL, 'GENERAL', patch.general),
    warehouse(PRODUCT, 'PRODUCT', patch.product), warehouse(DEFECT, 'MATERIAL', { isDefect: true, ...patch.defect }),
  ],
  designatedByItem: new Map(Object.entries(designated).map(([item, ids]) => [BigInt(item), new Set(ids)])),
});
const material = { itemId: 1n, itemTypeCode: 'RAW_MATERIAL', defective: false };
const shownOn = (lot: typeof material, fit: TerminalWarehouseFacts) =>
  [RAW, SUB, GENERAL, PRODUCT, DEFECT].filter((id) => showsOnTerminal(lot, id, fit));

describe('단말 창고로 적치 대기 거르기', () => {
  it('지정 창고가 있으면 단말 창고가 그중 하나일 때만 싣는다', () => {
    expect(shownOn(material, facts({ 1: [SUB] }))).toEqual([SUB]);
  });

  it('지정 창고가 없으면 품목 유형에 맞는 창고의 단말에만 싣는다', () => {
    expect(shownOn(material, facts())).toEqual([RAW, SUB]);
    expect(shownOn({ ...material, itemTypeCode: 'FINISHED' }, facts())).toEqual([PRODUCT]);
  });

  it('불량 LOT 은 불량 창고 단말에만 싣는다', () => {
    expect(shownOn({ ...material, defective: true }, facts({ 1: [RAW] }))).toEqual([DEFECT]);
  });

  it('유형이 정해지지 않은 품목(반제품·상품)은 불량 창고가 아닌 창고 어디서든 싣는다', () => {
    expect(shownOn({ ...material, itemTypeCode: 'SEMI_FINISHED' }, facts())).toEqual([RAW, SUB, GENERAL, PRODUCT]);
  });

  it('나누지 않은 창고의 「창고 전체」는 유형이 맞을 때만 지정으로 센다', () => {
    expect(shownOn(material, facts({}, { general: { wholeDesignated: true } }))).toEqual([RAW, SUB]);
    expect(shownOn(material, facts({}, { sub: { wholeDesignated: true } }))).toEqual([SUB]);
  });
});
