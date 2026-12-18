import { PrismaService } from '../../prisma/prisma.service';
import { NumberingService } from '../../core/numbering';
import { InspectionPlanService } from './inspection-plan.service';

describe('검사 기준 XRF 필터', () => {
  const fixture = () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ inspection_plan_id: 10n }]), inspection_plan: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) } };
    return { prisma, service: new InspectionPlanService(prisma as unknown as PrismaService, null as unknown as NumberingService) };
  };
  it('체크하지 않으면 XRF 추가 조회 없이 전체 기준을 조회한다', async () => {
    const { prisma, service } = fixture(); await service.list({});
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.inspection_plan.count).toHaveBeenCalledWith(expect.objectContaining({ where: expect.not.objectContaining({ inspection_plan_id: expect.anything() }) }));
  });
  it('체크하면 목록과 건수 조회 모두 같은 XRF 조건을 받는다', async () => {
    const { prisma, service } = fixture(); await service.list({ hasXrf: true, q: 'SAMPLE' });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const where = prisma.inspection_plan.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ inspection_plan_id: { in: [10n] }, is_active: true });
    expect(prisma.inspection_plan.count).toHaveBeenCalledWith({ where });
  });
});
