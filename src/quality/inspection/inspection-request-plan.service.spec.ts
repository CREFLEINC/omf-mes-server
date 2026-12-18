import { PrismaService } from '../../prisma/prisma.service';
import { InspectionRequestPlanService } from './inspection-request-plan.service';

const fixture = (patch = {}) => {
  const row = { inspection_request_id: 1n, inspection_plan_version_id: 10n, version_no: 3, inspection_type_code: 'IQC', target_type_code: 'INBOUND_LOT', status_code: 'REQUESTED', item_id: 5n,
    inspection_plan_version: { plan_version: 1 }, inbound_lot: { plant: { timezone_code: 'Asia/Ho_Chi_Minh' } }, ...patch };
  const db = {
    $queryRaw: jest.fn().mockResolvedValue([{ inspection_request_id: 1n }]),
    inspection_request: { findUnique: jest.fn().mockResolvedValue(row), update: jest.fn().mockResolvedValue({}) },
    inspection_plan_version: {
      findMany: jest.fn().mockResolvedValue([{ inspection_plan_version_id: 20n, inspection_plan_id: 2n, plan_version: 2 }]),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ plan_version: 2 }),
    },
    inspection_result: { count: jest.fn().mockResolvedValue(0) },
    inspection_request_event: { create: jest.fn().mockResolvedValue({}) },
  };
  const service = new InspectionRequestPlanService(db as unknown as PrismaService);
  return { db, service, tx: db as unknown as Parameters<typeof service.apply>[0] };
};

describe('검사 대기 기준 최신판 적용', () => {
  it('오늘 유효한 확정판만 안내하고 조회로는 변경하지 않는다', async () => {
    const { service, db } = fixture();
    expect(await service.check(1)).toMatchObject({ available: true, currentVersionId: 10, latestVersionId: 20 });
    expect(db.inspection_plan_version.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status_code: 'CONFIRMED', effective_from: { lte: expect.any(Date) } }) }));
    expect(db.inspection_request.update).not.toHaveBeenCalled();
  });
  it('확인한 최신판을 연결하고 전후 버전과 적용자를 이력에 남긴다', async () => {
    const { service, db, tx } = fixture();
    expect(await service.apply(tx, 1, { versionNo: 3, inspectionPlanVersionId: 20 }, 7)).toMatchObject({ available: false, currentVersionId: 20, versionNo: 4 });
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.inspection_request.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ inspection_plan_version_id: 20n, updated_by: 7n }) }));
    expect(db.inspection_request_event.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ event_type_code: 'PLAN_VERSION_UPDATED', actor_user_id: 7n, summary_before: { inspectionPlanVersionId: 10, planVersion: 1 } }) }));
  });
  it.each(['COMPLETED', 'SKIPPED', 'CANCELLED'])('끝나거나 취소된 상태 %s 를 바꾸지 않는다', async (status_code) => {
    const { service, tx, db } = fixture({ status_code });
    await expect(service.apply(tx, 1, { versionNo: 3, inspectionPlanVersionId: 20 }, 7)).rejects.toThrow();
    expect(db.inspection_request.update).not.toHaveBeenCalled();
  });
  it('작성중 결과가 있으면 변경하지 않고 입력값을 보존한다', async () => {
    const { service, tx, db } = fixture(); db.inspection_result.count.mockResolvedValue(1);
    await expect(service.apply(tx, 1, { versionNo: 3, inspectionPlanVersionId: 20 }, 7)).rejects.toThrow();
    expect(db.inspection_request.update).not.toHaveBeenCalled();
  });
  it('중간에 의뢰나 최신 후보가 달라지면 변경하지 않는다', async () => {
    const { service, tx, db } = fixture();
    await expect(service.apply(tx, 1, { versionNo: 2, inspectionPlanVersionId: 20 }, 7)).rejects.toThrow();
    await expect(service.apply(tx, 1, { versionNo: 3, inspectionPlanVersionId: 30 }, 7)).rejects.toThrow();
    expect(db.inspection_request.update).not.toHaveBeenCalled();
  });
  it('이미 최신이거나 활성 기준이 모호하면 적용하지 않는다', async () => {
    const { service, db } = fixture({ inspection_plan_version_id: 20n });
    expect((await service.check(1)).available).toBe(false);
    db.inspection_plan_version.findMany.mockResolvedValue([]);
    expect((await service.check(1)).latestVersionId).toBeNull();
  });
});
