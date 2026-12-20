import { LocationStructureService } from './location-structure.service';
import { PrismaService } from '../../prisma/prisma.service';
import { LocationService } from './location.service';

describe('location soft deletion', () => {
  const setup = (stock: object | null) => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([{ location_id: 1n }, { location_id: 2n }]),
      inventory_balance: { findFirst: jest.fn().mockResolvedValue(stock) },
      location: { updateMany: jest.fn().mockResolvedValue({ count: 2 }), findFirst: jest.fn().mockResolvedValue({ location_id: 3n }) },
      production_line: { findFirst: jest.fn().mockResolvedValue(null) },
      work_order: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const db = {
      location: { findUnique: jest.fn().mockResolvedValue({ system_role_code: null }) },
      $transaction: (fn: (value: typeof tx) => Promise<void>) => fn(tx),
    };
    return { tx, service: new LocationStructureService(db as unknown as PrismaService, {} as LocationService) };
  };
  it('keeps history references and marks the empty branch deleted and inactive', async () => {
    const { service, tx } = setup(null);
    await service.remove(1);
    expect(tx.location.updateMany).toHaveBeenCalledWith({
      where: { location_id: { in: [1n, 2n] } },
      data: { is_deleted: true, is_active: false, version_no: { increment: 1 } },
    });
  });
  it('rejects a branch with remaining stock', async () => {
    const { service, tx } = setup({ inventory_balance_id: 1n });
    await expect(service.remove(1)).rejects.toThrow();
    expect(tx.location.updateMany).not.toHaveBeenCalled();
  });
});
