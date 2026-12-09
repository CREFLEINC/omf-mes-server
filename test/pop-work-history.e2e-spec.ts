/**
 * POP 「작업 이력」(P-02-17 · 사용자 결정 2026-12-09) — 마감된 W/O 와 진행 중 W/O 를 POP 이 다시 읽는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';

const DAY = 86_400_000;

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
  const history = async (pop: PopTerminal, from: Date, to: Date, extra = ''): Promise<number[]> => {
    const q = encodeURIComponent(`${fx.prefix}-${fx.wip.run}-WO`);
    const path = `/api/production/work-orders?workHistory=true&closedFrom=${from.toISOString()}&closedTo=${to.toISOString()}&q=${q}&size=200${extra}`;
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
});
