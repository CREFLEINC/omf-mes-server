/**
 * POP 「작업 이력」(P-02-17 · 사용자 결정 2026-12-09) — 마감된 W/O 와 진행 중 W/O 를 POP 이 다시 읽는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';

const DAY = 86_400_000;
const AT = (hour: number) => `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`;
const CLOSED_MESSAGE = '이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.';

describe('POP 작업 이력 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'PWH');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const ago = (days: number) => new Date(Date.now() - days * DAY);
  /** 진행 중 W/O 를 `closedAt` 에 마감된 것으로 만든다 — 마감 시각을 골라 두려고 상태를 직접 옮긴다. */
  const closedAt = async (operation: 'x_10' | 'oth_20', at: Date): Promise<bigint> => {
    const { workOrderId } = await fx.released(operation, 100, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CLOSED', closed_at: at } });
    return workOrderId;
  };
  const withStatus = async (statusCode: string): Promise<bigint> => {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: statusCode } });
    return workOrderId;
  };
  /** 이 실행이 만든 W/O 만 보려고 번호 앞머리로 거른다 — 응답 순서 그대로의 id. */
  const history = async (pop: PopTerminal, from: Date, to: Date, extra = '', q = `${fx.prefix}-${fx.wip.run}-WO`): Promise<number[]> => {
    const path = `/api/production/work-orders?workHistory=true&closedFrom=${from.toISOString()}&closedTo=${to.toISOString()}&q=${encodeURIComponent(q)}&size=200${extra}`;
    const response = await fx.asPop(fx.http().get(path), pop).expect(200);
    return (response.body.items as { workOrderId: number }[]).map((item) => item.workOrderId);
  };

  it('이력 목록 — 기간 안에 마감된 W/O 와 진행·중단 중인 W/O 만, 진행 중 먼저 · 마감 최신순으로 낸다', async () => {
    const inProgress = await withStatus('IN_PROGRESS');
    const closedOld = await closedAt('x_10', ago(3));
    const closedRecent = await closedAt('x_10', ago(1));
    const closedOutside = await closedAt('x_10', ago(30));
    const suspended = await withStatus('SUSPENDED');
    const releasedOnly = await withStatus('RELEASED');
    const cancelled = await withStatus('CANCELLED');
    const pop = await fx.pop(`H-${fx.wip.next()}`, { can_input_result: true });

    const ids = await history(pop, ago(7), ago(0));
    const mine = [inProgress, closedOld, closedRecent, closedOutside, suspended, releasedOnly, cancelled].map(Number);
    expect(ids.filter((id) => mine.includes(id))).toEqual([suspended, inProgress, closedRecent, closedOld].map(Number));
    // 기간을 옮기면 마감 쪽만 바뀌고 진행 중은 그대로 나온다.
    const older = await history(pop, ago(40), ago(20));
    expect(older.filter((id) => mine.includes(id))).toEqual([suspended, inProgress, closedOutside].map(Number));
  });

  it('이력 목록 — POP 은 배정된 공정의 W/O 만 보고, 「반납 가능」 단말이 fieldReturn 을 붙여도 넓어지지 않는다', async () => {
    const mapped = await closedAt('x_10', ago(1));
    const other = await closedAt('oth_20', ago(1));
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_start_work: true, can_return_material: true });

    const plain = await history(pop, ago(7), ago(0));
    expect(plain).toContain(Number(mapped));
    expect(plain).not.toContain(Number(other));
    expect(await history(pop, ago(7), ago(0), '&fieldReturn=true&statusCode=CLOSED&finalized=false')).not.toContain(Number(other));
    // 기간 없는 이력은 단말에도 400 이다(401 이 아니다 — 범위 안의 잘못된 질의).
    await fx.asPop(fx.http().get('/api/production/work-orders?workHistory=true'), pop).expect(400);
  });

  it('이력 목록 — 검색어가 그 W/O 가 만든 생산 LOT 번호와 전체가 같으면 찾고, 기간 밖에 마감된 W/O 는 찾지 않는다', async () => {
    const closedWithLots = async (at: Date) => {
      const made = await fx.released('x_10', 100, 2);
      await prisma.work_order.update({ where: { work_order_id: made.workOrderId }, data: { status_code: 'CLOSED', closed_at: at } });
      return made;
    };
    const recent = await closedWithLots(ago(1));
    const outside = await closedWithLots(ago(30));
    const pop = await fx.pop(`Q-${fx.wip.next()}`, { can_input_result: true });
    const lotNo = recent.slots[1].lot_no;
    const found = (q: string) => history(pop, ago(7), ago(0), '', q);

    expect(await found(lotNo)).toEqual([Number(recent.workOrderId)]);
    expect(await found(lotNo.slice(1))).toEqual([]);
    expect(await found(outside.slots[0].lot_no)).toEqual([]);
    // 작업 이력이 아닌 목록의 검색은 W/O 번호만 본다.
    const plain = await fx.http().get(`/api/production/work-orders?q=${encodeURIComponent(lotNo)}`).set('Cookie', fx.cookie).expect(200);
    expect(plain.body.items).toEqual([]);
  });

  /** 자재 투입 · 실적을 올리고 API 로 마감한 W/O — 실적이 반영된 생산 LOT 하나와 투입 한 줄이 있다. */
  const closedWithRecords = async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    const material = await fx.issuedLot(workOrderId, 100, AT(0));
    await fx.consume(workOrderId, material, 100, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, lot: slots[0], material };
  };
  const paths = (workOrderId: bigint) => [
    `/api/production/work-orders/${workOrderId}`,
    `/api/trace/lots?workOrderId=${workOrderId}`,
    `/api/production/material-consumptions?workOrderId=${workOrderId}`,
  ];
  const flagged = (path: string) => `${path}${path.includes('?') ? '&' : '?'}workHistory=true`;
  const workLogPath = (workOrderId: bigint) => `/api/production/work-orders/${workOrderId}/work-log`;
  const adjustmentsPath = (workOrderId: bigint) => `/api/production/work-orders/${workOrderId}/close-adjustments`;
  const toolUsagesPath = (workOrderId: bigint) => `/api/maintenance/tool-usages?workOrderId=${workOrderId}`;

  it('마감 W/O 읽기 — workHistory=true 를 붙이면 단건·LOT·투입을 읽고, 붙이지 않으면 「마감됐습니다」 그대로다', async () => {
    const { workOrderId, lot, material } = await closedWithRecords();
    const pop = await fx.pop(`C-${fx.wip.next()}`, { can_input_material: true });

    for (const path of paths(workOrderId)) {
      const plain = await fx.asPop(fx.http().get(path), pop).expect(401);
      expect(plain.body.errors[0].message).toBe(CLOSED_MESSAGE);
    }
    const [detail, lots, consumptions] = await Promise.all(paths(workOrderId).map((path) => fx.asPop(fx.http().get(flagged(path)), pop).expect(200)));
    expect(detail.body).toMatchObject({ workOrderId: Number(workOrderId), statusCode: 'CLOSED' });
    expect((lots.body.items as { lotId: number }[]).map((item) => item.lotId)).toContain(Number(lot.lot_id));
    // 투입 줄에 화면 표시 칸이 실린다 — 줄마다 품목·LOT·작업자를 따로 묻지 않는다.
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: material.itemId }, include: { uom: true } });
    const worker = await prisma.worker.findUniqueOrThrow({ where: { worker_no: fx.wip.workerNo } });
    expect(consumptions.body.items).toEqual([expect.objectContaining({
      itemCode: item.item_code, itemName: item.item_name, lotNo: material.lotNo,
      uomCode: expect.any(String), workerNo: worker.worker_no, workerName: worker.worker_name,
    })]);
  });

  it('마감 W/O 읽기 — 취소·시작 전 W/O 와 배정되지 않은 공정의 W/O 는 workHistory=true 여도 못 읽는다', async () => {
    const pop = await fx.pop(`X-${fx.wip.next()}`, { can_start_work: true });
    const scoped = (workOrderId: bigint) => [...[...paths(workOrderId), adjustmentsPath(workOrderId), toolUsagesPath(workOrderId)].map(flagged), workLogPath(workOrderId)];
    const denied = async (workOrderId: bigint) => {
      for (const path of scoped(workOrderId)) await fx.asPop(fx.http().get(path), pop).expect(401);
    };
    await denied(await withStatus('CANCELLED'));
    await denied(await withStatus('RELEASED'));
    await denied(await closedAt('oth_20', ago(1)));
    // 진행 중 W/O 는 붙여도 읽는다 — 이력 목록에 나오는 W/O 다.
    const inProgress = await withStatus('IN_PROGRESS');
    for (const path of scoped(inProgress)) await fx.asPop(fx.http().get(path), pop).expect(200);
  });

  it('탭 — 마감된 W/O 의 반납과 툴 사용실적을 workHistory=true 로만 읽는다, 반납은 취소한 줄도 낸다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    const material = await fx.issuedLot(workOrderId, 100, AT(0));
    const adjust = (body: Record<string, unknown>) =>
      fx.http().post(adjustmentsPath(workOrderId)).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
    const kept = await adjust({ kind: 'FIELD_RETURN', lotId: Number(material.lotId), qty: 15 }).expect(201);
    await adjust({ kind: 'SCRAP', lotId: Number(material.lotId), qty: 5, reason: '공정 중 오염' }).expect(201);
    const undone = await adjust({ kind: 'FIELD_RETURN', lotId: Number(material.lotId), qty: 10 }).expect(201);
    await fx.http().post(`${adjustmentsPath(workOrderId)}/${undone.body.adjustmentId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send().expect(200);
    const worker = await prisma.worker.findUniqueOrThrow({ where: { worker_no: fx.wip.workerNo } });
    const mold = await prisma.mold.create({ data: {
      plant_id: fx.wip.ids.plant, mold_code: `${fx.prefix}-${fx.wip.run}-M${fx.wip.next()}`, mold_name: '이력 금형', status_code: 'IN_USE', tool_type_code: 'MOLD',
    } });
    await prisma.tool_usage.create({ data: {
      mold_id: mold.mold_id, work_order_id: workOrderId, shot_count: 1250n, collection_method_code: 'DIRECT', occurred_at: new Date(AT(1)), recorded_by: worker.worker_id,
    } });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CLOSED', closed_at: ago(1) } });
    const pop = await fx.pop(`T-${fx.wip.next()}`, { can_start_work: true });

    const returns = await fx.asPop(fx.http().get(`${flagged(adjustmentsPath(workOrderId))}&kind=FIELD_RETURN`), pop).expect(200);
    expect((returns.body.items as { adjustmentId: number; qty: number; cancelledAt?: string }[]).map((row) => [row.adjustmentId, row.qty, typeof row.cancelledAt]))
      .toEqual([[undone.body.adjustmentId, 10, 'string'], [kept.body.adjustmentId, 15, 'undefined']]);
    const usages = await fx.asPop(fx.http().get(flagged(toolUsagesPath(workOrderId))), pop).expect(200);
    expect(usages.body.items).toEqual([expect.objectContaining({
      moldCode: mold.mold_code, shotCount: 1250, recordedByWorkerNo: worker.worker_no, recordedByWorkerName: worker.worker_name,
    })]);

    // 이력 표시가 없으면 POP 에 열리지 않는다 — 툴 사용실적은 W/O 를 정해야 한다.
    await fx.asPop(fx.http().get(adjustmentsPath(workOrderId)), pop).expect(401);
    await fx.asPop(fx.http().get(toolUsagesPath(workOrderId)), pop).expect(401);
    await fx.asPop(fx.http().get('/api/maintenance/tool-usages?workHistory=true'), pop).expect(401);
  });

  it('재출력 — 마감된 W/O 의 생산 LOT 라벨을 POP 이 다시 발행한다', async () => {
    const { lot } = await closedWithRecords();
    const pop = await fx.pop(`L-${fx.wip.next()}`, { can_input_result: true, can_print_label: true });
    const issue = (body: Record<string, unknown> = {}) => fx.asPop(fx.http().post('/api/app/document-issues').set('Idempotency-Key', randomUUID()), pop)
      .send({ documentTypeCode: 'PRODUCTION_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: Number(lot.lot_id) }], ...body });

    const first = await issue().expect(201);
    expect(first.body.items[0]).toMatchObject({ issueSeq: 1 });
    const again = await issue({ reissueReasonCode: 'DAMAGED' }).expect(201);
    expect(again.body.items[0]).toMatchObject({ issueSeq: 2, lotNo: lot.lot_no });
  });

  describe('작업 기록', () => {
    const WORKER = { performedByName: 'PWH 작업자', performedByWorkerNo: 'PWH-WK' };
    const sessions = '/api/production/work-sessions';
    const post = (pop: PopTerminal, path: string, body: Record<string, unknown>) =>
      fx.asPop(fx.http().post(path).set('Idempotency-Key', randomUUID()), pop).send(body);
    const workLog = async (pop: PopTerminal, workOrderId: bigint) =>
      (await fx.asPop(fx.http().get(workLogPath(workOrderId)), pop).expect(200)).body as Record<string, unknown>[];
    /** POP 이 세션을 열고 중단까지 한 W/O. */
    const stopped = async (pop: PopTerminal) => {
      const { workOrderId, slots } = await fx.released('x_10', 100, 1);
      const opened = await post(pop, sessions, { workOrderId: Number(workOrderId), startedAt: AT(1) }).expect(201);
      const sessionId = opened.body.workSessionId as number;
      const reason = await prisma.code_value.findFirstOrThrow({ where: { code_group: { group_code: 'WORK_SESSION_EVENT_REASON' }, is_active: true } });
      await post(pop, `${sessions}/${sessionId}/events`, { eventTypeCode: 'STOP', occurredAt: AT(2), reasonCode: reason.code }).expect(201);
      return { workOrderId, lot: slots[0], sessionId, reason };
    };

    it('시작·중단·재개·종료·마감을 차례로 내고 줄마다 한 사람과 단말을 싣는다 — 마감은 사건 시각이 더 늦어도 맨 끝이다', async () => {
      const pop = await fx.pop(`G-${fx.wip.next()}`, { can_start_work: true });
      const terminal = await prisma.terminal.findUniqueOrThrow({ where: { terminal_id: pop.terminalId } });
      const { workOrderId, lot, sessionId, reason } = await stopped(pop);
      await post(pop, `${sessions}/${sessionId}/events`, { eventTypeCode: 'RESUME', occurredAt: AT(3) }).expect(201);
      await post(pop, `${sessions}/${sessionId}:end`, { endedAt: AT(4) }).expect(200);

      const event = { ...WORKER, workSessionId: sessionId, sessionNo: 1, terminalCode: terminal.terminal_code };
      const events = [
        { entryTypeCode: 'START', occurredAt: AT(1), ...event },
        { entryTypeCode: 'STOP', occurredAt: AT(2), reasonCode: reason.code, reasonName: reason.code_name, ...event },
        { entryTypeCode: 'RESUME', occurredAt: AT(3), ...event },
        { entryTypeCode: 'END', occurredAt: AT(4), ...event },
      ];
      expect(await workLog(pop, workOrderId)).toEqual(events);
      // 시작 사건도 작업자를 칸에 남긴다 — 응답만 보면 주작업자로 채운 것과 구분되지 않는다.
      const worker = await prisma.worker.findUniqueOrThrow({ where: { worker_no: pop.workerNo } });
      const recorded = await prisma.work_session_event.findMany({ where: { work_session_id: BigInt(sessionId) }, select: { performed_worker_id: true } });
      expect(recorded.map((row) => row.performed_worker_id)).toEqual(Array(4).fill(worker.worker_id));

      await fx.result(workOrderId, lot.lot_id, 100, AT(5)).expect(201);
      await post(pop, `/api/production/work-orders/${workOrderId}:close`, {}).set('If-Match', String(await fx.version(workOrderId))).expect(200);
      // 단말 시계가 앞서 간 종료 사건 — 마감 시각보다 늦게 적혔다.
      await prisma.work_session_event.updateMany({ where: { work_session_id: BigInt(sessionId), event_type_code: 'END' }, data: { occurred_at: new Date('2099-01-01T00:00:00.000Z') } });
      const closed = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
      expect(await workLog(pop, workOrderId)).toEqual([
        ...events.slice(0, 3),
        { ...events[3], occurredAt: '2099-01-01T00:00:00.000Z' },
        { entryTypeCode: 'CLOSE', occurredAt: closed.closed_at?.toISOString(), ...WORKER },
      ]);
    });

    it('작업자 칸이 없던 옛 사건은 시작만 주작업자로 채우고, 관리웹 강제 종료·마감은 계정 이름을 싣는다', async () => {
      const pop = await fx.pop(`O-${fx.wip.next()}`, { can_start_work: true });
      const { workOrderId, lot, sessionId } = await stopped(pop);
      await prisma.work_session_event.updateMany({ where: { work_session_id: BigInt(sessionId) }, data: { performed_worker_id: null } });
      await fx.http().post(`${sessions}/${sessionId}:force-end`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({ reason: '단말 고장' }).expect(200);
      await fx.result(workOrderId, lot.lot_id, 100, AT(5)).expect(201);
      expect((await fx.close(workOrderId)).status).toBe(200);

      const [start, stop, forceEnd, close] = await workLog(pop, workOrderId);
      expect(start).toMatchObject({ entryTypeCode: 'START', ...WORKER });
      expect(stop).toMatchObject({ entryTypeCode: 'STOP' });
      expect(stop).not.toHaveProperty('performedByName');
      expect(forceEnd).toMatchObject({ entryTypeCode: 'FORCE_END', performedByName: 'PWH 검사', remarks: '단말 고장' });
      expect(close).toMatchObject({ entryTypeCode: 'CLOSE', performedByName: 'PWH 검사' });
      for (const entry of [forceEnd, close]) expect(entry).not.toHaveProperty('performedByWorkerNo');
    });
  });
});
