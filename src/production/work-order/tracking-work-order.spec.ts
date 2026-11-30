import { isTrackingSystemWorkOrder } from './tracking-work-order';

const db = (row: unknown) => ({ work_order: { findUnique: jest.fn().mockResolvedValue(row) } }) as never;

describe('연동 W/O 판정 (피처 020 T010 · R-3)', () => {
  it('T010 계획이 연동 자동 생성이면 연동 W/O', async () => {
    expect(await isTrackingSystemWorkOrder(db({ production_plan: { created_automatically: true } }), 1n)).toBe(true);
  });

  it('T010 사람이 세운 계획·계획 없음·없는 W/O 는 연동 W/O 가 아니다', async () => {
    expect(await isTrackingSystemWorkOrder(db({ production_plan: { created_automatically: false } }), 1n)).toBe(false);
    expect(await isTrackingSystemWorkOrder(db({ production_plan: null }), 1n)).toBe(false);
    expect(await isTrackingSystemWorkOrder(db(null), 1n)).toBe(false);
  });
});
