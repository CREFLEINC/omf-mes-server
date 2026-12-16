/**
 * POP 이 고른 W/O 의 취소를 상세로 확인한다(사용자 결정 2026-12-16) — 편성 수정이 배포된 W/O 를 취소해도 POP 화면에 남아 있다.
 * 배포된 적 있는 취소 W/O 의 상세만 연다. 쓰기와 다른 읽기는 지금처럼 401 「이 W/O 는 취소됐습니다」다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';

const CANCELLED_MESSAGE = '이 W/O 는 취소됐습니다 — W/O 목록을 새로 고쳐 확인하세요.';

describe('POP 취소된 W/O 상세 읽기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pop: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `PCR${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
    pop = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const detail = (workOrderId: bigint, terminal = pop) => fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}`), terminal);
  const cancel = (workOrderId: bigint) => prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CANCELLED' } });

  it('배포된 뒤 취소된 W/O 는 POP 이 상세를 읽고 statusCode 가 CANCELLED 다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    await cancel(workOrderId);

    expect((await detail(workOrderId).expect(200)).body.statusCode).toBe('CANCELLED');
  });

  it('상세만 연다 — 취소된 W/O 의 투입 미리 판정은 지금처럼 401 「취소됐습니다」다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    const lot = await fx.issuedLot(workOrderId, 10, '2026-12-08T00:00:00.000Z');
    await cancel(workOrderId);

    const { body } = await fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}/input-check`).query({ lotId: Number(lot.lotId) }), pop)
      .expect(401);
    expect(body.errors[0]).toMatchObject({ code: 'PERMISSION_DENIED', message: CANCELLED_MESSAGE });
  });

  it('배포 전에 취소된 W/O 와 이 단말 공정 매핑 밖의 취소 W/O 는 읽지 못한다', async () => {
    const planned = await fx.wip.plannedWorkOrder('x_10');
    await cancel(planned);
    await detail(planned).expect(401);

    const { workOrderId } = await fx.released('x_10', 100, 1);
    await cancel(workOrderId);
    const other = await fx.pop(`O-${fx.wip.next()}`, { can_input_material: true }, fx.wip.ids.p20);
    await detail(workOrderId, other).expect(401);
  });
});
