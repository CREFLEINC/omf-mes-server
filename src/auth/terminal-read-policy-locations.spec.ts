import type { Request } from 'express';

import { PrismaService } from '../prisma/prisma.service';
import { assertTerminalReadScope } from './terminal-read-policy';

const mobile = { terminalId: 1n, terminalCode: 'PDA-1', plantId: 3n, terminalTypeCode: 'MOBILE', equipmentId: null };

/** 단말 공장(3)의 창고는 29, 위치 코드 `WH29-A01` 은 그 창고에 있고 `WH40-A01` 은 다른 공장(4) 창고에 있다. */
const PLANT_OF_CODE: Record<string, bigint> = { 'WH29-A01': 3n, 'WH40-A01': 4n };
const prisma = {
  warehouse: {
    findFirst: jest.fn(async ({ where }: { where: { warehouse_id: bigint; plant_id: bigint } }) =>
      (where.warehouse_id === 29n && where.plant_id === 3n ? { warehouse_id: 29n } : null)),
  },
  location: {
    findFirst: jest.fn(async ({ where }: { where: { location_code: string } }) => {
      const plantId = PLANT_OF_CODE[where.location_code];
      return plantId === undefined ? null : { warehouse: { plant_id: plantId } };
    }),
  },
} as unknown as PrismaService;

const read = (query: Record<string, unknown>) =>
  assertTerminalReadScope(prisma, { query, params: {} } as unknown as Request, 'GET /mdm/locations', mobile);

describe('단말 위치 목록 — 창고 없이 위치 코드로 찾기(omf-all-around#468)', () => {
  it('⭐ 창고 없이 단말 공장 위치 코드로 찾는다 — PDA 재고 이동의 위치 라벨 스캔', async () => {
    await expect(read({ locationCode: 'WH29-A01' })).resolves.toBeUndefined();
  });

  it('없는 위치 코드는 막지 않는다 — 빈 목록으로 「찾지 못했습니다」를 보인다', async () => {
    await expect(read({ locationCode: 'NOPE' })).resolves.toBeUndefined();
  });

  it('⛔ 다른 공장 위치 코드는 막는다', async () => {
    await expect(read({ locationCode: 'WH40-A01' })).rejects.toMatchObject({ status: 401 });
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
