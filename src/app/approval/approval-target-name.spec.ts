import { approvalTargetNames, targetKey } from './approval-target-name';
import { toApprovalTarget } from './approval.mapper';

/** 승인 대상 이름 — 「NONCONFORMANCE #1」 같은 내부 코드 대신 업무 번호를 낸다. */
describe('approvalTargetNames', () => {
  const prisma = {
    nonconformance: { findMany: jest.fn().mockResolvedValue([{ nonconformance_id: 1n, nonconformance_no: 'NC-20261028-001' }]) },
    stock_direct_registration: {
      findMany: jest.fn().mockResolvedValue([{ stock_direct_registration_id: 7n, registration_no: 'SDR-20261202-0001' }]),
    },
  };

  it('⭐ 품질 승인 대상은 「업무 이름 · 번호」, 못 찾거나 다른 유형은 「코드 #id」로 남는다', async () => {
    const names = await approvalTargetNames(prisma as never, [
      { target_type_code: 'NONCONFORMANCE', target_id: 1n },
      { target_type_code: 'NONCONFORMANCE', target_id: 2n },
      { target_type_code: 'PRODUCTION_RESULT', target_id: 5n },
    ]);
    const name = (type: string, id: bigint): string =>
      toApprovalTarget(type, id, names.get(targetKey(type, id))).displayName;

    expect(name('NONCONFORMANCE', 1n)).toBe('부적합 · NC-20261028-001');
    expect(name('NONCONFORMANCE', 2n)).toBe('NONCONFORMANCE #2');
    expect(name('PRODUCTION_RESULT', 5n)).toBe('PRODUCTION_RESULT #5');
  });

  it('재고 직접 등록은 「재고 직접 등록 · 등록번호」다(omf-all-around#376)', async () => {
    const names = await approvalTargetNames(prisma as never, [{ target_type_code: 'STOCK_DIRECT_REGISTRATION', target_id: 7n }]);
    expect(toApprovalTarget('STOCK_DIRECT_REGISTRATION', 7n, names.get(targetKey('STOCK_DIRECT_REGISTRATION', 7n))).displayName)
      .toBe('재고 직접 등록 · SDR-20261202-0001');
  });

  it('대상이 없는 유형은 조회하지 않는다', async () => {
    jest.clearAllMocks();
    await approvalTargetNames(prisma as never, [{ target_type_code: 'PRODUCTION_RESULT', target_id: 5n }]);
    expect(prisma.nonconformance.findMany).not.toHaveBeenCalled();
    expect(prisma.stock_direct_registration.findMany).not.toHaveBeenCalled();
  });
});
