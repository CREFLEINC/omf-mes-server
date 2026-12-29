import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { NO_RESULTS } from '../work-order/work-order-progress';
import { ProductionResultCorrect, ProductionResultCorrectService } from './production-result-correct.service';
import { ProductionResultService } from './production-result.service';

const ORIGINAL_ID = 7000;
const WORK_ORDER = 900;
const OCCURRED_AT = new Date('2026-09-06T01:30:00.000Z');
const CORRECT_NO = 'PR-260906-0009';

type Row = Record<string, unknown>;

/** 뷰 매퍼가 읽는 칸을 다 채운 원본 행. `create` 가 받은 `data` 를 그 위에 얹는다. */
function originalRow(overrides: Row = {}): Row {
  return {
    production_result_id: BigInt(ORIGINAL_ID),
    production_result_no: 'PR-260906-0001',
    work_order_id: BigInt(WORK_ORDER),
    work_session_id: null,
    result_sequence: 1,
    corrects_production_result_id: null,
    good_qty: new Prisma.Decimal(10),
    defect_qty: new Prisma.Decimal(2),
    hold_qty: new Prisma.Decimal(0),
    scrap_qty: new Prisma.Decimal(0),
    rework_qty: new Prisma.Decimal(0),
    uom_id: 3n,
    result_source_code: 'MANUAL',
    occurred_at: OCCURRED_AT,
    recorded_at: new Date('2026-09-06T02:00:00.000Z'),
    // ⭐ 사건 칸 열이 «아니다» — 원본의 지연 사유가 정정본의 사유가 되지 않는다.
    late_entry_reason_code: 'SHIFT_HANDOVER',
    worker_id: 55n,
    equipment_id: null,
    mold_id: null,
    shift_id: null,
    terminal_id: null,
    status_code: 'CONFIRMED',
    remarks: null,
    correct_reason_code: null,
    idempotency_key: 'idem-0',
    created_by: 9n,
    ...overrides,
  };
}

interface StubOptions {
  original?: Row;
  /** W/O 상태 — 없으면 진행 중이다. */
  workOrderStatus?: string;
  /** 원본의 LOT 배분(LOT id 순). 없으면 0건이다. */
  originalAllocations?: { lot_id: bigint; allocated_qty: Prisma.Decimal; uom_id: bigint }[];
  /** LOT 이력 검사가 돌려줄 깃발. 없으면 모두 거짓이다. */
  history?: Partial<Record<'shipped' | 'split' | 'received' | 'consumed', boolean>>;
  /** 재고 단위의 소수 자릿수. */
  decimalScale?: number;
  /** 고른 LOT 의 슬롯 조회 결과 — null 이면 이 W/O 의 슬롯이 아니다. */
  slot?: { lifecycle_status_code: string } | null;
  maxSequence?: number | null;
  missing?: boolean;
  /** 원본을 가리키는 정정본 수. 없으면 0 이다. */
  correctedCount?: number;
  /** 원본의 유형별 내역(FIELD 기록). 없으면 0건이다. */
  originalDefects?: Row[];
}

function stub(options: StubOptions = {}) {
  const original = options.original ?? originalRow();
  const created: Row[] = [];
  const updated: Row[] = [];
  const allocated: Row[] = [];
  const defectsWritten: Row[] = [];
  const audits: Row[] = [];
  const sequenceWheres: Row[] = [];
  const numbered: unknown[][] = [];
  /** 부른 «차례» — 자물쇠 순서와 채번 위치가 판정 대상이다. */
  const order: string[] = [];

  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('');
      // 마감 허용 범위 % — 정책이 없는 공장이다.
      if (sql.includes('close_tolerance_pct') || sql.includes('SUM(a.allocated_qty)')) return Promise.resolve([]);
      // 최종 마감 판정(피처 017) — W/O 를 FOR SHARE 로 읽는다. 최종 마감 전 W/O 다.
      if (sql.includes('work_order_final_close')) {
        order.push('final-close-check');
        return Promise.resolve([{ finalized: false }]);
      }
      if (sql.includes('FROM trace.lot WHERE')) {
        order.push('lock-lots');
        return Promise.resolve([]);
      }
      if (sql.includes('shipment_lot_allocation')) {
        order.push('lot-history');
        // LOT 목록은 «배열» 값이다 — 앞에 「센 투입」 조건 조각(`countedConsumption`)이 끼어 자리가 밀린다.
        const lotIds = values.find((value): value is bigint[] => Array.isArray(value)) ?? [];
        return Promise.resolve(lotIds.map((lot_id) => ({
          lot_id, shipped: false, split: false, received: false, consumed: false, ...options.history,
        })));
      }
      if (sql.includes('CROSS JOIN LATERAL')) {
        order.push('oqc-judgment');
        return Promise.resolve([]);
      }
      const workOrderLock = sql.includes('production.work_order');
      order.push(workOrderLock ? 'lock-work-order' : 'lock-result');
      return Promise.resolve(
        workOrderLock
          ? [
              {
                status_code: options.workOrderStatus ?? 'IN_PROGRESS',
                released_at: new Date('2026-09-06T00:00:00.000Z'),
                version_no: 1,
                order_qty: new Prisma.Decimal(100),
                planned_start_at: null,
                planned_end_at: null,
              },
            ]
          : [{ production_result_id: BigInt(ORIGINAL_ID) }],
      );
    },
    production_result: {
      // 배분 체인은 `select` 로 묻는다 — 원본은 정정 대상의 첫 고리다.
      findUniqueOrThrow: ({ select }: { select?: Row }) =>
        Promise.resolve(select === undefined ? original : {
          corrects_production_result_id: null, production_result_lot_allocation: options.originalAllocations ?? [],
        }),
      count: () => Promise.resolve(options.correctedCount ?? 0),
      aggregate: ({ where, _sum }: { where: Row; _sum?: unknown }) => {
        // 응답의 W/O 누계(`workOrderProgress`)는 합만 묻는다 — 순번 질의와 가른다.
        if (_sum !== undefined) return Promise.resolve({ _sum: NO_RESULTS });
        sequenceWheres.push(where);
        return Promise.resolve({ _max: { result_sequence: options.maxSequence ?? null } });
      },
      update: ({ data }: { data: Row }) => {
        updated.push(data);
        return Promise.resolve({});
      },
      create: ({ data }: { data: Row }) => {
        created.push(data);
        return Promise.resolve({
          ...original,
          ...data,
          good_qty: new Prisma.Decimal(data.good_qty as number),
          defect_qty: new Prisma.Decimal(data.defect_qty as number),
          hold_qty: new Prisma.Decimal(data.hold_qty as number),
          scrap_qty: new Prisma.Decimal(data.scrap_qty as number),
          rework_qty: new Prisma.Decimal(data.rework_qty as number),
        });
      },
    },
    production_result_lot_allocation: {
      createMany: ({ data }: { data: Row[] }) => {
        allocated.push(...data);
        return Promise.resolve({ count: data.length });
      },
      // 응답의 LOT 배분 — 방금 쓴 행을 그대로 돌려준다.
      findMany: () => Promise.resolve(allocated.map((row) => ({
        production_result_id: row.production_result_id, lot_id: row.lot_id,
        allocated_qty: new Prisma.Decimal(row.allocated_qty as number), lot: { lot_no: `LOT-${String(row.lot_id)}` },
      }))),
    },
    work_order: {
      count: () => Promise.resolve(0),
      findUniqueOrThrow: () => Promise.resolve({ work_order_id: original.work_order_id, order_qty: new Prisma.Decimal(100), planned_end_at: null, completed_at: null }),
    },
    uom: { findUniqueOrThrow: () => Promise.resolve({ decimal_scale: options.decimalScale ?? 0 }) },
    // 완료된 LOT 이 없다 — 재판정은 읽기만 한다.
    lot: {
      findMany: ({ where }: { where: { source_id?: bigint } }) => Promise.resolve(
        where.source_id === undefined || options.slot === null ? [] : [{ lot_id: 501n, lifecycle_status_code: 'WAITING', ...options.slot }],
      ),
    },
    audit_event: { create: ({ data }: { data: Row }) => { audits.push(data); return Promise.resolve({}); } },
    worker: { findFirst: () => Promise.resolve({ worker_id: 55n }) },
    terminal: { findFirst: () => Promise.resolve({ terminal_id: 70n }) },
    // 세션 없는 실적은 작업자 배분이 없다 — 읽기만 한다.
    production_result_worker_allocation: { findMany: () => Promise.resolve([]) },
    defect_record: {
      // 원본 내역 복사는 원본 id 하나로, 응답의 내역 읽기는 `in` 으로 묻는다 — 응답 쪽은 여기서 보지 않는다.
      findMany: ({ where }: { where: { production_result_id: unknown } }) =>
        Promise.resolve(typeof where.production_result_id === 'bigint' ? (options.originalDefects ?? []) : []),
      createMany: ({ data }: { data: Row[] }) => {
        defectsWritten.push(...data);
        return Promise.resolve({ count: data.length });
      },
    },
  };

  const prisma = {
    code_value: {
      findMany: ({ where }: { where: { OR: { code: string }[] } }) =>
        Promise.resolve(where.OR.filter((c) => REASONS.includes(c.code))
          .map((c) => ({ code: c.code, code_group: { group_code: 'PRODUCTION_RESULT_CORRECT_REASON' } }))),
    },
    worker: { findUnique: () => Promise.resolve({ worker_id: 77n }) },
    uom: { findUnique: () => Promise.resolve({ uom_code: 'KG', decimal_scale: 6 }) },
    production_result: {
      findUnique: () =>
        Promise.resolve(
          options.missing === true ? null : original,
        ),
    },
    work_order: { findUnique: () => Promise.resolve({ routing_operation: { process_id: 30n } }) },
    defect_code: {
      findMany: ({ where }: { where: { defect_code_id: { in: bigint[] } } }) =>
        Promise.resolve(
          where.defect_code_id.in.map((id) => ({
            defect_code_id: id,
            is_active: true,
            parent_defect_code_id: 1n,
            defect_code_process: [{ defect_code_process_id: 9n }],
          })),
        ),
    },
    $transaction: (work: (client: typeof tx) => Promise<unknown>) => {
      order.push('transaction');
      return work(tx);
    },
  } as unknown as PrismaService;

  const activateLotsWithin = jest.fn(() => Promise.resolve());
  const next = jest.fn((...args: unknown[]) => {
    order.push('numbering');
    numbered.push(args);
    return Promise.resolve(CORRECT_NO);
  });

  return {
    service: new ProductionResultCorrectService(prisma, { next } as unknown as NumberingService, { activateLotsWithin, postInProcessWithin: () => Promise.resolve(), syncAutoDeductionWithin: () => Promise.resolve(), reworkNonconformanceNo: () => Promise.resolve(null), splitReworkDefectWithin: () => Promise.resolve(null) } as unknown as ProductionResultService),
    activateLotsWithin,
    created,
    updated,
    allocated,
    defectsWritten,
    audits,
    sequenceWheres,
    numbered,
    order,
    next,
  };
}

const REASONS = ['MISENTRY', 'ACTUAL_QTY_DIFF', 'REJUDGE', 'DUPLICATE_ENTRY', 'OTHER'];

const body = (overrides: Partial<ProductionResultCorrect> = {}): ProductionResultCorrect => ({
  reasonCode: 'MISENTRY',
  ...overrides,
});

const context = () => ({ workerNo: '100027', idempotencyKey: 'idem-correct', appUserId: 9 });
const allocation = (lotId: bigint, qty: number) => ({ lot_id: lotId, allocated_qty: new Prisma.Decimal(qty), uom_id: 3n });

function errorsOf(caught: unknown) {
  expect(caught).toBeInstanceOf(ContractException);
  return (caught as ContractException).errors;
}


describe('생산 실적 정정 (POP · 마감 전)', () => {
  it('정정 — 사유 코드를 대조한다', async () => {
    const harness = stub();

    const caught = await harness.service.correct(ORIGINAL_ID, body({ reasonCode: 'MISCOUNT' }), context()).catch((e: unknown) => e);

    expect(errorsOf(caught)).toMatchObject([{ field: 'reasonCode', code: ERROR_CODE.INVALID }]);
    expect(harness.created).toEqual([]);
  });

  it('정정 — 기타(OTHER)는 자유 입력이 필수다', async () => {
    const harness = stub();

    const caught = await harness.service.correct(ORIGINAL_ID, body({ reasonCode: 'OTHER', note: '  ' }), context()).catch((e: unknown) => e);

    expect(errorsOf(caught)).toMatchObject([{ field: 'note', code: ERROR_CODE.REQUIRED }]);
    await harness.service.correct(ORIGINAL_ID, body({ reasonCode: 'OTHER', note: '라벨 재부착' }), context());
    expect(harness.created[0]).toMatchObject({ correct_reason_code: 'OTHER', remarks: '라벨 재부착' });
  });

  it('정정 — 작업자 사번이 없으면 400 이다', async () => {
    const harness = stub();

    const caught = await harness.service
      .correct(ORIGINAL_ID, body(), { ...context(), workerNo: undefined }).catch((e: unknown) => e);

    expect(errorsOf(caught)).toMatchObject([{ field: 'X-Worker-No', code: ERROR_CODE.REQUIRED }]);
  });

  it('정정 — 마감(:close)된 W/O 는 승인 없이도 거절한다', async () => {
    const harness = stub({ workOrderStatus: 'CLOSED' });

    const caught = await harness.service.correct(ORIGINAL_ID, body({ goodQty: 12 }), context()).catch((e: unknown) => e);

    expect(errorsOf(caught)).toMatchObject([{
      scope: 'screen', code: ERROR_CODE.STATE_LOCKED,
      message: '이 작업지시는 마감되어 수량을 정정할 수 없습니다. ERP 생산입고가 이미 송신 대기 중입니다.',
    }]);
    expect(harness.created).toEqual([]);
  });

  it('정정 — 승인 없이 수량을 바꾸고, 원본이 배분한 LOT 에 같은 비율로 정정 양품을 나눈다', async () => {
    const harness = stub({ originalAllocations: [allocation(501n, 6), allocation(502n, 4)] });

    await harness.service.correct(ORIGINAL_ID, body({ goodQty: 7 }), context());

    expect(harness.created[0]).toMatchObject({ good_qty: 7, defect_qty: 2 });
    // 7 × 0.6 = 4.2, 7 × 0.4 = 2.8 — 정수 단위라 4·2 를 먼저 주고 남은 1 은 끝수가 큰 502 가 받는다.
    expect(harness.allocated.map((row) => [row.lot_id, Number(row.allocated_qty)])).toEqual([[501n, 4], [502n, 3]]);
    expect(harness.order).toEqual([
      'numbering', 'transaction', 'lock-work-order', 'final-close-check', 'lock-result', 'lock-lots', 'lot-history', 'oqc-judgment',
    ]);
  });

  it('정정 — 사유만 고쳐도 같은 수량의 배분 행을 새로 쓰고 이력 검사를 하지 않는다', async () => {
    const harness = stub({ originalAllocations: [allocation(501n, 10)], history: { received: true } });

    await harness.service.correct(ORIGINAL_ID, body({ note: '집계 오기' }), context());

    expect(harness.allocated.map((row) => [row.lot_id, Number(row.allocated_qty)])).toEqual([[501n, 10]]);
    expect(harness.order).not.toContain('lot-history');
  });

  it.each([
    ['shipped', '출하', '출하를'],
    ['split', '제품 분리', '제품 분리를'],
    ['received', '입고', '입고를'],
    ['consumed', '다음 공정 투입', '다음 공정 투입을'],
    ['oqcGiven', '다른 LOT 을 채우는 데 사용', '제품을 받은 LOT 의 OQC 판정을'],
    ['oqcRemoved', 'OQC 에서 불량이 분리', 'OQC 판정을'],
  ] as const)('정정 — 수량이 바뀌는 LOT 에 %s 이력이 있으면 거절한다', async (flag, label, object) => {
    const harness = stub({ originalAllocations: [allocation(501n, 10)], history: { [flag]: true } });

    const caught = await harness.service.correct(ORIGINAL_ID, body({ goodQty: 8 }), context()).catch((e: unknown) => e);

    expect(errorsOf(caught)).toMatchObject([{
      scope: 'screen', code: ERROR_CODE.STATE_LOCKED,
      message: `이 LOT은 이미 ${label}되어 수량을 정정할 수 없습니다. ${object} 취소한 뒤 정정해 주세요.`,
    }]);
    expect(harness.created).toEqual([]);
  });

  it('정정 — 양품이 0 이 되면 0 배분 행을 남긴다', async () => {
    const harness = stub({ originalAllocations: [allocation(501n, 10)] });

    await harness.service.correct(ORIGINAL_ID, body({ goodQty: 0 }), context());

    expect(harness.allocated.map((row) => [row.lot_id, Number(row.allocated_qty)])).toEqual([[501n, 0]]);
  });

  describe('양품 0 원본(배분 없음)에 양품을 넣는 정정 — 고른 LOT 에 전량', () => {
    const zeroOriginal = () => originalRow({ good_qty: new Prisma.Decimal(0), defect_qty: new Prisma.Decimal(5) });

    it('LOT 을 고르면 그 LOT 에 정정 양품 전량을 배분하고 슬롯을 살린다', async () => {
      const harness = stub({ original: zeroOriginal() });

      await harness.service.correct(ORIGINAL_ID, body({ reasonCode: 'REJUDGE', goodQty: 3, defectQty: 2, lotId: 501 }), context());

      expect(harness.allocated.map((row) => [row.lot_id, Number(row.allocated_qty)])).toEqual([[501n, 3]]);
      expect(harness.order).toContain('lot-history');
      expect(harness.activateLotsWithin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lotIds: [501n], workOrderId: WORK_ORDER }));
    });

    it('LOT 을 고르지 않으면 400 REQUIRED 다', async () => {
      const harness = stub({ original: zeroOriginal() });

      const caught = await harness.service.correct(ORIGINAL_ID, body({ reasonCode: 'REJUDGE', goodQty: 3 }), context()).catch((e: unknown) => e);

      expect(errorsOf(caught)).toMatchObject([{ field: 'lotId', code: ERROR_CODE.REQUIRED }]);
      expect(harness.created).toEqual([]);
    });

    it('이 W/O 의 슬롯이 아니면 400 INVALID, 폐번된 슬롯이면 400 STATE_LOCKED 다', async () => {
      const foreign = await stub({ original: zeroOriginal(), slot: null }).service
        .correct(ORIGINAL_ID, body({ goodQty: 3, lotId: 999 }), context()).catch((e: unknown) => e);
      expect(errorsOf(foreign)).toMatchObject([{ field: 'lotId', code: ERROR_CODE.INVALID }]);
      const voided = await stub({ original: zeroOriginal(), slot: { lifecycle_status_code: 'VOIDED' } }).service
        .correct(ORIGINAL_ID, body({ goodQty: 3, lotId: 501 }), context()).catch((e: unknown) => e);
      expect(errorsOf(voided)).toMatchObject([{ field: 'lotId', code: ERROR_CODE.STATE_LOCKED }]);
    });

    it('양품이 0 그대로인데 LOT 을 고르면 400 INVALID 다', async () => {
      const caught = await stub({ original: zeroOriginal() }).service
        .correct(ORIGINAL_ID, body({ note: '사유만', lotId: 501 }), context()).catch((e: unknown) => e);
      expect(errorsOf(caught)).toMatchObject([{ field: 'lotId', code: ERROR_CODE.INVALID }]);
    });
  });

  it('정정 — 이미 배분된 실적에 LOT 을 고르면 400 INVALID 다(무시하지 않는다)', async () => {
    const harness = stub({ originalAllocations: [allocation(501n, 10)] });

    const caught = await harness.service.correct(ORIGINAL_ID, body({ goodQty: 8, lotId: 501 }), context()).catch((e: unknown) => e);

    expect(errorsOf(caught)).toMatchObject([{ field: 'lotId', code: ERROR_CODE.INVALID }]);
    expect(harness.created).toEqual([]);
    expect(harness.activateLotsWithin).not.toHaveBeenCalled();
  });

  it('정정 — 단말이면 정정한 작업자·단말을 감사에 남긴다', async () => {
    const harness = stub();

    await harness.service.correct(ORIGINAL_ID, body(), {
      ...context(), appUserId: undefined,
      terminalAudit: { workerNo: '100027', terminalId: 70n, plantId: 1n, correlationId: 'idem-correct', operationKey: 'POST correct' },
    });

    expect(harness.audits[0]).toMatchObject({ target_type_code: 'PRODUCTION_RESULT', event_type_code: 'CORRECTED', terminal_id: 70n });
    expect(harness.created[0]).toMatchObject({ worker_id: 55n });
  });

  it('정정 — 사건 칸 열은 원본을 승계한다', async () => {
    const harness = stub({
      original: originalRow({ work_session_id: 41n, equipment_id: 42n, mold_id: 43n, shift_id: 44n, terminal_id: 45n }),
      maxSequence: 4,
    });

    await harness.service.correct(ORIGINAL_ID, body(), context());

    expect(harness.created[0]).toMatchObject({
      corrects_production_result_id: BigInt(ORIGINAL_ID),
      work_order_id: BigInt(WORK_ORDER),
      work_session_id: 41n,
      equipment_id: 42n,
      mold_id: 43n,
      shift_id: 44n,
      terminal_id: 45n,
      uom_id: 3n,
      result_source_code: 'MANUAL',
      occurred_at: OCCURRED_AT,
      worker_id: 55n,
      // 새 전표라 번호·순번·상태·멱등키는 «이 요청»의 것이다.
      production_result_no: CORRECT_NO,
      result_sequence: 5,
      status_code: 'CONFIRMED',
      idempotency_key: 'idem-correct',
      created_by: 9,
    });
    // ⛔ 지연 사유는 사건 칸 열이 아니다 — 승계하지 않는다.
    expect(Object.keys(harness.created[0])).not.toContain('late_entry_reason_code');
    // 채번 기간은 «원본 사건 시각»의 UTC 날짜다 — 오늘로 다시 잡지 않는다.
    expect(harness.numbered[0]).toEqual(['PRODUCTION_RESULT', null, '2026-09-06']);
    // ⭐ 자물쇠는 W/O → 실적 순이다(교착 회피) · 채번은 트랜잭션 «밖»이다.
    expect(harness.order).toEqual(['numbering', 'transaction', 'lock-work-order', 'final-close-check', 'lock-result']);
    expect(harness.sequenceWheres).toEqual([{ work_order_id: BigInt(WORK_ORDER) }]);
  });

  it('정정 — 배분이 없는 실적이면 배분 행을 쓰지 않는다', async () => {
    const harness = stub();

    await harness.service.correct(ORIGINAL_ID, body({ note: '비고만' }), context());

    expect(harness.allocated).toEqual([]);
  });

  it('정정 — 원본의 `version_no` 를 안 올린다', async () => {
    const harness = stub();

    await harness.service.correct(ORIGINAL_ID, body({ goodQty: 30 }), context());

    // ⌜원본을 고치지 않는다(G-18)⌝ — 고칠 것이 없으므로 If-Match 도 받지 않는다.
    expect(harness.updated).toEqual([]);
  });

  it('정정 — 정정본을 다시 정정할 수 있다', async () => {
    const harness = stub({ original: originalRow({ corrects_production_result_id: 6900n }) });

    await harness.service.correct(ORIGINAL_ID, body({ note: '재정정' }), context());

    // 체인을 막으려면 「정정본인가」 축을 하나 더 봐야 하는데 계약도 물리도 안 막았고,
    // §5-3 의 잎 규칙이 체인을 이미 옳게 센다.
    expect(harness.created[0]).toMatchObject({ corrects_production_result_id: BigInt(ORIGINAL_ID) });
  });

  it('정정 — 이미 정정된 원본은 다시 정정할 수 없다(형제가 서면 누계가 두 배다 · R-21)', async () => {
    const harness = stub({ correctedCount: 1 });

    const caught = await harness.service.correct(ORIGINAL_ID, body({ goodQty: 7 }), context()).catch((e: unknown) => e);

    expect(errorsOf(caught)).toMatchObject([{ code: ERROR_CODE.STATE_LOCKED }]);
    expect(harness.created).toEqual([]);
  });

  it('정정 — 정정 뒤 합이 0 이면 400 이다', async () => {
    const harness = stub({ original: originalRow({ defect_qty: new Prisma.Decimal(0) }) });

    const caught = await harness.service.correct(ORIGINAL_ID, body({ goodQty: 0 }), context()).catch((e: unknown) => e);

    // 승계한 넷이 0 이라 합이 0 이 된다 — `ck_production_result_nonzero` 를 앞당겨 막는다.
    expect(errorsOf(caught)).toMatchObject([{ field: 'goodQty', code: ERROR_CODE.INVALID }]);
    expect(harness.created).toEqual([]);
  });

  describe('불량 유형 내역', () => {
    const fieldRecord = (defectCodeId: bigint, qty: number): Row => ({
      defect_record_id: 80n + defectCodeId,
      source_type_code: 'FIELD',
      production_result_id: BigInt(ORIGINAL_ID),
      work_order_id: BigInt(WORK_ORDER),
      defect_code_id: defectCodeId,
      defect_qty: new Prisma.Decimal(qty),
      uom_id: 3n,
      occurrence_process_id: 30n,
      detection_process_id: 30n,
      worker_id: 55n,
      equipment_id: null,
      mold_id: null,
      occurred_at: OCCURRED_AT,
      detected_at: OCCURRED_AT,
      created_by: null,
    });

    it('정정이 불량수량을 그대로 두면 원본의 FIELD 기록을 정정본에 복사한다', async () => {
      const { service, defectsWritten } = stub({ originalDefects: [fieldRecord(4n, 1), fieldRecord(5n, 1)] });

      await service.correct(ORIGINAL_ID, body({ goodQty: 10 }), context());

      expect(defectsWritten.map((row) => [row.defect_code_id, Number(row.defect_qty)])).toEqual([
        [4n, 1],
        [5n, 1],
      ]);
      // 정정본에 붙고, 남긴 사람은 정정한 사람이다.
      expect(defectsWritten[0]).toMatchObject({ source_type_code: 'FIELD', created_by: 9, occurrence_process_id: 30n });
      expect(defectsWritten[0]).not.toHaveProperty('defect_record_id');
    });

    it('불량수량을 바꾸고 defects 가 없으면 내역 없이 수량만 정정한다 — 원본에 유형 기록이 있어도', async () => {
      const { service, defectsWritten, created } = stub({ originalDefects: [fieldRecord(4n, 2)] });

      await service.correct(ORIGINAL_ID, body({ defectQty: 3 }), context());

      expect(created[0]).toMatchObject({ defect_qty: 3 });
      expect(defectsWritten).toEqual([]);
    });

    it('원본에 유형 기록이 없으면 수량만 정정한다', async () => {
      const { service, defectsWritten } = stub();

      await service.correct(ORIGINAL_ID, body({ goodQty: 10 }), context());

      expect(defectsWritten).toEqual([]);
    });

    it('defects 만 실은 정정은 그 합이 불량수량이고 그 내역을 정정본에 남긴다', async () => {
      const { service, defectsWritten, created } = stub({ originalDefects: [fieldRecord(4n, 2)] });

      await service.correct(ORIGINAL_ID, body({ defects: [{ defectCodeId: 6, qty: 1 }, { defectCodeId: 7, qty: 2 }] }), context());

      expect(created[0]).toMatchObject({ defect_qty: 3 });
      expect(defectsWritten.map((row) => row.defect_code_id)).toEqual([6n, 7n]);
    });

    it('수량은 같고 유형 구성만 바꾸는 정정도 된다', async () => {
      const { service, defectsWritten } = stub({ originalDefects: [fieldRecord(4n, 2)] });

      await service.correct(ORIGINAL_ID, body({ defects: [{ defectCodeId: 6, qty: 2 }] }), context());

      expect(defectsWritten.map((row) => row.defect_code_id)).toEqual([6n]);
    });

    it('정정 defects 도 등록과 같은 검사를 받는다 — 불량수량과 합이 다르면 400', async () => {
      const { service, created } = stub();

      const caught = await service
        .correct(ORIGINAL_ID, body({ defectQty: 5, defects: [{ defectCodeId: 6, qty: 1 }] }), context())
        .catch((error: unknown) => error);

      expect(errorsOf(caught)[0]).toMatchObject({ field: 'defects', code: ERROR_CODE.INVALID });
      expect(created).toEqual([]);
    });
  });
});
