import { Prisma } from '@prisma/client';

import { Disposal, openDefectQty } from './pre-input-defect';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 0, minute));
const defect = (qty: number, minute: number) => ({ qty: new Prisma.Decimal(qty), at: at(minute) });
const gone = (kind: Disposal['kind'], qty: number, minute: number): Disposal => ({ kind, qty: new Prisma.Decimal(qty), at: at(minute) });
const open = (...args: Parameters<typeof openDefectQty>) => openDefectQty(...args).toNumber();

describe('openDefectQty — 아직 라인에 남은 투입 전 불량', () => {
  it('나간 것이 없으면 등록한 불량 전부다', () => {
    expect(open([defect(5, 1), defect(2, 2)], [])).toBe(7);
  });
  it('등록 뒤에 폐기 · 반납한 만큼 줄고 0 아래로 가지 않는다', () => {
    expect(open([defect(5, 1)], [gone('OTHER', 3, 2)])).toBe(2);
    expect(open([defect(5, 1)], [gone('OTHER', 8, 2)])).toBe(0);
  });
  it('등록 전에 나간 양은 그 불량을 줄이지 않는다', () => {
    expect(open([defect(5, 3)], [gone('OTHER', 5, 1), gone('FIELD', 4, 2)])).toBe(5);
  });
  it('같은 반납의 현장 · 창고 기록은 한 번만 센다 — 창고가 불량 등록 뒤에 받아도 등록 전 반납이다', () => {
    expect(open([defect(5, 1)], [gone('FIELD', 5, 2), gone('WAREHOUSE', 5, 3)])).toBe(0);
    expect(open([defect(5, 2)], [gone('FIELD', 5, 1), gone('WAREHOUSE', 5, 3)])).toBe(5);
  });
  it('첫 불량을 치운 뒤 찾은 불량은 그대로 남는다', () => {
    expect(open([defect(5, 1), defect(3, 3)], [gone('OTHER', 5, 2)])).toBe(3);
  });
});
