import {
  MaterialLotFormatError,
  materialLotPrefix,
  materialMesLotNo,
  normalizeLotQty,
  parseMaterialLotNo,
  splitLotNoFamily,
  splitMaterialLotNos,
} from './lot-number';
import { Prisma } from '@prisma/client';

const splitMaterialLotNo = (parentLotNo: string, qty: Prisma.Decimal, family: readonly string[]): string =>
  splitMaterialLotNos(parentLotNo, [qty], family)[0];

describe('materialMesLotNo', () => {
  it('실 자재 코드로 구분자 5칸 번호를 조립한다(#620 회귀 확인 — 옛 형식은 이 코드를 거절했다)', () => {
    const lotNo = materialMesLotNo({
      itemCode: '040101-00022S',
      qty: 12.5,
      businessDate: '2026-07-31',
      supplierCode: '100019',
      serial: 1,
    });
    expect(lotNo).toBe('040101-00022S|12.5|260731|100019|0001');
  });

  it('소수 수량이 정규형으로 실린다 — 100.000000 대신 100', () => {
    const lotNo = materialMesLotNo({
      itemCode: 'A',
      qty: 100,
      businessDate: '2026-07-31',
      supplierCode: 'S',
      serial: 1,
    });
    expect(lotNo).toBe('A|100|260731|S|0001');
  });

  it('materialLotPrefix 가 던진 오류를 그대로 낸다 — 제품코드에 구분자가 섞이면 SEGMENT', () => {
    expect(() =>
      materialMesLotNo({ itemCode: 'A|B', qty: 1, businessDate: '2026-07-31', supplierCode: 'S', serial: 1 }),
    ).toThrow(MaterialLotFormatError);
  });

  it('번호가 1~9999 를 벗어나면 거절한다 — 0', () => {
    expect(() =>
      materialMesLotNo({ itemCode: 'A', qty: 1, businessDate: '2026-07-31', supplierCode: 'S', serial: 0 }),
    ).toThrow(MaterialLotFormatError);
  });

  it('번호가 1~9999 를 벗어나면 거절한다 — 10000', () => {
    expect(() =>
      materialMesLotNo({ itemCode: 'A', qty: 1, businessDate: '2026-07-31', supplierCode: 'S', serial: 10000 }),
    ).toThrow(MaterialLotFormatError);
  });

  it('materialMesLotNo 가 만든 값을 parseMaterialLotNo 로 되읽으면 같은 칸이 나온다', () => {
    const lotNo = materialMesLotNo({
      itemCode: '040101-00022S',
      qty: 12.5,
      businessDate: '2026-07-31',
      supplierCode: '100019',
      serial: 7,
    });
    expect(parseMaterialLotNo(lotNo)).toEqual({
      itemCode: '040101-00022S',
      qty: '12.5',
      date: '260731',
      supplierCode: '100019',
      serial: 7,
    });
  });
});

/** `MaterialLotFormatError` 를 잡아 돌려준다 — 안 던지면 그 자체가 실패다. */
function captureFormatError(fn: () => unknown): MaterialLotFormatError {
  try {
    fn();
  } catch (error) {
    if (error instanceof MaterialLotFormatError) return error;
    throw error;
  }
  throw new Error('MaterialLotFormatError 가 던져지지 않았다');
}

describe('normalizeLotQty', () => {
  it('후행 0을 뗀다 — 100.000000 → 100', () => {
    expect(normalizeLotQty(100)).toBe('100');
  });

  it('후행 0을 뗀다 — 12.5 → 12.5(소수점은 남긴다)', () => {
    expect(normalizeLotQty(12.5)).toBe('12.5');
  });

  it('float 함정 — 0.1 + 0.2 가 0.3으로 나온다', () => {
    expect(normalizeLotQty(0.1 + 0.2)).toBe('0.3');
  });

  it('소수 7자리 이상은 DB 스케일(6)로 반올림된다', () => {
    expect(normalizeLotQty(0.1234567)).toBe('0.123457');
  });

  it('0은 거절한다', () => {
    expect(captureFormatError(() => normalizeLotQty(0)).kind).toBe('SEGMENT');
  });

  it('음수는 거절한다', () => {
    expect(captureFormatError(() => normalizeLotQty(-5)).kind).toBe('SEGMENT');
  });

  it('NaN은 거절한다', () => {
    expect(captureFormatError(() => normalizeLotQty(NaN)).kind).toBe('SEGMENT');
  });

  it('Infinity는 거절한다', () => {
    expect(captureFormatError(() => normalizeLotQty(Infinity)).kind).toBe('SEGMENT');
  });

  it('아주 큰 값도 지수 표기로 새지 않는다', () => {
    expect(normalizeLotQty(1_000_000)).toBe('1000000');
  });
});

describe('materialLotPrefix', () => {
  it('실 자재 코드로 접두가 선다 — 040101-00022S(#620 회귀 확인)', () => {
    expect(
      materialLotPrefix({ itemCode: '040101-00022S', qty: 12.5, businessDate: '2026-07-31', supplierCode: '100019' }),
    ).toBe('040101-00022S|12.5|260731|100019|');
  });

  it('제품코드에 구분자 |가 섞이면 SEGMENT 오류다', () => {
    const err = captureFormatError(() =>
      materialLotPrefix({ itemCode: '040101|00022S', qty: 1, businessDate: '2026-07-31', supplierCode: '100019' }),
    );
    expect(err.kind).toBe('SEGMENT');
  });

  it('공급사 코드에 비ASCII 문자가 섞이면 SEGMENT 오류다', () => {
    const err = captureFormatError(() =>
      materialLotPrefix({ itemCode: '040101-00022S', qty: 1, businessDate: '2026-07-31', supplierCode: '공급사001' }),
    );
    expect(err.kind).toBe('SEGMENT');
  });

  it('제품코드에 제어문자가 섞이면 SEGMENT 오류다', () => {
    const err = captureFormatError(() =>
      materialLotPrefix({ itemCode: '040101\t00022S', qty: 1, businessDate: '2026-07-31', supplierCode: '100019' }),
    );
    expect(err.kind).toBe('SEGMENT');
  });

  it('조립 길이가 64자를 넘으면 LENGTH 오류다', () => {
    const err = captureFormatError(() =>
      materialLotPrefix({
        itemCode: 'A'.repeat(30),
        qty: 1,
        businessDate: '2026-07-31',
        supplierCode: 'B'.repeat(30),
      }),
    );
    expect(err.kind).toBe('LENGTH');
  });
});

describe('parseMaterialLotNo', () => {
  it('만든 값을 되읽으면 같은 칸이 나온다(왕복)', () => {
    const prefix = materialLotPrefix({
      itemCode: '040101-00022S',
      qty: 12.5,
      businessDate: '2026-07-31',
      supplierCode: '100019',
    });
    expect(parseMaterialLotNo(`${prefix}0001`)).toEqual({
      itemCode: '040101-00022S',
      qty: '12.5',
      date: '260731',
      supplierCode: '100019',
      serial: 1,
    });
  });

  it('칸이 4개면 거절한다', () => {
    expect(() => parseMaterialLotNo('A|1|260731|100019')).toThrow(MaterialLotFormatError);
  });

  it('칸이 6개면 거절한다', () => {
    expect(() => parseMaterialLotNo('A|1|260731|100019|0001|extra')).toThrow(MaterialLotFormatError);
  });

  it('없는 날짜(260230)는 거절한다', () => {
    expect(() => parseMaterialLotNo('A|1|260230|100019|0001')).toThrow(MaterialLotFormatError);
  });

  it('없는 날짜(261301 — 13월)는 거절한다', () => {
    expect(() => parseMaterialLotNo('A|1|261301|100019|0001')).toThrow(MaterialLotFormatError);
  });

  it('없는 날짜(260732 — 31일 없는 달과 다른 32일)는 거절한다', () => {
    expect(() => parseMaterialLotNo('A|1|260732|100019|0001')).toThrow(MaterialLotFormatError);
  });

  it('번호 칸이 4자리 숫자가 아니면 거절한다 — 001', () => {
    expect(() => parseMaterialLotNo('A|1|260731|100019|001')).toThrow(MaterialLotFormatError);
  });

  it('번호 칸이 4자리 숫자가 아니면 거절한다 — 00001', () => {
    expect(() => parseMaterialLotNo('A|1|260731|100019|00001')).toThrow(MaterialLotFormatError);
  });

  it('번호 칸이 4자리 숫자가 아니면 거절한다 — abcd', () => {
    expect(() => parseMaterialLotNo('A|1|260731|100019|abcd')).toThrow(MaterialLotFormatError);
  });

  it('번호 칸 0000은 거절한다', () => {
    expect(() => parseMaterialLotNo('A|1|260731|100019|0000')).toThrow(MaterialLotFormatError);
  });

  it('정규형이 아닌 수량(12.50)도 파싱은 통과한다 — 비교하지 않는 칸이라 공급사 라벨에 관대하다', () => {
    expect(parseMaterialLotNo('A|12.50|260731|100019|0001').qty).toBe('12.50');
  });

  it('빈 칸(제품코드)은 거절한다', () => {
    expect(() => parseMaterialLotNo('|1|260731|100019|0001')).toThrow(MaterialLotFormatError);
  });

  it('빈 칸(공급사)은 거절한다', () => {
    expect(() => parseMaterialLotNo('A|1|260731||0001')).toThrow(MaterialLotFormatError);
  });
});

describe('splitMaterialLotNo (피처 008 R-5)', () => {
  const ROOT = '040101-00022S|1000|260731|100019|0001';
  const qty = (value: string) => new Prisma.Decimal(value);

  it('US1-3 수량 칸을 분할 수량으로 바꾸고 번호 칸에 -S1 을 붙인다 — 품목·날짜·공급사 칸은 그대로', () => {
    expect(splitMaterialLotNo(ROOT, qty('300'), [ROOT])).toBe('040101-00022S|300|260731|100019|0001-S1');
  });

  it('US1-5 같은 가족의 -S 최댓값 + 1 — 수량이 달라도, 중간 번호가 빠져도 센다', () => {
    const family = [ROOT, '040101-00022S|300|260731|100019|0001-S1', '040101-00022S|50|260731|100019|0001-S3'];
    expect(splitMaterialLotNo(ROOT, qty('200'), family)).toBe('040101-00022S|200|260731|100019|0001-S4');
  });

  it('원조 번호 칸이 같은 다른 수량의 LOT 과도 번호가 겹치지 않는다 — 가족은 수량을 가르지 않는다', () => {
    const other = '040101-00022S|500|260731|100019|0001';
    const family = [ROOT, other, '040101-00022S|300|260731|100019|0001-S1'];
    expect(splitMaterialLotNo(other, qty('300'), family)).toBe('040101-00022S|300|260731|100019|0001-S2');
  });

  it('소수 수량은 normalizeLotQty 표기 — 뒤 0 을 뗀다', () => {
    expect(splitMaterialLotNo(ROOT, qty('12.500'), [])).toBe('040101-00022S|12.5|260731|100019|0001-S1');
  });

  it('US5-3 분할 LOT 을 다시 나누면 -S1-S1 — 손자 번호는 자식 가족의 차례가 아니다', () => {
    const child = '040101-00022S|300|260731|100019|0001-S1';
    const family = [ROOT, child, '040101-00022S|20|260731|100019|0001-S1-S1-S1'];
    expect(splitMaterialLotNo(child, qty('50'), family)).toBe('040101-00022S|50|260731|100019|0001-S1-S1');
  });

  it('64자를 넘으면 원조 번호 칸 + 원조 기준 차례로 줄인다', () => {
    const deep = 'ITEM-CODE-13X|1000|260731|SUPPLIER10|0001-S1-S1-S1-S1-S1-S1-S1';
    const family = [deep, 'ITEM-CODE-13X|300|260731|SUPPLIER10|0001-S1'];
    const no = splitMaterialLotNo(deep, qty('123.456789'), family);
    expect(no).toBe('ITEM-CODE-13X|123.456789|260731|SUPPLIER10|0001-S2');
    expect(no.length).toBeLessThanOrEqual(64);
  });

  it('5칸이 아닌 옛 번호는 원번호-S{n}', () => {
    expect(splitMaterialLotNo('PIE2E-LOT', qty('100'), ['PIE2E-LOT', 'PIE2E-LOT-S1', 'PIE2E-LOT-S1-S1'])).toBe('PIE2E-LOT-S2');
  });

  it('조각 여럿 — 한 조각씩 매기며 만든 번호를 가족에 넣은 것과 같은 번호다(긴 번호와 짧은 번호가 섞여도)', () => {
    const deep = 'ITEM-CODE-13X|1000|260731|SUPPLIER10|0001-S1-S1-S1-S1-S1-S1-S1';
    const cases: [string, string[], string[]][] = [
      [ROOT, [ROOT, '040101-00022S|300|260731|100019|0001-S1', '040101-00022S|50|260731|100019|0001-S3'], ['25', '25', '12.5']],
      // 64자를 넘는 조각만 원조 기준 차례를 쓰고, 그 사이의 짧은 조각은 부모 기준 차례를 잇는다.
      [deep, [deep, 'ITEM-CODE-13X|300|260731|SUPPLIER10|0001-S1'], ['123.456789', '5', '123.456789', '5']],
      ['PIE2E-LOT', ['PIE2E-LOT', 'PIE2E-LOT-S1', 'PIE2E-LOT-S1-S1'], ['100', '100']],
    ];
    for (const [parent, family, qtys] of cases) {
      const seen = [...family];
      const oneByOne = qtys.map((value) => {
        const no = splitMaterialLotNo(parent, qty(value), seen);
        seen.push(no);
        return no;
      });
      expect(splitMaterialLotNos(parent, qtys.map(qty), family)).toEqual(oneByOne);
    }
    expect(splitMaterialLotNos(deep, ['123.456789', '5', '123.456789', '5'].map(qty), [deep, cases[1][1][1]])).toEqual([
      'ITEM-CODE-13X|123.456789|260731|SUPPLIER10|0001-S2',
      'ITEM-CODE-13X|5|260731|SUPPLIER10|0001-S1-S1-S1-S1-S1-S1-S1-S1',
      'ITEM-CODE-13X|123.456789|260731|SUPPLIER10|0001-S3',
      'ITEM-CODE-13X|5|260731|SUPPLIER10|0001-S1-S1-S1-S1-S1-S1-S1-S2',
    ]);
  });

  it('가족 조회 조건과 잠금 열쇠는 원조 번호 칸 기준이다', () => {
    expect(splitLotNoFamily('040101-00022S|300|260731|100019|0001-S1')).toEqual({
      lockKey: '040101-00022S|260731|100019|0001',
      startsWith: '040101-00022S|',
      contains: '|260731|100019|0001',
    });
    expect(splitLotNoFamily('PIE2E-LOT')).toEqual({ lockKey: 'PIE2E-LOT', startsWith: 'PIE2E-LOT-S', contains: '' });
  });
});
