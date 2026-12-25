import { remarkOf } from './day-tables';

describe('remarkOf — 합친 전표의 비고', () => {
  it('문서번호 하나면 그대로, 여럿이면 첫 번호와 나머지 수다 — 같은 번호는 한 번 센다', () => {
    expect(remarkOf(['WO-20261225-0027'], 20)).toBe('WO-20261225-0027');
    expect(remarkOf(['WO-20261225-0027', 'WO-20261225-0031', 'WO-20261225-0027', 'WO-20261225-0040'], 20)).toBe('WO-20261225-0027 +2');
  });

  it('칸보다 길면 번호를 줄이고 나머지 수는 남긴다', () => {
    const numbers = Array.from({ length: 121 }, (_, index) => `WO-20261225-${String(index).padStart(4, '0')}`);
    expect(remarkOf(numbers, 20)).toBe('WO-20261225-000 +120');
  });
});
