/** 여러 LOT 에서 뺀 불량을 모은 부적합의 조회와 처분(사용자 결정 2026-12-26). */
import { randomUUID } from 'node:crypto';

import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { Judged, Lot, Pool, defectPoolFixture } from './support/lot-oqc-defect-pool-fixture';
import { SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('모은 불량 LOT 의 부적합 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let p: Awaited<ReturnType<typeof defectPoolFixture>>;
  const listed = contractValidator('shipment-04제품출하.json', 'GET /quality/nonconformances');
  const conflicted = contractValidator('quality-03품질.json', 'POST /quality/concessions', 409);

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    p = await defectPoolFixture(x);
    // 재작업 W/O 발행과 실적 등록 권한.
    const role = await x.prisma.role.findUniqueOrThrow({ where: { role_code: `${SS_PREFIX}-ROLE` } });
    await x.prisma.role_permission.createMany({ data: ['P-02-04', 'W-02-06'].map((permission_code) => ({ role_id: role.role_id, permission_code })), skipDuplicates: true });
  }, 120_000);
  afterAll(() => x.close());

  /** 그 판정의 검사 건으로 찾은 부적합 — 오래된 것부터. */
  const byRequest = async ({ inspectionRequestId }: Judged) => {
    const { body } = await x.f.asSession(x.f.http().get('/api/quality/nonconformances')
      .query({ inspectionRequestId, openedFrom: '2020-01-01T00:00:00Z', openedTo: '2100-01-01T00:00:00Z' })).expect(200);
    expect(listed(body)).toBe(true);
    return [...body.items].reverse();
  };
  const post = (path: string, version: number | null, body: object) => {
    const call = x.f.asSession(x.f.http().post(`/api/${path}`).set('Idempotency-Key', randomUUID()).set('X-Worker-No', x.f.pop.workerNo));
    return (version === null ? call : call.set('If-Match', String(version))).send(body);
  };
  const decide = async (pool: Lot, decisionQty: number, dispositionTypeCode = 'SCRAP', version?: number) => {
    const { nc } = await p.poolState(pool);
    return post(`quality/nonconformances/${nc.nonconformance_id}/disposition-decisions`, version ?? nc.version_no, {
      dispositionTypeCode, decisionQty, uomId: Number(x.f.ids.uom), reason: '모은 불량',
    });
  };

  it('모인 LOT 어느 것의 검사 건으로 찾아도 나오고 어느 LOT 에서 몇 개가 왔는지 보인다 — 취소한 판정은 빠진다', async () => {
    const { first, pool } = await p.open(2);
    const second = await p.add(pool, 4);
    const from = (judged: Judged, qty: number, defectName: string) =>
      ({ inspectionResultId: judged.inspectionResultId, lotId: judged.lot.lotId, lotNo: judged.lot.lotNo, qty, defects: [{ defectName, defectQty: qty }] });
    for (const judged of [first, second]) {
      expect(await byRequest(judged)).toMatchObject([{
        nonconformanceNo: pool.nonconformanceNo, affectedQtyTotal: 6, removedFrom: [from(first, 2, '모으기 01'), from(second, 4, '모으기 02')],
      }]);
    }

    await p.cancel(first).expect(200);
    expect(await byRequest(first)).toEqual([]);
    expect(await byRequest(second)).toMatchObject([{ nonconformanceNo: pool.nonconformanceNo, affectedQtyTotal: 4, removedFrom: [from(second, 4, '모으기 02')] }]);
  });

  it('처분은 남은 수량 전부로만 하고, 화면을 연 뒤 불량이 더 들어오면 409 로 알린다', async () => {
    const { pool } = await p.open(2);
    const opened = (await p.poolState(pool)).nc.version_no;
    await p.add(pool, 4);

    const stale = await decide(pool, 2, 'SCRAP', opened);
    expect([stale.status, stale.body.code]).toEqual([409, 'VERSION_CONFLICT']);
    const part = await decide(pool, 2);
    expect([part.status, part.body.errors[0]]).toEqual([400, expect.objectContaining({ field: 'decisionQty', code: 'INVALID' })]);
    expect((await p.poolState(pool)).lot.status_code).toBe('DEFECTIVE');

    expect((await decide(pool, 6)).status).toBe(201);
    const { lot, nc } = await p.poolState(pool);
    expect([lot.status_code, nc.status_code]).toEqual(['SCRAPPED', 'DECIDED']);
  });

  it('특채 화면을 연 뒤 불량이 더 들어와도 409 로 알리고, 다시 불러온 수량으로는 저장된다', async () => {
    const { pool } = await p.open(2);
    await p.add(pool, 4);
    const { nc } = await p.poolState(pool);
    const concede = (approvedQty: number) => post('quality/concessions', null, {
      nonconformanceId: Number(nc.nonconformance_id), approvedQty, uomId: Number(x.f.ids.uom), validFrom: '2026-12-26', reason: '모은 불량',
    });
    const stale = await concede(2).expect(409);
    expect(conflicted(stale.body)).toBe(true);
    expect(stale.body).toMatchObject({ code: 'VERSION_CONFLICT', conflictCause: 'user' });
    expect((await p.poolState(pool)).lot.status_code).toBe('DEFECTIVE');

    await concede(6).expect(201);
    expect((await p.poolState(pool)).lot.status_code).toBe('NORMAL');
  });

  it('모은 불량을 재작업하다 못 고친 불량의 부적합도 모인 LOT 어느 것의 검사 건으로 찾고, 그 LOT 에는 불량을 더 담지 않는다', async () => {
    const { first, pool, workOrder } = await p.open(2);
    const second = await p.add(pool, 4);
    expect((await decide(pool, 6, 'REWORK')).status).toBe(201);
    const { nc } = await p.poolState(pool);
    const { body: issued } = await post(`quality/nonconformances/${nc.nonconformance_id}:issue-rework-work-order`, nc.version_no, {
      routingOperationId: Number(x.f.ids.routingOperation), orderQty: 6,
    }).expect(201);
    await x.prisma.work_order.update({ where: { work_order_id: BigInt(issued.workOrderId) }, data: { status_code: 'RELEASED' } });
    const unrepaired = async (defectQty: number) => (await post('production/production-results', null, {
      workOrderId: issued.workOrderId, uomId: Number(x.f.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-12-25T04:00:00.000Z', defectQty,
    }).expect(201)).body.reworkSplit as Pool;
    const split = await unrepaired(1);
    // 남은 전량을 못 고치면 나누지 않고 불량 LOT 에 부적합이 다시 선다.
    const rest = await unrepaired(5);
    expect([split.lotId === pool.lotId, rest.lotId === pool.lotId]).toEqual([false, true]);

    // 새 부적합이 처분 대기로 다시 섰어도 재작업하던 LOT 이다.
    expect((await p.remove(1, { workOrder })).defectLot.isNew).toBe(true);
    for (const judged of [first, second]) {
      expect(await byRequest(judged)).toMatchObject([
        { nonconformanceNo: pool.nonconformanceNo, removedFrom: [{ qty: 2 }, { qty: 4 }] },
        { nonconformanceNo: split.nonconformanceNo, affectedQtyTotal: 1, removedFrom: [] },
        { nonconformanceNo: rest.nonconformanceNo, affectedQtyTotal: 5, removedFrom: [] },
      ]);
    }
  });
});
