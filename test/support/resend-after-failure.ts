import { randomUUID } from 'node:crypto';
import type { Response, Test } from 'supertest';

import { PrismaService } from '../../src/prisma/prisma.service';

/** 저장이 줄을 만들거나 고치는 표 — 두 번 처리되면 이 가운데 하나 이상이 달라진다. */
const TABLES = [
  'inventory.inventory_transaction', 'inventory.inventory_adjustment', 'inventory.stock_direct_registration', 'logistics.goods_issue',
  'logistics.goods_receipt', 'logistics.material_issue_request', 'logistics.picking_line', 'logistics.recycle_entry', 'logistics.shipment',
  'logistics.stock_transfer', 'logistics.purchase_order', 'logistics.shipment_request', 'logistics.inbound_variance',
  'logistics.shopfloor_receipt', 'planning.production_plan', 'production.production_result', 'production.material_consumption', 'production.work_order', 'production.precheck_decision', 'quality.defect_record',
  'quality.inspection_request', 'quality.inspection_result', 'trace.lot', 'trace.lot_hold', 'logistics.shipment_request_lot', 'app.document_cancellation',
  'production.repair_execution', 'production.material_purge', 'production.work_session', 'production.work_session_event',
  'production.work_session_worker', 'audit.audit_event', 'app.approval_request', 'integration.integration_message',
];

/** 표마다 「건수:xmin 합」 — `xmin` 은 줄을 만들거나 고친 트랜잭션 번호라, 건수가 그대로인 수정도 드러난다. */
async function rowVersions(prisma: PrismaService): Promise<Record<string, string>> {
  const columns = TABLES.map((table) => `(SELECT count(*) || ':' || coalesce(sum(xmin::text::bigint), 0) FROM ${table}) AS "${table}"`).join(', ');
  return (await prisma.$queryRawUnsafe<Record<string, string>[]>(`SELECT ${columns}`))[0];
}

/** 부를 때마다 새 키를 쓰는 요청을 같은 키로 보내게 한다. */
export function sameKey(send: () => Test): () => Test {
  const key = randomUUID();
  return () => send().set('Idempotency-Key', key);
}

/** 업무는 다 하고 멱등 기록을 끝내는 순간에 실패시킨다 — 기록 트랜잭션이 시간을 넘기거나 연결을 잃은 것과 같다. */
async function withFailingRecord<T>(prisma: PrismaService, run: () => Promise<T>): Promise<T> {
  await prisma.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.e2e_fail_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'E2E_RECORD_FAILURE'; END $$`,
  );
  await prisma.$executeRawUnsafe(
    `CREATE TRIGGER e2e_fail_record BEFORE UPDATE ON app.idempotency_record FOR EACH ROW WHEN (NEW.status = 'COMPLETED') EXECUTE FUNCTION public.e2e_fail_record()`,
  );
  try {
    return await run();
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_fail_record ON app.idempotency_record');
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS public.e2e_fail_record()');
  }
}

/**
 * 500 을 받은 등록은 아무것도 남기지 않고, 같은 키로 다시 보내면 한 번만 처리된다. 그 뒤 또 보내면 처음 응답을 그대로 받는다.
 * `send` 는 부를 때마다 «같은 키·같은 본문»으로 보낸다. `stock` 은 건수로 안 드러나는 수량을 함께 본다.
 */
export async function expectOnceAfterFailure(
  prisma: PrismaService, send: () => PromiseLike<Response>, status: number, stock: () => Promise<unknown> = () => Promise.resolve(null),
): Promise<Response> {
  const state = async (): Promise<unknown> => ({ rows: await rowVersions(prisma), stock: await stock() });
  const before = await state();
  const failed = await withFailingRecord(prisma, async () => await send());
  expect(failed.status).toBe(500);
  expect(await state()).toEqual(before);

  const done = await send();
  expect({ status: done.status, body: done.body as unknown }).toMatchObject({ status });
  const after = await state();
  expect(after).not.toEqual(before);

  const again = await send();
  expect({ status: again.status, body: again.body as unknown }).toEqual({ status, body: done.body });
  expect(await state()).toEqual(after);
  return done;
}
