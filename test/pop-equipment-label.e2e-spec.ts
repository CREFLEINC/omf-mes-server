/**
 * POP 설비 QR 라벨(사용자 결정 2026-12-26 · omf-mes-client#2919) — P-05-03 이 금형 라벨과 같은 규칙으로 설비 라벨을 낸다.
 * 발행 차수는 설비마다 세고, 두 번째부터 재발행 사유가 필요하고, 단말 공장의 설비만 낸다. 그림은 POP 이 짜서 서버 렌디션이 없다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const issuedShape = contractValidator('app-공통.json', 'POST /app/document-issues', 201);
const summaryShape = contractValidator('app-공통.json', 'GET /app/document-issues/summary');

describe('POP 설비 QR 라벨 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  /** 단말 공장 POP · 다른 공장 POP(그 공장 작업자). */
  let pop: PopTerminal, popOtherPlant: PopTerminal;
  let otherPlantId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `EQL${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();

    const { plant, unit } = fx.wip.ids;
    const home = await prisma.plant.findUniqueOrThrow({ where: { plant_id: plant } });
    otherPlantId = (await prisma.plant.create({ data: {
      legal_entity_id: home.legal_entity_id, plant_code: `${fx.prefix}-P2`, plant_name: '다른 공장', timezone_code: home.timezone_code,
    } })).plant_id;
    const worker = await prisma.worker.create({ data: {
      worker_no: `${fx.prefix}-W2`, worker_name: '다른 공장 작업자', business_unit_id: unit, plant_id: otherPlantId, status_code: 'EMPLOYED',
    } });
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${fx.prefix}-${fx.run}-POP-F`, plant_id: otherPlantId, terminal_type_code: 'POP', status_code: 'RUNNING',
    } });
    popOtherPlant = {
      terminalId: terminal.terminal_id, workerNo: worker.worker_no,
      token: app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(otherPlantId) }),
    };
    // 라벨 화면(P-05-03)은 공정 기능을 보지 않는다 — 아무 기능도 켜지 않은 POP 으로 낸다.
    pop = await fx.pop('LABEL', {});
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const equipment = async (plantId: bigint = fx.wip.ids.plant) => prisma.equipment.create({ data: {
    plant_id: plantId, equipment_code: `${fx.prefix}-${randomUUID().slice(0, 8)}`, equipment_name: '사출기 7호', equipment_type_code: 'MACHINE', status_code: 'IN_SERVICE',
  } });
  const issue = (terminal: PopTerminal, body: Record<string, unknown>) =>
    fx.asPop(fx.http().post('/api/app/document-issues').set('Idempotency-Key', randomUUID()).send(body), terminal);
  const label = (equipmentId: bigint, extra: Record<string, unknown> = {}) => ({
    documentTypeCode: 'EQUIPMENT_LABEL', targets: [{ targetTypeCode: 'EQUIPMENT', targetId: Number(equipmentId) }], ...extra,
  });
  const summary = (terminal: PopTerminal, equipmentId: bigint) => fx.asPop(fx.http().get('/api/app/document-issues/summary').query({
    targetTypeCode: 'EQUIPMENT', targetIds: String(equipmentId), documentTypeCode: 'EQUIPMENT_LABEL',
  }), terminal);

  it('POP 이 설비 라벨을 내면 차수가 설비마다 서고, 두 번째부터는 재발행 사유가 있어야 하고, 인쇄 결과가 요약에 보인다', async () => {
    const machine = await equipment();
    const another = await equipment();

    const first = await issue(pop, label(machine.equipment_id)).expect(201);
    expect(issuedShape(first.body)).toBe(true);
    expect(first.body.items[0]).toMatchObject({
      documentTypeCode: 'EQUIPMENT_LABEL', issueSeq: 1, printOutcome: 'PENDING', terminalId: Number(pop.terminalId),
      target: { targetTypeCode: 'EQUIPMENT', targetId: Number(machine.equipment_id), displayName: '사출기 7호' },
    });

    const missing = await issue(pop, label(machine.equipment_id)).expect(422);
    expect(missing.body.errors[0]).toMatchObject({ field: 'reissueReasonCode' });
    const second = await issue(pop, label(machine.equipment_id, { reissueReasonCode: 'DAMAGED' })).expect(201);
    expect(second.body.items[0]).toMatchObject({ issueSeq: 2, reissueReasonCode: 'DAMAGED' });
    // 차수는 설비마다 따로 선다 — 다른 설비의 첫 라벨은 사유 없이 1차다.
    expect((await issue(pop, label(another.equipment_id)).expect(201)).body.items[0]).toMatchObject({ issueSeq: 1 });

    await fx.asPop(fx.http().post(`/api/app/document-issues/${String(second.body.items[0].documentIssueLogId)}:report-print`)
      .set('Idempotency-Key', randomUUID()).send({ outcome: 'SUCCEEDED' }), pop).expect(200);
    const counted = await summary(pop, machine.equipment_id).expect(200);
    expect(summaryShape(counted.body)).toBe(true);
    expect(counted.body.items).toEqual([expect.objectContaining({
      targetId: Number(machine.equipment_id), issueCount: 2, lastIssueSeq: 2, lastPrintOutcome: 'SUCCEEDED',
    })]);
  });

  it('다른 공장 설비는 라벨을 내지도 발행 횟수를 보지도 못하고, 그 공장 POP 은 낸다', async () => {
    const foreign = await equipment(otherPlantId);

    await issue(pop, label(foreign.equipment_id)).expect(401);
    await summary(pop, foreign.equipment_id).expect(401);
    expect(await prisma.document_issue_log.count({ where: { target_type_code: 'EQUIPMENT', target_id: foreign.equipment_id } })).toBe(0);

    await issue(popOtherPlant, label(foreign.equipment_id)).expect(201);
  });

  it('설비 라벨은 설비에만, 금형 라벨은 금형에만 낸다', async () => {
    const machine = await equipment();
    const target = [{ targetTypeCode: 'EQUIPMENT', targetId: Number(machine.equipment_id) }];

    const asTool = await issue(pop, { documentTypeCode: 'TOOL_LABEL', targets: target }).expect(422);
    expect(asTool.body.errors[0]).toMatchObject({ field: 'targets[0].targetTypeCode', code: 'INVALID' });
    const mold = await prisma.mold.create({ data: {
      plant_id: fx.wip.ids.plant, mold_code: `${fx.prefix}-${randomUUID().slice(0, 8)}`, mold_name: '금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD',
    } });
    const asEquipment = await issue(pop, { documentTypeCode: 'EQUIPMENT_LABEL', targets: [{ targetTypeCode: 'MOLD', targetId: Number(mold.mold_id) }] }).expect(422);
    expect(asEquipment.body.errors[0]).toMatchObject({ field: 'targets[0].targetTypeCode', code: 'INVALID' });
    expect(await prisma.document_issue_log.count({ where: { OR: [
      { target_type_code: 'EQUIPMENT', target_id: machine.equipment_id }, { target_type_code: 'MOLD', target_id: mold.mold_id },
    ] } })).toBe(0);
  });
});
