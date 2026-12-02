import { ContractException } from '../../common/errors';
import { assertWipInput, producedProcessOf } from './wip-input';

function prisma(seed: { workOrderProcess?: bigint; registrationProcess?: bigint | null }) {
  return {
    work_order: { findUnique: async () => (seed.workOrderProcess === undefined ? null : { routing_operation: { process_id: seed.workOrderProcess } }) },
    stock_direct_registration: {
      findUnique: async () => (seed.registrationProcess === undefined ? null : { source_process_id: seed.registrationProcess }),
    },
    routing_operation: { findMany: async () => [{ operation_seq: 10, process_id: 101n }] },
  } as never;
}

const WO = { item_id: 1n, routing_operation: { routing_id: 70n, operation_seq: 20 } };

describe('반제품 투입 판정 — 만든 공정', () => {
  it('W/O 반제품은 그 W/O 공정이다(종전)', async () => {
    expect(await producedProcessOf(prisma({ workOrderProcess: 101n }), { source_type_code: 'WORK_ORDER', source_id: 5n })).toBe(101n);
  });

  it('재고 직접 등록 반제품은 등록 기록의 출처 공정이다(omf-all-around#376)', async () => {
    expect(await producedProcessOf(prisma({ registrationProcess: 101n }), { source_type_code: 'STOCK_DIRECT_REGISTRATION', source_id: 11n })).toBe(101n);
  });

  it('다른 원천은 받지 않는다', async () => {
    expect(await producedProcessOf(prisma({}), { source_type_code: 'LOT_SPLIT', source_id: 1n })).toBeNull();
  });

  it('직접 등록 반제품 — 투입 W/O 의 바로 앞 공정이면 통과, 다른 공정이면 거절', async () => {
    const lot = { item_id: 1n, source_type_code: 'STOCK_DIRECT_REGISTRATION', source_id: 11n };
    await expect(assertWipInput(prisma({ registrationProcess: 101n }), WO, lot)).resolves.toBeUndefined();
    await expect(assertWipInput(prisma({ registrationProcess: 999n }), WO, lot)).rejects.toBeInstanceOf(ContractException);
  });
});
