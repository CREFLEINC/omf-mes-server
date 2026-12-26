import { DirectionEnd, directionOf } from './transaction-line-direction';

const end = (warehouseId: number, locationId: number, inventoryStatusCode = 'AVAILABLE', plantId = 1): DirectionEnd => ({
  warehouseId, locationId, plantId, inventoryStatusCode,
});

describe('수불 줄의 방향', () => {
  const material = end(10, 100);
  const production = end(20, 200);

  it('범위가 없으면 나간 자리만 있는 줄은 OUT, 들어온 자리만 있는 줄은 IN, 둘 다 있으면 MOVE 다', () => {
    expect(directionOf(null, material, {})).toBe('IN');
    expect(directionOf(material, null, {})).toBe('OUT');
    expect(directionOf(material, production, {})).toBe('MOVE');
  });

  it('창고 범위에서는 그 창고에서 나가면 OUT, 그 창고로 들어오면 IN 이다', () => {
    expect(directionOf(material, production, { warehouseId: 10 })).toBe('OUT');
    expect(directionOf(material, production, { warehouseId: 20 })).toBe('IN');
  });

  it('같은 창고 안에서 위치만 옮긴 줄은 창고 범위에서 MOVE, 위치 범위에서 OUT · IN 이다', () => {
    const other = end(10, 101);
    expect(directionOf(material, other, { warehouseId: 10 })).toBe('MOVE');
    expect(directionOf(material, other, { warehouseId: 10, locationId: 100 })).toBe('OUT');
    expect(directionOf(material, other, { warehouseId: 10, locationId: 101 })).toBe('IN');
  });

  it('공장 범위에서는 다른 공장으로 보낸 줄이 OUT 이다', () => {
    const otherPlant = end(30, 300, 'AVAILABLE', 2);
    expect(directionOf(material, otherPlant, { plantId: 1 })).toBe('OUT');
    expect(directionOf(material, otherPlant, { plantId: 2 })).toBe('IN');
  });

  it('⛔ 이동 중으로 보낸 줄은 보낸 창고에서 OUT 이고 받을 창고에서는 IN 이 아니다 — 아직 보유가 아니다', () => {
    const arriving = end(20, 200, 'IN_TRANSIT');
    expect(directionOf(material, arriving, { warehouseId: 10 })).toBe('OUT');
    expect(directionOf(material, arriving, { warehouseId: 20 })).toBe('MOVE');
    expect(directionOf(material, arriving, {})).toBe('OUT');
  });

  it('⛔ 받은 줄(이동 중 → 가용)은 같은 창고 안의 줄이어도 IN 이다', () => {
    const arriving = end(20, 200, 'IN_TRANSIT');
    expect(directionOf(arriving, production, { warehouseId: 20 })).toBe('IN');
    expect(directionOf(arriving, production, {})).toBe('IN');
  });
});
