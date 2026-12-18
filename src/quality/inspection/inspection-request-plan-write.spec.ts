import { lockInspectionPlanForWrite } from './inspection-request-plan-write';
const fixture = () => {
  const db = { $queryRaw: jest.fn().mockResolvedValue([{ version_no: 4, inspection_plan_version_id: 20n, status_code: 'REQUESTED' }]), inspection_item_spec: { count: jest.fn().mockResolvedValue(2) } };
  return { db, tx: db as unknown as Parameters<typeof lockInspectionPlanForWrite>[0] };
};
describe('기준 적용과 결과 저장 경합', () => {
  it('잠금 뒤 현재 기준에 속한 측정 항목인지 확인한다', async () => {
    const { db, tx } = fixture(); await lockInspectionPlanForWrite(tx, 1, [21, 22], 4);
    expect(db.inspection_item_spec.count).toHaveBeenCalledWith({ where: { inspection_item_spec_id: { in: [21n, 22n] }, inspection_plan_version_id: 20n } });
  });
  it('기준이 바뀐 뒤 옛 의뢰 버전으로 저장하면 막는다', async () => {
    const { tx } = fixture(); await expect(lockInspectionPlanForWrite(tx, 1, [11, 12], 3)).rejects.toThrow();
  });
  it('If-Match 가 없어도 예전 기준의 측정 항목이면 저장을 막는다', async () => {
    const { db, tx } = fixture(); db.inspection_item_spec.count.mockResolvedValue(0);
    await expect(lockInspectionPlanForWrite(tx, 1, [11, 12])).rejects.toThrow();
  });
  it('다른 사람이 먼저 판정을 확정했으면 저장하지 않는다', async () => {
    const { db, tx } = fixture(); db.$queryRaw.mockResolvedValue([{ version_no: 4, inspection_plan_version_id: 20n, status_code: 'COMPLETED' }]);
    await expect(lockInspectionPlanForWrite(tx, 1, [], 4)).rejects.toThrow();
  });
});
