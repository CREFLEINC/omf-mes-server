import type { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import type { PrismaService } from '../../prisma/prisma.service';
import { assertJudgmentChange, shipmentAcceptReason, storedJudgedMeasurements } from './inspection-result-write-rules';
import { assertJudgmentChangeReason, expectedJudgment, judgmentChangeReasonOf, remarksWithJudgmentChange } from './inspection-rules';

/** omf-all-around#125 — IQC 판정은 합격판정개수 기준 자동 판정과 다르면 변경 사유가 필요하다(장부 P-70). */
const qty = (rejectedQty: number, heldQty = 0) => ({ acceptedQty: 100 - rejectedQty - heldQty, rejectedQty, heldQty });

function errorOf(run: () => unknown): ContractException {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractException);
    return error as ContractException;
  }
  throw new Error('던지지 않았다');
}

describe('expectedJudgment', () => {
  it.each([
    [qty(0), 'ACCEPTED'],
    [qty(5), 'ACCEPTED'],
    [qty(6), 'REJECTED'],
    [qty(3, 2), 'HELD'],
    [qty(10, 2), 'REJECTED'],
  ])('합격판정개수 5 · %o → %s', (quantities, expected) => {
    expect(expectedJudgment(quantities, 5)).toBe(expected);
  });

  it('합격판정개수 0 이면 불합격 1 부터 불합격이다', () => {
    expect(expectedJudgment(qty(1), 0)).toBe('REJECTED');
    expect(expectedJudgment(qty(0), 0)).toBe('ACCEPTED');
  });

  it('합격판정개수가 없으면 자동 판정이 없다', () => {
    expect(expectedJudgment(qty(10), null)).toBeNull();
  });
});

describe('assertJudgmentChangeReason', () => {
  it('자동 판정과 다른데 사유가 없으면 400 judgmentChangeReason REQUIRED — 기준을 말한다', () => {
    const error = errorOf(() => assertJudgmentChangeReason(qty(10), 'ACCEPTED', 5, undefined));
    expect(error.errors[0]).toMatchObject({ field: 'judgmentChangeReason', code: 'REQUIRED' });
    expect(error.errors[0].message).toContain('합격판정개수(5)');
  });

  it('공백만인 사유는 없는 것이다', () => {
    expect(() => assertJudgmentChangeReason(qty(0, 2), 'ACCEPTED', 5, '   ')).toThrow(ContractException);
  });

  it('사유가 있으면 다듬어 돌려준다', () => {
    expect(assertJudgmentChangeReason(qty(10), 'ACCEPTED', 5, '  재확인 결과 사용 가능 ')).toBe('재확인 결과 사용 가능');
  });

  it('자동 판정과 같으면 사유를 버린다', () => {
    expect(assertJudgmentChangeReason(qty(10), 'REJECTED', 5, '무시')).toBeUndefined();
    expect(assertJudgmentChangeReason(qty(3), 'ACCEPTED', 5, undefined)).toBeUndefined();
  });

  it('합격판정개수가 없으면 보지 않는다', () => {
    expect(assertJudgmentChangeReason(qty(10), 'ACCEPTED', null, undefined)).toBeUndefined();
  });
});

describe('remarksWithJudgmentChange', () => {
  it('사유를 맨 앞에, 원래 비고를 다음 줄에 둔다', () => {
    expect(remarksWithJudgmentChange('사유', '비고')).toBe('[판정 변경 사유] 사유\n비고');
    expect(remarksWithJudgmentChange('사유', null)).toBe('[판정 변경 사유] 사유');
    expect(remarksWithJudgmentChange('사유', '')).toBe('[판정 변경 사유] 사유');
  });
});

describe('assertJudgmentChange', () => {
  function db(type: string, acceptanceNumber: number | null | undefined) {
    return {
      inspection_request: {
        findUnique: jest.fn().mockResolvedValue({
          inspection_type_code: type,
          inspection_plan_version: acceptanceNumber === undefined ? null : { acceptance_number: acceptanceNumber },
        }),
      },
    } as unknown as Prisma.TransactionClient;
  }

  it.each(['IQC', 'OQC'])('%s · 합격판정개수 5 · 불합격 10 + 합격 → 400 (#125·#126)', async (type) => {
    await expect(
      assertJudgmentChange(db(type, 5), 1n, { ...qty(10), judgment: 'ACCEPTED', reason: undefined }),
    ).rejects.toBeInstanceOf(ContractException);
  });

  it('OQC · 사유가 있으면 다듬은 사유를 돌려준다 (#126)', async () => {
    await expect(
      assertJudgmentChange(db('OQC', 5), 1n, { ...qty(10), judgment: 'ACCEPTED', reason: '  고객 특채 승인  ' }),
    ).resolves.toBe('고객 특채 승인');
  });

  it.each([
    ['OQC', null],
    ['IQC', null],
    ['IQC', undefined],
  ])('%s · 합격판정개수 %s 는 보지 않는다', async (type, acceptanceNumber) => {
    await expect(
      assertJudgmentChange(db(type, acceptanceNumber), 1n, { ...qty(10), judgment: 'ACCEPTED', reason: undefined }),
    ).resolves.toBeUndefined();
  });
});

/*
 * omf-all-around#264 — AQL 버전은 기타 항목 불량 수를 표의 Ac 와 견주고, 치수(수치) 항목은 하나라도 불합격이면
 * 수량과 상관없이 불합격이다(사용자 결정 2026-11-12).
 */
describe('assertJudgmentChange — AQL 치수 항목', () => {
  const { Prisma: P } = jest.requireActual<typeof import('@prisma/client')>('@prisma/client');
  function aqlDb(numericSpecs: { id: number; acceptance: number | null }[], versionAcceptance: number | null = null) {
    return {
      inspection_request: {
        findUnique: jest.fn().mockResolvedValue({
          inspection_type_code: 'IQC',
          target_qty: new P.Decimal(770),
          inspection_plan_version: {
            sampling_method_code: 'AQL',
            aql_value: new P.Decimal(0.4),
            aql_inspection_level_code: 'G-II',
            acceptance_number: versionAcceptance,
          },
        }),
      },
      inspection_item_spec: {
        findMany: jest.fn().mockImplementation(({ where }: { where: { inspection_item_spec_id: { in: bigint[] } } }) =>
          Promise.resolve(
            numericSpecs
              .filter((s) => where.inspection_item_spec_id.in.includes(BigInt(s.id)))
              .map((s) => ({ inspection_item_spec_id: BigInt(s.id), acceptance_number: s.acceptance })),
          ),
        ),
        // XRF 항목이 없다.
        count: jest.fn().mockResolvedValue(0),
      },
    } as unknown as Prisma.TransactionClient;
  }
  const rejectedAt = (id: number) => ({ inspectionItemSpecId: id, judgmentCode: 'REJECTED' });

  it('치수 항목이 불합격이면 불합격 수량이 Ac(1) 이하여도 합격 확정에 사유가 필요하다', async () => {
    await expect(
      assertJudgmentChange(aqlDb([{ id: 1, acceptance: null }]), 1n, {
        ...qty(1),
        judgment: 'ACCEPTED',
        reason: undefined,
        measurements: () => [rejectedAt(1)],
      }),
    ).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          field: 'judgmentChangeReason',
          message: expect.stringContaining('치수 항목이 불합격'),
        }),
      ],
    });
  });

  it('치수가 아닌 항목의 불량은 Ac(1) 이하면 합격이다', async () => {
    await expect(
      assertJudgmentChange(aqlDb([]), 1n, {
        ...qty(1),
        judgment: 'ACCEPTED',
        reason: undefined,
        measurements: () => [rejectedAt(2)],
      }),
    ).resolves.toBeUndefined();
  });

  it('치수 항목도 항목의 합격판정개수 이하 불합격 시료면 불합격이 아니다', async () => {
    await expect(
      assertJudgmentChange(aqlDb([{ id: 1, acceptance: 1 }]), 1n, {
        ...qty(1),
        judgment: 'ACCEPTED',
        reason: undefined,
        measurements: () => [rejectedAt(1)],
      }),
    ).resolves.toBeUndefined();
  });

  it('항목 허용 수가 없으면 버전의 합격판정개수로 견준다', async () => {
    await expect(
      assertJudgmentChange(aqlDb([{ id: 1, acceptance: null }], 1), 1n, {
        ...qty(1),
        judgment: 'ACCEPTED',
        reason: undefined,
        measurements: () => [rejectedAt(1)],
      }),
    ).resolves.toBeUndefined();
  });

  /* `:confirm` 은 본문에 측정값이 없다 — 저장된 측정값을 읽어 같은 규칙으로 잰다. */
  it('저장된 측정값으로 치수 불합격을 판정한다(:confirm 경로)', async () => {
    const tx = {
      inspection_measurement: {
        findMany: jest.fn().mockResolvedValue([{ inspection_item_spec_id: 1n, judgment_code: 'REJECTED' }]),
      },
    } as unknown as Prisma.TransactionClient;

    await expect(
      assertJudgmentChange(aqlDb([{ id: 1, acceptance: null }]), 1n, {
        ...qty(1),
        judgment: 'ACCEPTED',
        reason: undefined,
        measurements: () => storedJudgedMeasurements(tx, 8n),
      }),
    ).rejects.toMatchObject({ errors: [expect.objectContaining({ field: 'judgmentChangeReason' })] });
    expect(tx.inspection_measurement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { inspection_result_id: 8n } }),
    );
  });
});

/** 사용자 결정 2026-12-17 — XRF 원소 불합격의 합격 확정은 검사 유형 · 합격판정개수와 상관없이 사유가 필요하다. */
describe('assertJudgmentChange — XRF 원소 불합격', () => {
  function pqcDb(xrfRejected: boolean) {
    return {
      inspection_request: {
        findUnique: jest.fn().mockResolvedValue({ inspection_type_code: 'PQC', target_qty: null, inspection_plan_version: null }),
      },
      inspection_item_spec: { count: jest.fn().mockResolvedValue(xrfRejected ? 1 : 0) },
    } as unknown as Prisma.TransactionClient;
  }
  const rejectedPart = () => [{ inspectionItemSpecId: 1, judgmentCode: 'REJECTED' }];

  it('PQC 도 XRF 불합격 부위가 있으면 합격 확정에 사유가 필요하다', async () => {
    await expect(
      assertJudgmentChange(pqcDb(true), 1n, { ...qty(0), judgment: 'ACCEPTED', reason: ' ', measurements: rejectedPart }),
    ).rejects.toMatchObject({ errors: [{ field: 'judgmentChangeReason', code: 'REQUIRED' }] });
    await expect(
      assertJudgmentChange(pqcDb(true), 1n, { ...qty(0), judgment: 'ACCEPTED', reason: ' 특채 ', measurements: rejectedPart }),
    ).resolves.toBe('특채');
  });

  it('불합격 · 보류 확정이면 사유를 보지 않는다', async () => {
    for (const judgment of ['REJECTED', 'HELD']) {
      await expect(assertJudgmentChange(pqcDb(true), 1n, { ...qty(0), judgment, reason: undefined, measurements: rejectedPart })).resolves.toBeUndefined();
    }
  });
});

describe('assertJudgmentChange — PQC 를 합격으로 바꿀 때 (#533)', () => {
  function pqcDb(acceptanceNumber: number | null) {
    return {
      inspection_request: {
        findUnique: jest.fn().mockResolvedValue({
          inspection_type_code: 'PQC', target_qty: null, inspection_plan_version: { acceptance_number: acceptanceNumber },
        }),
      },
      inspection_item_spec: { count: jest.fn().mockResolvedValue(0) },
    } as unknown as Prisma.TransactionClient;
  }
  const judge = (acceptanceNumber: number | null, q: ReturnType<typeof qty>, input: { judgment?: string; reason?: string; item?: string } = {}) =>
    assertJudgmentChange(pqcDb(acceptanceNumber), 1n, {
      ...q, judgment: input.judgment ?? 'ACCEPTED', reason: input.reason,
      measurements: () => [{ inspectionItemSpecId: 1, judgmentCode: input.item ?? 'ACCEPTED' }],
    });
  const required = { errors: [{ field: 'judgmentChangeReason', code: 'REQUIRED' }] };

  it('허용 수 초과 · 보류 수량 · 항목 NG 는 사유가 없으면 400', async () => {
    await expect(judge(2, qty(3))).rejects.toMatchObject(required);
    await expect(judge(null, qty(1))).rejects.toMatchObject(required);
    await expect(judge(2, qty(0, 3))).rejects.toMatchObject(required);
    await expect(judge(2, qty(0), { item: 'REJECTED', reason: '  ' })).rejects.toMatchObject(required);
  });

  it('사유가 있으면 다듬어 돌려준다', async () => {
    await expect(judge(2, qty(3), { reason: ' 재확인 ' })).resolves.toBe('재확인');
  });

  it('자동 판정이 합격이거나 불합격 · 보류로 확정하면 사유를 보지 않는다', async () => {
    await expect(judge(2, qty(2))).resolves.toBeUndefined();
    for (const judgment of ['REJECTED', 'HELD']) await expect(judge(2, qty(0), { judgment })).resolves.toBeUndefined();
  });
});

describe('shipmentAcceptReason — 출하 지시 OQC (#533)', () => {
  const db = (kinds: { others?: number; numericAcceptance?: number | null }) => ({
    inspection_request: { findUnique: jest.fn().mockResolvedValue({ inspection_plan_version: { acceptance_number: null } }) },
    inspection_item_spec: {
      count: jest.fn().mockResolvedValue(kinds.others ?? 0),
      findMany: jest.fn().mockResolvedValue(
        kinds.numericAcceptance === undefined ? [] : [{ inspection_item_spec_id: 1n, acceptance_number: kinds.numericAcceptance }],
      ),
    },
  }) as unknown as PrismaService;
  const input = (judgment: string, reason?: string, judgmentCode = 'REJECTED') =>
    ({ requestId: 1n, judgment, reason, measured: [{ inspectionItemSpecId: 1, judgmentCode }] });

  it('NG 항목이 있는 합격은 사유가 없으면 400, 있으면 다듬어 돌려준다', async () => {
    await expect(shipmentAcceptReason(db({ others: 1 }), input('ACCEPTED'))).rejects.toMatchObject({
      errors: [{ field: 'judgmentChangeReason', code: 'REQUIRED' }],
    });
    await expect(shipmentAcceptReason(db({ others: 1 }), input('ACCEPTED', ' 재확인 '))).resolves.toBe('재확인');
  });

  it('수치 항목은 허용 수를 넘은 NG 만 본다', async () => {
    await expect(shipmentAcceptReason(db({ numericAcceptance: null }), input('ACCEPTED'))).rejects.toBeInstanceOf(ContractException);
    await expect(shipmentAcceptReason(db({ numericAcceptance: 1 }), input('ACCEPTED'))).resolves.toBeUndefined();
  });

  it('NG 가 없거나 불합격 · 보류 판정이면 보지 않는다', async () => {
    await expect(shipmentAcceptReason(db({ others: 1 }), input('ACCEPTED', undefined, 'ACCEPTED'))).resolves.toBeUndefined();
    await expect(shipmentAcceptReason(db({ others: 1 }), input('REJECTED'))).resolves.toBeUndefined();
  });
});

describe('judgmentChangeReasonOf', () => {
  it('비고 맨 앞 줄의 사유만 읽는다', () => {
    expect(judgmentChangeReasonOf(remarksWithJudgmentChange('재확인', '현장 비고'))).toBe('재확인');
    expect(judgmentChangeReasonOf('현장 비고')).toBeUndefined();
    expect(judgmentChangeReasonOf(null)).toBeUndefined();
  });
});
