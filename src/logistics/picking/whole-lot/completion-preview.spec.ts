import { Prisma } from '@prisma/client';

import { tokenOf } from './completion-preview';

const draft = (lotId: bigint, locationId: bigint, qty: number) => ({ lotId, locationId, itemId: 1n, qty: new Prisma.Decimal(qty), recommended: true });

describe('출고 완료 미리보기 token (피처 021 R-6 · FR-013)', () => {
  it('US3-6 목록·방식·version 이 같으면 같은 token — 줄 순서와 상관없다', () => {
    expect(tokenOf('UNPICKED', [draft(1n, 10n, 100), draft(2n, 20n, 100)], 3)).toBe(tokenOf('UNPICKED', [draft(2n, 20n, 100), draft(1n, 10n, 100)], 3));
  });

  it('US3-6 LOT·위치·수량·방식·version 중 하나라도 다르면 다른 token', () => {
    const base = tokenOf('UNPICKED', [draft(1n, 10n, 100)], 3);
    expect(tokenOf('UNPICKED', [draft(3n, 10n, 100)], 3)).not.toBe(base);
    expect(tokenOf('UNPICKED', [draft(1n, 11n, 100)], 3)).not.toBe(base);
    expect(tokenOf('UNPICKED', [draft(1n, 10n, 90)], 3)).not.toBe(base);
    expect(tokenOf('PICKED', [draft(1n, 10n, 100)], 3)).not.toBe(base);
    expect(tokenOf('UNPICKED', [draft(1n, 10n, 100)], 4)).not.toBe(base);
  });
});
