import type { Request } from 'express';

import { PrismaService } from '../prisma/prisma.service';
import { assertTerminalReadScope } from './terminal-read-policy';

const mobile = { terminalId: 1n, terminalCode: 'PDA-1', plantId: 3n, terminalTypeCode: 'MOBILE', equipmentId: null };

/** 단말 공장(3)의 창고는 29 다. */
const prisma = {
  warehouse: {
    findFirst: jest.fn(async ({ where }: { where: { warehouse_id: bigint; plant_id: bigint } }) =>
      (where.warehouse_id === 29n && where.plant_id === 3n ? { warehouse_id: 29n } : null)),
  },
} as unknown as PrismaService;

const read = (query: Record<string, unknown>) =>
  assertTerminalReadScope(prisma, { query, params: {} } as unknown as Request, 'GET /mdm/locations', mobile);

describe('단말 위치 목록 — 창고 없이 위치 코드로 찾기(omf-all-around#468)', () => {
  it('⭐ 창고 없이 단말 공장 위치 코드로 찾는다 — PDA 재고 이동의 위치 라벨 스캔', async () => {
    await expect(read({ locationCode: 'WH29-A01' })).resolves.toBeUndefined();
  });

  it('없는 코드 · 남의 공장 위치 코드도 막지 않는다 — 목록 서비스가 단말 공장으로 좁혀 빈 목록(「등록되어 있지 않습니다」)이 된다', async () => {
    await expect(read({ locationCode: 'NOPE' })).resolves.toBeUndefined();
    await expect(read({ locationCode: 'WH40-A01' })).resolves.toBeUndefined();
  });

  it('⭐ 번호로 집는 묶음 조회도 창고 없이 받는다 — 다른 공장 창고를 함께 주면 막는다', async () => {
    await expect(read({ locationIds: '71,72' })).resolves.toBeUndefined();
    await expect(read({ locationIds: '' })).rejects.toMatchObject({ status: 401 });
    await expect(read({ warehouseId: '30', locationIds: '71' })).rejects.toMatchObject({ status: 401 });
  });

  it('⛔ 창고도 위치 코드도 없으면 막는다', async () => {
    await expect(read({})).rejects.toMatchObject({ status: 401 });
    await expect(read({ locationCode: '  ' })).rejects.toMatchObject({ status: 401 });
  });

  it('창고를 주면 지금처럼 단말 공장 창고만 받는다 — 위치 코드가 같이 와도 창고로 판정한다', async () => {
    await expect(read({ warehouseId: '29' })).resolves.toBeUndefined();
    await expect(read({ warehouseId: '30', locationCode: 'WH29-A01' })).rejects.toMatchObject({ status: 401 });
  });
});

describe('단말 LOT 목록 — 번호로 집는 묶음 조회', () => {
  const readLots = async (query: Record<string, unknown>) => {
    const request = { query, params: {} } as unknown as Request;
    await assertTerminalReadScope(prisma, request, 'GET /trace/lots', mobile);
    return request.query;
  };

  it('⭐ 단말 공장이 언제나 걸리고, 다른 공장을 적거나 조건이 없으면 막는다', async () => {
    await expect(readLots({ lotIds: '7,8' })).resolves.toMatchObject({ lotIds: '7,8', plantId: 3 });
    await expect(readLots({ lotIds: '7', plantId: '4' })).rejects.toMatchObject({ status: 401 });
    await expect(readLots({})).rejects.toMatchObject({ status: 401 });
  });
});
