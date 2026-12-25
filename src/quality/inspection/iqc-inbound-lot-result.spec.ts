import { ContractException } from '../../common/errors';
import type { PrismaService } from '../../prisma/prisma.service';
import { prepareInboundLotWrite } from './iqc-inbound-lot-result';

/** 입하 LOT 결과의 매칭 칸(omf-all-around#493 — 빈 배열은 매칭 없는 임시 저장). 지어낸 값만 쓴다. */
const dbOf = (owned = 1) => ({
  inspection_request: {
    findUnique: jest.fn().mockResolvedValue({ inspection_request_id: 501n, target_type_code: 'INBOUND_LOT', inbound_lot_id: 9n, confirm_cycle: 0 }),
  },
  lot: { count: jest.fn().mockResolvedValue(owned) },
}) as unknown as PrismaService;

describe('prepareInboundLotWrite', () => {
  it('빈 배열은 매칭 없는 임시 저장으로 받는다 — 매칭을 비운다', async () => {
    await expect(prepareInboundLotWrite(dbOf(), 501n, [])).resolves.toEqual({ confirmCycle: 0, matchedLotIds: [] });
    await expect(prepareInboundLotWrite(dbOf(), 501n, [], 'update')).resolves.toMatchObject({ matchedLotIds: [] });
  });

  it('⛔ 만들기에서 칸을 빼면 400 MATCHED_LOT_REQUIRED 다', async () => {
    await expect(prepareInboundLotWrite(dbOf(), 501n, undefined)).rejects.toBeInstanceOf(ContractException);
  });

  it('고친 매칭은 그 입하 LOT 소속만 받는다', async () => {
    await expect(prepareInboundLotWrite(dbOf(1), 501n, [11])).resolves.toMatchObject({ matchedLotIds: [11n] });
    await expect(prepareInboundLotWrite(dbOf(0), 501n, [99])).rejects.toBeInstanceOf(ContractException);
  });
});
