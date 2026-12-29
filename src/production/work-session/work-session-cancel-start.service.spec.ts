import { NotFoundException } from '@nestjs/common';

import { ContractException } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import type { InventoryPostingService } from '../../core/inventory-posting';
import type { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { WorkSessionCancelStartService } from './work-session-cancel-start.service';

type Row = Record<string, unknown>;

const SESSION = 1001;
const WORK_ORDER = 900n;
const context = { appUserId: 5, terminalId: 77n, workerNo: '901545', idempotencyKey: 'key-1' };

interface Options {
  found?: boolean;
  workOrderStatus?: string;
  sessionStatus?: string;
  endedAt?: Date | null;
  otherSessions?: number;
  /** 기록이 있는 표 이름 — 그 표만 1건을 센다. */
  recordIn?: string;
  /** 살아 있는 투입 id — 채번 때와 트랜잭션 안에서 읽는 값. */
  inputs?: bigint[];
  inputsInTx?: bigint[];
  /** 재공에서 바로 뺀 투입(원장 있음). */
  ledgerFor?: bigint[];
}

const RECORD_TABLES = [
  'production_result', 'defect_record', 'material_loss',
  'material_return', 'tool_usage', 'serial_component_relation', 'work_order_close_adjustment',
];

function stub(options: Options = {}) {
  const calls: string[] = [];
  const workOrderUpdates: Row[] = [];
  const audits: Row[] = [];
  let lockCount = 0;
  const consumptionUpdates: Row[] = [];
  const consumptionCreates: Row[] = [];
  const reversals: Row[] = [];
  const liveInputs = (ids: bigint[]) => Promise.resolve(ids.map((id) => ({ material_consumption_id: id })));

  const counter = (table: string) => ({
    count: () => Promise.resolve(options.recordIn === table ? 1 : 0),
    findMany: () => Promise.resolve([]),
  });
  const tx: Record<string, unknown> = {
    $queryRaw: () => {
      lockCount += 1;
      // 셋째부터는 이관 예정 되살리기 — 예정이 없다(동작은 e2e transfer-plan-settle 이 본다).
      if (lockCount > 2) return Promise.resolve([]);
      calls.push(lockCount === 1 ? 'lock:work_order' : 'lock:work_session');
      return Promise.resolve(lockCount === 1
        ? [{ status_code: options.workOrderStatus ?? 'IN_PROGRESS', released_at: new Date(), version_no: 3 }]
        : [{
          status_code: options.sessionStatus ?? 'RUNNING',
          ended_at: options.endedAt ?? null,
          started_at: new Date('2026-12-10T01:00:00.000Z'),
          created_at: new Date('2026-12-10T01:00:00.000Z'),
          session_no: 1,
          terminal_id: 77n,
          equipment_id: 12n,
        }]);
    },
    work_session: {
      findUnique: () => Promise.resolve(options.found === false ? null : { work_order_id: WORK_ORDER }),
      count: () => Promise.resolve(options.otherSessions ?? 0),
      delete: () => {
        calls.push('delete:work_session');
        return Promise.resolve({});
      },
    },
    work_session_event: {
      findMany: () => Promise.resolve([
        { event_type_code: 'START', occurred_at: new Date('2026-12-10T01:00:00.000Z'), reason_code: null },
      ]),
      deleteMany: () => {
        calls.push('delete:work_session_event');
        return Promise.resolve({ count: 1 });
      },
    },
    work_session_worker: {
      findMany: () => Promise.resolve([{ worker_id: 1n, worker_role_code: 'MAIN' }]),
      deleteMany: () => {
        calls.push('delete:work_session_worker');
        return Promise.resolve({ count: 1 });
      },
    },
    work_order: {
      update: ({ data }: { data: Row }) => {
        workOrderUpdates.push(data);
        return Promise.resolve({});
      },
    },
    material_consumption: {
      findMany: () => liveInputs(options.inputsInTx ?? options.inputs ?? []),
      update: ({ where, data }: { where: Row; data: Row }) => {
        consumptionUpdates.push({ id: where.material_consumption_id, ...data });
        return Promise.resolve({
          work_order_id: WORK_ORDER, shopfloor_receipt_line_id: null, bom_component_id: 3n, item_id: 4n, lot_id: 5n,
          actual_use_process_id: null, input_qty: 10, uom_id: 6n,
        });
      },
      create: ({ data }: { data: Row }) => {
        consumptionCreates.push(data);
        return Promise.resolve({});
      },
      updateMany: ({ where }: { where: Row }) => {
        calls.push(`detach:material_consumption:${String(where.work_session_id)}`);
        return Promise.resolve({ count: 0 });
      },
    },
    // 퍼지 — 살아 있으면 막고(결함 10), 취소된 것은 세션 칸을 비운다.
    material_purge: {
      count: () => Promise.resolve(0),
      updateMany: ({ where }: { where: Row }) => {
        calls.push(`detach:material_purge:${String(where.work_session_id)}`);
        return Promise.resolve({ count: 0 });
      },
    },
    inventory_transaction: {
      findFirst: ({ where }: { where: Row }) => Promise.resolve(
        (options.ledgerFor ?? []).includes(where.source_document_id as bigint)
          ? { inventory_transaction_id: 70n, business_date: new Date('2026-12-10') } : null,
      ),
    },
    audit_event: {
      create: ({ data }: { data: Row }) => {
        audits.push(data);
        return Promise.resolve({});
      },
    },
  };
  for (const table of RECORD_TABLES) tx[table] = counter(table);

  const prisma = {
    $transaction: (work: (client: unknown) => Promise<unknown>) => work(tx),
    work_session: {
      findUnique: () => Promise.resolve(options.found === false ? null : {
        work_order: { work_order_id: WORK_ORDER, production_plan: { production_order: { plant_id: 2n } } },
      }),
    },
    material_consumption: { findMany: () => liveInputs(options.inputs ?? []) },
    worker: { findUnique: () => Promise.resolve({ worker_id: 31n }) },
  } as unknown as PrismaService;
  let seq = 0;
  const numbering = {
    next: () => {
      seq += 1;
      return Promise.resolve(`MC-${String(seq)}`);
    },
  } as unknown as NumberingService;
  const posting = {
    reverse: (_tx: unknown, input: Row) => {
      reversals.push(input);
      return Promise.resolve({});
    },
  } as unknown as InventoryPostingService;

  return {
    service: new WorkSessionCancelStartService(prisma, new DocumentStateService(), numbering, posting),
    calls, workOrderUpdates, audits, consumptionUpdates, consumptionCreates, reversals,
  };
}

async function rejection(promise: Promise<unknown>): Promise<ContractException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ContractException) return error;
    throw error;
  }
  throw new Error('거절되지 않았다');
}

describe('WorkSessionCancelStartService.cancelStart', () => {
  it('첫 세션·기록 없음이면 세션을 지우고 W/O 를 RELEASED 로 되돌린 뒤 감사 기록을 남긴다', async () => {
    const it0 = stub();
    await it0.service.cancelStart(SESSION, context);

    expect(it0.calls).toEqual([
      'lock:work_order', 'lock:work_session', 'detach:material_consumption:1001', 'detach:material_purge:1001',
      'delete:work_session_event', 'delete:work_session_worker', 'delete:work_session',
    ]);
    expect(it0.workOrderUpdates).toEqual([
      { status_code: 'RELEASED', version_no: { increment: 1 }, updated_by: 5 },
    ]);
    expect(it0.audits[0]).toMatchObject({
      target_type_code: 'WORK_ORDER', target_id: WORK_ORDER, event_type_code: 'UPDATE', performed_by: 5n, terminal_id: 77n,
      after_value: { eventCode: 'WORK_SESSION_START_CANCELLED', detail: { statusCode: 'RELEASED', cancelledMaterialConsumptionIds: [] } },
    });
    expect(it0.audits[0].before_value).toMatchObject({
      statusCode: 'IN_PROGRESS',
      workSession: { workSessionId: '1001', sessionNo: 1, terminalId: '77', equipmentId: '12' },
    });
  });

  it('없는 세션은 404', async () => {
    await expect(stub({ found: false }).service.cancelStart(SESSION, context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['중단된 세션', { sessionStatus: 'STOPPED' }],
    ['종료된 세션', { sessionStatus: 'ENDED', endedAt: new Date() }],
  ])('%s 는 400 STATE_LOCKED 이고 아무것도 지우지 않는다', async (_name, options) => {
    const it0 = stub(options);
    const error = await rejection(it0.service.cancelStart(SESSION, context));

    expect(error.getStatus()).toBe(400);
    expect(error.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: expect.stringContaining('작업 중인 세션만') });
    expect(it0.calls.filter((call) => call.startsWith('delete'))).toEqual([]);
    expect(it0.workOrderUpdates).toEqual([]);
  });

  it('W/O 가 진행 중이 아니면 전이표가 400 으로 막는다', async () => {
    const it0 = stub({ workOrderStatus: 'SUSPENDED' });
    const error = await rejection(it0.service.cancelStart(SESSION, context));

    expect(error.getStatus()).toBe(400);
    expect(it0.workOrderUpdates).toEqual([]);
  });

  it('전에 연 세션이 있으면(다시 시작한 W/O) 400 STATE_LOCKED', async () => {
    const it0 = stub({ otherSessions: 1 });
    const error = await rejection(it0.service.cancelStart(SESSION, context));

    expect(error.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: expect.stringContaining('전에 작업한 적이 있는') });
    expect(it0.audits).toEqual([]);
  });

  it.each(RECORD_TABLES)('%s 에 기록이 있으면 400 STATE_LOCKED 이고 지우지 않는다', async (table) => {
    const it0 = stub({ recordIn: table });
    const error = await rejection(it0.service.cancelStart(SESSION, context));

    expect(error.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: expect.stringContaining('기록이 있어') });
    expect(it0.calls.filter((call) => call.startsWith('delete'))).toEqual([]);
  });

  it('자재 투입이 있으면 막지 않고 함께 취소한다 — 원 투입 CANCELLED, 취소 기록 추가, 재공에서 뺀 재고는 되돌린다', async () => {
    const it0 = stub({ inputs: [11n, 12n], ledgerFor: [12n] });
    await it0.service.cancelStart(SESSION, context);

    expect(it0.consumptionUpdates.map((row) => [row.id, row.status_code])).toEqual([[11n, 'CANCELLED'], [12n, 'CANCELLED']]);
    expect(it0.consumptionCreates).toHaveLength(2);
    expect(it0.consumptionCreates[0]).toMatchObject({
      consumption_no: 'MC-1', consumption_type_code: 'CANCEL', corrects_consumption_id: 11n, change_reason_code: 'OTHER',
      remarks: '작업 시작 취소', worker_id: 31n, work_session_id: null, idempotency_key: 'key-1:11', lot_id: 5n,
    });
    expect(it0.consumptionCreates[1]).toMatchObject({ consumption_no: 'MC-2', corrects_consumption_id: 12n, idempotency_key: 'key-1:12' });
    expect(it0.reversals).toEqual([expect.objectContaining({ inventoryTransactionId: 70n, businessDate: '2026-12-10' })]);
    expect(it0.calls).toContain('delete:work_session');
    expect(it0.workOrderUpdates[0]).toMatchObject({ status_code: 'RELEASED' });
    expect(it0.audits[0]).toMatchObject({ after_value: { detail: { cancelledMaterialConsumptionIds: ['11', '12'] } } });
  });

  it('채번한 뒤 투입이 바뀌었으면 409 이고 아무것도 바꾸지 않는다', async () => {
    const it0 = stub({ inputs: [11n], inputsInTx: [11n, 13n] });

    await expect(it0.service.cancelStart(SESSION, context)).rejects.toMatchObject({ status: 409 });
    expect(it0.consumptionUpdates).toEqual([]);
    expect(it0.calls.filter((call) => call.startsWith('delete'))).toEqual([]);
  });

  it('계정 없이(단말) 부르면 행위자 계정은 비운다', async () => {
    const it0 = stub();
    await it0.service.cancelStart(SESSION, { ...context, appUserId: undefined });

    expect(it0.workOrderUpdates[0]).toMatchObject({ updated_by: null });
    expect(it0.audits[0]).toMatchObject({ performed_by: null, terminal_id: 77n });
  });
});
