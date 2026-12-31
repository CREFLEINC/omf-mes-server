/**
 * 피처 008 S4 — 분할 LOT 라벨 목록 `GET /logistics/split-material-lots`(POP P-01-02 · omf-all-around#289 · T016).
 * 분할 LOT·출고·라벨 발행 기록은 직접 넣는다 — 분할 자체는 `logistics-picking-issue.e2e-spec.ts` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { materialLotLabelQty } from '../src/core/lot';
import { loadMaterialLotSummaries } from '../src/logistics/material-lot-batch/material-lot-view';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'E8SL';
const LIST = '/api/logistics/split-material-lots';
const DAY = (offset: number): Date => new Date(Date.now() + offset * 86_400_000);

interface Row {
  lotId: number;
  lotNo: string;
  qty: number;
  supplier: { supplierCode: string } | null;
  rowKind: 'SPLIT' | 'REMAINING_PARENT';
  parentLot: { lotId: number; lotNo: string } | null;
  goodsIssue: { goodsIssueNo: string; lineNo: number };
  sourceWarehouse: { warehouseId: number; warehouseCode: string; warehouseName: string };
  destination: { warehouseCode: string; locationCode: string; systemRoleCode: string | null } | null;
  labelIssue: { issueCount: number; lastIssueSeq: number; lastPrintOutcomeCode: string | null } | null;
}

describe('피처 008 S4 — 분할 LOT 라벨 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let cookie: string;
  let narrowCookie: string;
  let popToken: string;
  let foreignPopToken: string;
  let mobileToken: string;
  const ids: Record<string, bigint> = {};
  let seq = 0;
  let splitSeq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    await cleanup();
    await makeMasters();
    cookie = await makeUser('ALL', ['P-01-02']);
    narrowCookie = await makeUser('NARROW', ['P-01-01']);
    popToken = await terminalToken(ids.plant, 'POP');
    foreignPopToken = await terminalToken(ids.foreignPlant, 'POP');
    mobileToken = await terminalToken(ids.plant, 'MOBILE');
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('US2-1·US2-6·SC-004 미발행은 기간과 상관없이 오래된 순으로 나오고 unprintedCount 를 싣는다', async () => {
    const old = await split(300, DAY(-8));
    const fresh = await split(200, DAY(0));

    const body = await list(`plantId=${String(ids.plant)}`);
    expect(body.items.map((row: Row) => row.lotId)).toEqual([old.lotId, fresh.lotId].map(Number));
    expect(body.unprintedCount).toBe(2);
    const first = body.items[0] as Row;
    // 라벨 면 값 — 수량은 분할 수량, 공급사는 원조 입하, 부모·출고·도착.
    expect(first).toMatchObject({
      lotNo: `${PREFIX}-A|300|260731|SUP|0001-S1`, qty: 300,
      supplier: { supplierCode: `${PREFIX}-S` },
      parentLot: { lotId: Number(ids.root), lotNo: `${PREFIX}-A|1000|260731|SUP|0001` },
      goodsIssue: { goodsIssueNo: `${PREFIX}-GI-1`, lineNo: 1 },
      destination: { warehouseCode: `${PREFIX}-WIP`, locationCode: `${PREFIX}-WIP-01`, systemRoleCode: null },
      labelIssue: null,
    });
  });

  it('#485 도착 위치가 서버가 만든 「창고 전체」 자리면 역할을 함께 준다 — 화면이 코드 대신 이름을 보인다', async () => {
    // 새 LOT 을 만들면 뒤 테스트의 미발행 건수가 바뀐다 — 앞 테스트의 분할 LOT 출고 도착만 잠깐 바꿨다가 돌려놓는다.
    const target = (await list(`plantId=${String(ids.plant)}`)).items[0] as Row;
    const whole = await prisma.location.findFirstOrThrow({
      where: { warehouse: { warehouse_code: `${PREFIX}-WIP` }, system_role_code: 'WAREHOUSE_WHOLE' },
    });
    const issueNo = target.goodsIssue.goodsIssueNo;
    await prisma.goods_issue.update({ where: { goods_issue_no: issueNo }, data: { destination_id: whole.location_id } });
    try {
      const row = (await list(`plantId=${String(ids.plant)}`)).items.find((item: Row) => item.lotId === target.lotId) as Row;
      expect(row.destination).toEqual({ warehouseCode: `${PREFIX}-WIP`, locationCode: whole.location_code, systemRoleCode: 'WAREHOUSE_WHOLE' });
    } finally {
      await prisma.goods_issue.update({ where: { goods_issue_no: issueNo }, data: { destination_id: ids.wipLocation } });
    }
  });

  it('US2-2·US2-3 찍으면 빠지고(PENDING 포함), 인쇄 실패는 남고, 실패 뒤 다시 찍으면 빠진다', async () => {
    const printed = await split(10, DAY(-1));
    const failed = await split(20, DAY(-1));
    const pending = await split(30, DAY(-1));
    await label(printed.lotId, 1, 'SUCCEEDED');
    await label(failed.lotId, 1, 'FAILED');
    await label(pending.lotId, 1, 'PENDING');

    const unprinted = (await list(`plantId=${String(ids.plant)}`)).items.map((row: Row) => row.lotId);
    expect(unprinted).toContain(Number(failed.lotId));
    expect(unprinted).not.toContain(Number(printed.lotId));
    expect(unprinted).not.toContain(Number(pending.lotId));
    const failedRow = (await list(`plantId=${String(ids.plant)}`)).items.find((row: Row) => row.lotId === Number(failed.lotId)) as Row;
    expect(failedRow.labelIssue).toMatchObject({ issueCount: 1, lastIssueSeq: 1, lastPrintOutcomeCode: 'FAILED' });

    await label(failed.lotId, 2, 'SUCCEEDED');
    const printedList = await list(`plantId=${String(ids.plant)}&labelState=PRINTED`);
    expect(printedList.items.map((row: Row) => row.lotId)).toEqual(
      expect.arrayContaining([printed.lotId, failed.lotId, pending.lotId].map(Number)),
    );
    expect(printedList.items.find((row: Row) => row.lotId === Number(failed.lotId)).labelIssue).toMatchObject({ issueCount: 2, lastIssueSeq: 2 });
    expect((await list(`plantId=${String(ids.plant)}`)).unprintedCount).toBe(2);
  });

  it('LOT 을 지정하면 그 LOT 의 줄과 미발행 건수만 준다 — 다른 조건은 그대로 걸린다', async () => {
    const [mine, printed, other] = [await split(11, DAY(-1)), await split(12, DAY(-1)), await split(13, DAY(-1))];
    await label(printed.lotId, 1, 'SUCCEEDED');
    const only = async (state: string, ...lots: { lotId: bigint | number }[]) => {
      const body = await list(`plantId=${String(ids.plant)}&labelState=${state}&lotIds=${lots.map((lot) => String(lot.lotId)).join(',')}`);
      expect(body.page.total).toBe(body.items.length);
      return [body.items.map((row: Row) => row.lotId), body.unprintedCount];
    };
    expect(await only('UNPRINTED', mine, printed)).toEqual([[Number(mine.lotId)], 1]);
    expect(await only('PRINTED', mine, printed)).toEqual([[Number(printed.lotId)], 1]);
    // 전체 목록의 줄과 같은 값이다.
    const whole = (await list(`plantId=${String(ids.plant)}`)).items as Row[];
    const picked = (await list(`plantId=${String(ids.plant)}&lotIds=${String(other.lotId)}`)).items as Row[];
    expect(picked).toEqual(whole.filter((row) => row.lotId === Number(other.lotId)));
    for (const lot of [mine, other]) await label(lot.lotId, 1, 'SUCCEEDED');
  });

  it('찍음 목록은 출고일 기간(기본 최근 7일)으로 거른다 — 미발행 건수는 기간과 상관없다', async () => {
    const longAgo = await split(5, DAY(-30));
    await label(longAgo.lotId, 1, 'SUCCEEDED');

    const recent = await list(`plantId=${String(ids.plant)}&labelState=PRINTED`);
    expect(recent.items.map((row: Row) => row.lotId)).not.toContain(Number(longAgo.lotId));
    const from = DAY(-31).toISOString().slice(0, 10);
    const ranged = await list(`plantId=${String(ids.plant)}&labelState=PRINTED&issuedFrom=${from}`);
    expect(ranged.items.map((row: Row) => row.lotId)).toContain(Number(longAgo.lotId));
  });

  it('omf-all-around#458 라벨을 찍은 분할 LOT 의 수량을 재고 조정으로 바꾸면 다시 발행 대기다 — 재고가 남아 있을 때만', async () => {
    const { lotId } = await split(40, DAY(-1));
    await balance(lotId, 40);
    await labelAt(lotId, new Date(Date.now() - 60_000));
    const pending = async () => ((await list(`plantId=${String(ids.plant)}&size=200`)).items as (Row & { labelQtyChanged: boolean })[]).find((row) => row.lotId === Number(lotId));
    expect(await pending()).toBeUndefined();

    await adjust(lotId, -5);
    expect(await pending()).toMatchObject({ rowKind: 'SPLIT', labelQtyChanged: true });

    await prisma.inventory_balance.updateMany({ where: { lot_id: lotId }, data: { on_hand_qty: 0 } });
    expect(await pending()).toBeUndefined();
  });

  it('US2-5 분할이 아닌 LOT(전량 출고한 원래 LOT)은 나오지 않는다', async () => {
    const body = await list(`plantId=${String(ids.plant)}&size=200`);
    expect(body.items.map((row: Row) => row.lotId)).not.toContain(Number(ids.root));
  });

  it('FR-007 분할 LOT 에 자재 LOT 라벨을 발행할 수 있다(P-01-02 권한)', async () => {
    const lot = await split(7, DAY(0));
    const issued = await request(app.getHttpServer())
      .post('/api/app/document-issues')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: Number(lot.lotId) }] });
    expect(issued.status).toBe(201);
    // 발행 기록이 생기면 인쇄 결과 보고 전(PENDING 또는 비어 있음)이어도 미발행에서 빠진다.
    const unprinted = (await list(`plantId=${String(ids.plant)}&size=200`)).items.map((row: Row) => row.lotId);
    expect(unprinted).not.toContain(Number(lot.lotId));
  });

  it('POP 단말은 자기 공장만 — 다른 공장·모바일 단말은 401, 권한 없는 계정은 403', async () => {
    const own = await request(app.getHttpServer()).get(`${LIST}?plantId=${String(ids.plant)}`)
      .set('Authorization', `Bearer ${popToken}`).expect(200);
    expect(own.body.unprintedCount).toBeGreaterThan(0);
    await request(app.getHttpServer()).get(`${LIST}?plantId=${String(ids.plant)}`)
      .set('Authorization', `Bearer ${foreignPopToken}`).expect(401);
    await request(app.getHttpServer()).get(`${LIST}?plantId=${String(ids.plant)}`)
      .set('Authorization', `Bearer ${mobileToken}`).expect(401);
    await request(app.getHttpServer()).get(`${LIST}?plantId=${String(ids.plant)}`).set('Cookie', narrowCookie).expect(403);
    // 다른 공장 질의는 그 공장 것만 — 이 공장의 분할 LOT 은 섞이지 않는다.
    const foreign = await request(app.getHttpServer()).get(`${LIST}?plantId=${String(ids.foreignPlant)}`).set('Cookie', cookie).expect(200);
    expect(foreign.body).toMatchObject({ items: [], unprintedCount: 0 });
  });

  it('점검 26 출고 창고로 거른다 — 질의 warehouseId · 창고가 지정된 POP 은 질의 없이도 · unprintedCount 도 같은 조건', async () => {
    await split(11, DAY(0));
    const other = await split(12, DAY(0), ids.root, ids.warehouse2);
    const only = [Number(other.lotId)];

    const byQuery = await list(`plantId=${String(ids.plant)}&warehouseId=${String(ids.warehouse2)}`);
    expect(byQuery.items.map((row: Row) => row.lotId)).toEqual(only);
    expect(byQuery.unprintedCount).toBe(1);
    expect(byQuery.items[0].sourceWarehouse).toEqual({
      warehouseId: Number(ids.warehouse2), warehouseCode: `${PREFIX}-M2`, warehouseName: 'M2',
    });

    const popM2 = await terminalToken(ids.plant, 'POP', ids.warehouse2);
    const byTerminal = await request(app.getHttpServer()).get(`${LIST}?plantId=${String(ids.plant)}`)
      .set('Authorization', `Bearer ${popM2}`).expect(200);
    expect(byTerminal.body.items.map((row: Row) => row.lotId)).toEqual(only);
    expect(byTerminal.body.unprintedCount).toBe(1);
    // 단말 창고와 다른 질의는 둘 다 맞는 출고가 없어 비어 있다.
    const mismatch = await request(app.getHttpServer()).get(`${LIST}?plantId=${String(ids.plant)}&warehouseId=${String(ids.warehouse)}`)
      .set('Authorization', `Bearer ${popM2}`).expect(200);
    expect(mismatch.body).toMatchObject({ items: [], unprintedCount: 0 });
  });

  describe('omf-all-around#407 부분 출고 뒤 창고에 남은 원래 LOT', () => {
    const ISSUES = '/api/app/document-issues';
    const issue = (lotId: bigint, reason?: string) => request(app.getHttpServer())
      .post(ISSUES).set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({
        documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: Number(lotId) }],
        ...(reason === undefined ? {} : { reissueReasonCode: reason }),
      });
    const rowOf = async (lotId: bigint, state = 'UNPRINTED'): Promise<Row | undefined> =>
      ((await list(`plantId=${String(ids.plant)}&labelState=${state}&size=200`)).items as Row[]).find((row) => row.lotId === Number(lotId));

    it('라벨 뒤 300 중 100 을 부분 출고하면 분할(100)과 남은 원래(200) 두 줄이 같은 출고로 이어 나온다', async () => {
      const root = await rootLot('R1', 300, 200);
      await labelAt(root, DAY(-3));
      const child = await split(100, DAY(-2), root);

      const items = (await list(`plantId=${String(ids.plant)}&size=200`)).items as Row[];
      const at = items.findIndex((row) => row.lotId === Number(child.lotId));
      expect(items[at]).toMatchObject({ rowKind: 'SPLIT', qty: 100 });
      expect(items[at + 1]).toMatchObject({
        rowKind: 'REMAINING_PARENT', lotId: Number(root), lotNo: `${PREFIX}-A|300|260731|SUP|R1`, qty: 200,
        parentLot: null, destination: null, goodsIssue: { goodsIssueNo: items[at].goodsIssue.goodsIssueNo },
        labelIssue: { issueCount: 1, lastPrintOutcomeCode: 'SUCCEEDED' },
      });
    });

    it('남은 원래 LOT 은 사유 없이 재발행되고 서버가 LOT_SPLIT 을 붙인다 — 찍으면 찍음으로, 다시 부분 출고하면 150 으로 돌아온다', async () => {
      const root = await rootLot('R2', 300, 200);
      await labelAt(root, DAY(-3));
      await split(100, DAY(-2), root);

      const issued = await issue(root);
      expect(issued.status).toBe(201);
      const log = await prisma.document_issue_log.findFirstOrThrow({
        where: { target_id: root, document_type_code: 'MATERIAL_LOT_LABEL' }, orderBy: { issue_seq: 'desc' },
      });
      expect(log).toMatchObject({ issue_seq: 2, reissue_reason_code: 'LOT_SPLIT' });
      expect(await rowOf(root)).toBeUndefined();
      expect(await rowOf(root, 'PRINTED')).toMatchObject({ rowKind: 'REMAINING_PARENT', qty: 200 });

      await split(50, new Date(Date.now() + 60_000), root);
      expect(await rowOf(root)).toMatchObject({ rowKind: 'REMAINING_PARENT', qty: 150 });
    });

    it('인쇄 실패 뒤 다시 찍으면 사유를 사람이 고른다 — 사유 없으면 422, LOT_SPLIT 을 실어도 422', async () => {
      const root = await rootLot('R3', 300, 200);
      await labelAt(root, DAY(-3));
      await split(100, DAY(-2), root);
      await prisma.document_issue_log.create({
        data: {
          document_type_code: 'MATERIAL_LOT_LABEL', target_type_code: 'LOT', target_id: root, lot_id: root, issue_seq: 2,
          print_outcome_code: 'FAILED', issued_at: DAY(-1.5), issued_by: ids.user, reissue_reason_code: 'LOT_SPLIT',
          print_reported_at: DAY(-1.5), print_reported_worker_id: ids.worker, print_failure_reason: '용지 걸림',
        },
      });
      expect(await rowOf(root)).toMatchObject({ rowKind: 'REMAINING_PARENT', labelIssue: { lastPrintOutcomeCode: 'FAILED' } });

      expect((await issue(root)).status).toBe(422);
      expect((await issue(root, 'LOT_SPLIT')).status).toBe(422);
    });

    it('재고가 남지 않은 원래 LOT 은 발행 대기에 두지 않는다', async () => {
      const root = await rootLot('R4', 300, 0);
      await labelAt(root, DAY(-3));
      await split(100, DAY(-2), root);
      expect(await rowOf(root)).toBeUndefined();
    });

    it('전량을 나눠 재고가 0 이고 분할 뒤 다시 찍은 적 없는 원래 LOT 은 찍음 보기에도 줄이 없다', async () => {
      const root = await rootLot('R7', 300, 0);
      await labelAt(root, DAY(-3));
      await split(100, DAY(-2), root);
      expect(await rowOf(root)).toBeUndefined();
      expect(await rowOf(root, 'PRINTED')).toBeUndefined();
    });

    it('재고가 0 이어도 분할 뒤 다시 찍은 원래 LOT 은 그 출고일의 찍음 보기에 나온다', async () => {
      const root = await rootLot('R8', 300, 0);
      await labelAt(root, DAY(-3));
      await split(100, DAY(-2), root);
      await label(root, 2, 'SUCCEEDED');
      expect(await rowOf(root, 'PRINTED')).toMatchObject({ rowKind: 'REMAINING_PARENT' });
    });

    it('라벨을 찍은 분할 LOT 이 다시 부분 출고되면 한 줄 — 남은 원래로 바뀐다', async () => {
      const root = await rootLot('R5', 300, 0);
      const first = await split(200, DAY(-3), root);
      await labelAt(first.lotId, DAY(-2));
      await balance(first.lotId, 150);
      await split(50, DAY(-1), first.lotId);

      const rows = ((await list(`plantId=${String(ids.plant)}&size=200`)).items as Row[]).filter((row) => row.lotId === Number(first.lotId));
      expect(rows).toEqual([expect.objectContaining({ rowKind: 'REMAINING_PARENT', qty: 150, parentLot: { lotId: Number(root), lotNo: expect.any(String) } })]);
    });

    it('라벨 수량은 렌디션·P-01-01 요약(labelQty)이 같다 — 부분 출고 없는 LOT 은 처음 수량 그대로', async () => {
      const root = await rootLot('R6', 300, 300);
      await labelAt(root, DAY(-3));
      const untouched = await rootLot('R7', 80, 80);
      await split(100, DAY(-2), root);
      const qty = await materialLotLabelQty(prisma, [root, untouched]);
      expect(Number(qty.get(root))).toBe(200);
      expect(Number(qty.get(untouched))).toBe(80);
      const [summary] = await loadMaterialLotSummaries(prisma, { lot_id: root });
      expect(summary).toMatchObject({ lotQty: 300, labelQty: 200 });
    });
  });

  describe('피킹 때 나눈 소포장 (사용자 결정 2026-12-21 · R4)', () => {
    const ALIAS = '레진 선반';
    let pickSeq = 0;

    interface PickRow {
      lotId: number;
      rowKind: 'SPLIT' | 'REMAINING_PARENT';
      qty: number;
      goodsIssue: { goodsIssueNo: string; lineNo: number } | null;
      pickingOrder: { pickingOrderId: number; pickingOrderNo: string; pickingLineId: number; lineNo: number } | null;
      location: { locationId: number; locationCode: string; aliasName: string | null } | null;
    }

    beforeAll(async () => {
      await prisma.location.update({ where: { location_id: ids.location }, data: { alias_name: ALIAS } });
    });

    const rows = async (query = ''): Promise<PickRow[]> => (await list(`plantId=${String(ids.plant)}&size=200${query}`)).items as PickRow[];
    const rowOf = async (lotId: bigint, query = ''): Promise<PickRow | undefined> => (await rows(query)).find((row) => row.lotId === Number(lotId));

    async function pickingLine(lotId: bigint, warehouseId: bigint = ids.warehouse): Promise<{ orderId: bigint; orderNo: string; lineId: bigint }> {
      pickSeq += 1;
      const order = await prisma.picking_order.create({
        data: {
          picking_order_no: `${PREFIX}-PK-${String(pickSeq)}`, picking_type_code: 'MATERIAL_ISSUE', source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
          source_document_id: 0, warehouse_id: warehouseId, status_code: 'IN_PROGRESS',
        },
      });
      const line = await prisma.picking_line.create({
        data: {
          picking_order_id: order.picking_order_id, line_no: 1, item_id: ids.item, lot_id: lotId, location_id: ids.location,
          planned_qty: 100, uom_id: ids.uom, status_code: 'REGISTERED',
        },
      });
      return { orderId: order.picking_order_id, orderNo: order.picking_order_no, lineId: line.picking_line_id };
    }

    /** 피킹 때 원래 LOT 에서 소포장 하나를 떼어 낸다 — 분할 LOT(원천 = 피킹 라인) · 계보 · 재고를 원래 LOT 에서 옮긴다. */
    async function pickBag(parent: bigint, pickingLineId: bigint, qty: number, at: Date): Promise<bigint> {
      splitSeq += 1;
      const lot = await prisma.lot.create({
        data: {
          lot_no: `${PREFIX}-A|${String(qty)}|260731|SUP|PB-S${String(splitSeq)}`, item_id: ids.item, lot_type_code: 'MATERIAL', plant_id: ids.plant,
          initial_qty: qty, uom_id: ids.uom, source_type_code: 'PICKING_SPLIT', source_id: pickingLineId, parent_lot_id: parent,
          status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
        },
      });
      await prisma.lot_relation.create({
        data: {
          source_lot_id: parent, target_lot_id: lot.lot_id, relation_type_code: 'SPLIT', relation_qty: qty, uom_id: ids.uom,
          source_event_type_code: 'PICKING_LINE', source_event_id: pickingLineId, allocation_method_code: 'EXACT', trace_accuracy_code: 'EXACT', occurred_at: at,
        },
      });
      await prisma.inventory_balance.updateMany({ where: { lot_id: parent }, data: { on_hand_qty: { decrement: qty } } });
      await balance(lot.lot_id, qty);
      return lot.lot_id;
    }

    /** 소포장을 그대로 출고한다(전기됨). */
    async function issueBag(bag: bigint, pickingLineId: bigint, qty: number): Promise<string> {
      splitSeq += 1;
      const issue = await prisma.goods_issue.create({
        data: {
          goods_issue_no: `${PREFIX}-GI-${String(splitSeq)}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER',
          source_document_id: 1, source_warehouse_id: ids.warehouse, issued_at: DAY(0), status_code: 'POSTED',
          destination_type_code: 'LOCATION', destination_id: ids.wipLocation,
        },
      });
      await prisma.goods_issue_line.create({
        data: {
          goods_issue_id: issue.goods_issue_id, line_no: 1, item_id: ids.item, lot_id: bag, issue_qty: qty, uom_id: ids.uom,
          source_location_id: ids.location, picking_line_id: pickingLineId,
        },
      });
      await prisma.inventory_balance.updateMany({ where: { lot_id: bag }, data: { on_hand_qty: 0 } });
      return issue.goods_issue_no;
    }

    it('피킹 때 나눈 소포장은 출고 전부터 나오고, 피킹 지시와 위치를 싣고, 출고 칸은 비어 있다', async () => {
      const root = await rootLot('PB1', 100, 100);
      const pick = await pickingLine(root);
      const bag = await pickBag(root, pick.lineId, 30, DAY(-1));

      expect(await rowOf(bag)).toMatchObject({
        rowKind: 'SPLIT', qty: 30, parentLot: { lotId: Number(root) }, goodsIssue: null, destination: null,
        pickingOrder: { pickingOrderId: Number(pick.orderId), pickingOrderNo: pick.orderNo, pickingLineId: Number(pick.lineId), lineNo: 1 },
        location: { locationId: Number(ids.location), locationCode: `${PREFIX}-M1-01`, aliasName: ALIAS },
        sourceWarehouse: { warehouseId: Number(ids.warehouse) },
      });
    });

    it('소포장을 출고하면 출고 칸이 차고 위치는 비워진다', async () => {
      const root = await rootLot('PB2', 100, 100);
      const pick = await pickingLine(root);
      const bag = await pickBag(root, pick.lineId, 30, DAY(-1));
      const issueNo = await issueBag(bag, pick.lineId, 30);

      expect(await rowOf(bag)).toMatchObject({
        goodsIssue: { goodsIssueNo: issueNo, lineNo: 1 }, location: null, pickingOrder: { pickingLineId: Number(pick.lineId) },
        destination: { locationCode: `${PREFIX}-WIP-01` },
      });
    });

    it('오래전에 나눈 소포장도 출고한 날의 찍음 보기에 나온다', async () => {
      const root = await rootLot('PBOLD', 100, 100);
      const pick = await pickingLine(root);
      const bag = await pickBag(root, pick.lineId, 30, DAY(-20));
      await prisma.lot.update({ where: { lot_id: bag }, data: { created_at: DAY(-20) } });
      await labelAt(bag, DAY(-20));
      expect(await rowOf(bag, '&labelState=PRINTED')).toBeUndefined();

      const issueNo = await issueBag(bag, pick.lineId, 30);
      expect(await rowOf(bag, '&labelState=PRINTED')).toMatchObject({ rowKind: 'SPLIT', goodsIssue: { goodsIssueNo: issueNo } });
    });

    it('되돌린(폐번) 소포장은 나오지 않고 원래 LOT 라벨 수량에서도 빼지 않는다', async () => {
      const root = await rootLot('PB3', 100, 100);
      const pick = await pickingLine(root);
      const kept = await pickBag(root, pick.lineId, 30, DAY(-1));
      const undone = await pickBag(root, pick.lineId, 30, DAY(-1));
      await prisma.lot.update({ where: { lot_id: undone }, data: { lifecycle_status_code: 'VOIDED' } });

      expect(await rowOf(undone)).toBeUndefined();
      expect(await rowOf(kept)).toBeDefined();
      expect((await materialLotLabelQty(prisma, [root])).get(root)?.toNumber()).toBe(70);
    });

    it('피킹 지시로 거른다 — 미발행 건수도 같은 조건이다', async () => {
      const mineRoot = await rootLot('PB4A', 100, 100);
      const otherRoot = await rootLot('PB4B', 100, 100);
      const mine = await pickingLine(mineRoot);
      const other = await pickingLine(otherRoot);
      const bag = await pickBag(mineRoot, mine.lineId, 30, DAY(-1));
      const otherBag = await pickBag(otherRoot, other.lineId, 30, DAY(-1));

      const body = await list(`plantId=${String(ids.plant)}&size=200&pickingOrderId=${String(mine.orderId)}`);
      const lotIds = (body.items as PickRow[]).map((row) => row.lotId);

      expect(lotIds).toEqual([Number(bag)]);
      expect(lotIds).not.toContain(Number(otherBag));
      expect(body.unprintedCount).toBe(1);
    });

    it('소포장을 나눈 원래 LOT 은 「남은 원래 LOT」 줄로 나오고, 라벨 수량은 처음 수량 − 소포장 합, 위치는 재고가 남은 자리다', async () => {
      const root = await rootLot('PB5', 100, 100);
      await labelAt(root, DAY(-3));
      const pick = await pickingLine(root);
      await pickBag(root, pick.lineId, 30, DAY(-1));
      await pickBag(root, pick.lineId, 30, DAY(-1));

      expect(await rowOf(root)).toMatchObject({
        rowKind: 'REMAINING_PARENT', qty: 40, goodsIssue: null, pickingOrder: { pickingLineId: Number(pick.lineId) },
        location: { locationId: Number(ids.location), aliasName: ALIAS },
      });
    });

    describe('대차에 실은 LOT', () => {
      const setCart = (qty: number | null) => prisma.item.update({ where: { item_id: ids.item }, data: { cart_load_qty: qty } });
      const pickedQty = (lotId: bigint, qty: number) => prisma.inventory_balance.updateMany({ where: { lot_id: lotId }, data: { picked_qty: qty } });
      beforeAll(() => setCart(18));
      afterAll(() => setCart(null));

      /** 라벨이 붙은 11개들이 박스에서 7개를 나눠 집고, 남은 4개 중 `restPicked` 개를 집은 상태. */
      async function openedBox(name: string, restPicked: number): Promise<{ box: bigint; bag: bigint }> {
        const box = await rootLot(name, 11, 11);
        await labelAt(box, DAY(-3));
        const bag = await pickBag(box, (await pickingLine(box)).lineId, 7, DAY(-1));
        await pickedQty(bag, 7);
        await pickedQty(box, restPicked);
        return { box, bag };
      }
      const kinds = async ({ box, bag }: { box: bigint; bag: bigint }) => [(await rowOf(bag))?.rowKind, (await rowOf(box))?.rowKind];

      it('나눈 7개도 박스에 남은 4개도 미발행 목록과 건수에 없다 — 대차 수량이 없는 품목이면 둘 다 나온다', async () => {
        const before = (await list(`plantId=${String(ids.plant)}`)).unprintedCount as number;
        const lots = await openedBox('CART1', 4);
        expect(await kinds(lots)).toEqual([undefined, undefined]);
        expect((await list(`plantId=${String(ids.plant)}`)).unprintedCount).toBe(before);

        await setCart(null);
        try {
          expect(await kinds(lots)).toEqual(['SPLIT', 'REMAINING_PARENT']);
        } finally {
          await setCart(18);
        }
      });

      it('선반에 남은 양이 있는 박스와 집힘이 풀린 소포장은 그대로 나온다', async () => {
        const lots = await openedBox('CART2', 3);
        expect(await kinds(lots)).toEqual([undefined, 'REMAINING_PARENT']);
        await pickedQty(lots.bag, 0);
        expect(await kinds(lots)).toEqual(['SPLIT', 'REMAINING_PARENT']);
      });

      it('이미 라벨을 찍은 소포장은 찍음 보기에 남는다', async () => {
        const { bag } = await openedBox('CART3', 4);
        await labelAt(bag, DAY(0));
        expect(await rowOf(bag, '&labelState=PRINTED')).toMatchObject({ rowKind: 'SPLIT' });
      });
    });

    it('소포장을 나눈 뒤 원래 LOT 을 다시 찍으면 「LOT 분할」 사유가 자동으로 붙는다', async () => {
      const root = await rootLot('PB6', 100, 100);
      await labelAt(root, DAY(-3));
      const pick = await pickingLine(root);
      await pickBag(root, pick.lineId, 30, DAY(-1));

      const issued = await request(app.getHttpServer())
        .post('/api/app/document-issues').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
        .send({ documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: Number(root) }] });

      expect(issued.status).toBe(201);
      const log = await prisma.document_issue_log.findFirstOrThrow({
        where: { target_id: root, document_type_code: 'MATERIAL_LOT_LABEL' }, orderBy: { issue_seq: 'desc' },
      });
      expect(log).toMatchObject({ issue_seq: 2, reissue_reason_code: 'LOT_SPLIT' });
    });

    /** 소포장 빼기(`:unpick-lots`)가 남기는 것 — 소포장 폐번(L7 이력) · 재고를 원래 LOT 으로 되돌림. */
    async function unpickBag(parent: bigint, bag: bigint, qty: number, at: Date): Promise<void> {
      await prisma.lot.update({ where: { lot_id: bag }, data: { lifecycle_status_code: 'VOIDED' } });
      await prisma.lot_lifecycle_history.create({
        data: { lot_id: bag, from_lifecycle_status_code: 'ACTIVE', to_lifecycle_status_code: 'VOIDED', transition_code: 'L7', changed_at: at },
      });
      await prisma.inventory_balance.updateMany({ where: { lot_id: bag }, data: { on_hand_qty: 0 } });
      await prisma.inventory_balance.updateMany({ where: { lot_id: parent }, data: { on_hand_qty: { increment: qty } } });
    }

    async function relabelAt(lotId: bigint, at: Date, seq: number): Promise<void> {
      await prisma.document_issue_log.create({
        data: {
          document_type_code: 'MATERIAL_LOT_LABEL', target_type_code: 'LOT', target_id: lotId, lot_id: lotId, issue_seq: seq,
          reissue_reason_code: 'LOT_SPLIT', print_outcome_code: 'SUCCEEDED', issued_at: at, issued_by: ids.user, print_reported_at: at, print_reported_worker_id: ids.worker,
        },
      });
    }

    it('라벨 전에 나눈 소포장을 라벨 뒤에 되돌리면 원래 LOT 이 다시 발행 대기다 — 수량은 되돌린 만큼 는다', async () => {
      const root = await rootLot('PB8', 100, 100);
      await labelAt(root, DAY(-5));
      const pick = await pickingLine(root);
      const [bag] = [await pickBag(root, pick.lineId, 30, DAY(-4)), await pickBag(root, pick.lineId, 30, DAY(-4))];
      await relabelAt(root, DAY(-3), 2);
      expect(await rowOf(root)).toBeUndefined();

      await unpickBag(root, bag, 30, DAY(-2));

      expect(await rowOf(root)).toMatchObject({ rowKind: 'REMAINING_PARENT', qty: 70, pickingOrder: { pickingLineId: Number(pick.lineId) } });
    });

    it('라벨 뒤에 나눈 소포장을 되돌리면 라벨 숫자가 다시 맞아 발행 대기에 두지 않는다', async () => {
      const root = await rootLot('PB9', 100, 100);
      await labelAt(root, DAY(-5));
      const pick = await pickingLine(root);
      const bag = await pickBag(root, pick.lineId, 30, DAY(-4));
      expect(await rowOf(root)).toMatchObject({ rowKind: 'REMAINING_PARENT', qty: 70 });

      await unpickBag(root, bag, 30, DAY(-3));

      expect(await rowOf(root)).toBeUndefined();
      expect(await rowOf(root, '&labelState=PRINTED')).toMatchObject({ rowKind: 'REMAINING_PARENT', qty: 100 });
    });

    it('소포장을 모두 되돌려도 원래 LOT 줄이 남아 처음 수량으로 다시 찍게 한다', async () => {
      const root = await rootLot('PB10', 100, 100);
      await labelAt(root, DAY(-5));
      const pick = await pickingLine(root);
      const bags = [await pickBag(root, pick.lineId, 30, DAY(-4)), await pickBag(root, pick.lineId, 30, DAY(-4))];
      await relabelAt(root, DAY(-3), 2);

      for (const bag of bags) await unpickBag(root, bag, 30, DAY(-2));

      expect(await rowOf(root)).toMatchObject({ rowKind: 'REMAINING_PARENT', qty: 100 });
      for (const bag of bags) expect(await rowOf(bag)).toBeUndefined();
    });

    it('되돌린 뒤 원래 LOT 을 다시 찍으면 「LOT 분할」 사유가 자동으로 붙고, 찍으면 발행 대기에서 빠진다', async () => {
      const root = await rootLot('PB11', 100, 100);
      await labelAt(root, DAY(-5));
      const pick = await pickingLine(root);
      const bag = await pickBag(root, pick.lineId, 30, DAY(-4));
      await relabelAt(root, DAY(-3), 2);
      await unpickBag(root, bag, 30, DAY(-2));

      const issued = await request(app.getHttpServer())
        .post('/api/app/document-issues').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
        .send({ documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: Number(root) }] });

      expect(issued.status).toBe(201);
      const log = await prisma.document_issue_log.findFirstOrThrow({
        where: { target_id: root, document_type_code: 'MATERIAL_LOT_LABEL' }, orderBy: { issue_seq: 'desc' },
      });
      expect(log).toMatchObject({ issue_seq: 3, reissue_reason_code: 'LOT_SPLIT' });
      expect(await rowOf(root)).toBeUndefined();
    });

    it('창고로 거를 때, 출고 전 소포장은 피킹 지시의 창고로 본다', async () => {
      const root = await rootLot('PB7', 100, 100);
      const pick = await pickingLine(root, ids.warehouse2);
      const bag = await pickBag(root, pick.lineId, 30, DAY(-1));

      expect(await rowOf(bag, `&warehouseId=${String(ids.warehouse2)}`)).toMatchObject({ sourceWarehouse: { warehouseId: Number(ids.warehouse2) } });
      expect(await rowOf(bag, `&warehouseId=${String(ids.warehouse)}`)).toBeUndefined();
    });
  });

  async function labelAt(lotId: bigint, at: Date): Promise<void> {
    await prisma.document_issue_log.create({
      data: {
        document_type_code: 'MATERIAL_LOT_LABEL', target_type_code: 'LOT', target_id: lotId, lot_id: lotId, issue_seq: 1,
        print_outcome_code: 'SUCCEEDED', issued_at: at, issued_by: ids.user, print_reported_at: at, print_reported_worker_id: ids.worker,
      },
    });
  }

  /** 입하 줄 없이 원조 LOT 하나 — `onHand` 가 0 보다 크면 재고 잔액 한 줄을 둔다. */
  async function rootLot(tag: string, qty: number, onHand: number): Promise<bigint> {
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-A|${String(qty)}|260731|SUP|${tag}`, item_id: ids.item, lot_type_code: 'MATERIAL', plant_id: ids.plant,
        initial_qty: qty, uom_id: ids.uom, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 0, status_code: 'NORMAL',
      },
    });
    if (onHand > 0) await balance(lot.lot_id, onHand);
    return lot.lot_id;
  }

  async function balance(lotId: bigint, onHand: number): Promise<void> {
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: ids.entity, business_unit_id: ids.unit, plant_id: ids.plant, warehouse_id: ids.warehouse,
        location_id: ids.location, item_id: ids.item, lot_id: lotId, quality_status_code: 'NORMAL',
        inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWN', on_hand_qty: onHand, uom_id: ids.uom,
      },
    });
  }

  /** 전기된 재고 조정 한 줄 — 조정 줄이 원장 줄을 가리킨다(「수량 변경」 판정이 원장 줄 시각을 본다). */
  async function adjust(lotId: bigint, qty: number): Promise<void> {
    splitSeq += 1;
    const no = `${PREFIX}-ADJ-${String(splitSeq)}`;
    const ledger = await prisma.inventory_transaction.create({
      data: {
        business_date: new Date('2026-05-04'), transaction_no: no, transaction_type_code: 'INVENTORY_ADJUSTMENT', plant_id: ids.plant,
        occurred_at: new Date(), source_document_type_code: 'INVENTORY_ADJUSTMENT', source_document_id: 0, status_code: 'POSTED', idempotency_key: no,
      },
    });
    const line = await prisma.inventory_transaction_line.create({
      data: {
        inventory_transaction_id: ledger.inventory_transaction_id, business_date: ledger.business_date, line_no: 1, item_id: ids.item, lot_id: lotId,
        qty: Math.abs(qty), uom_id: ids.uom, from_warehouse_id: ids.warehouse, from_location_id: ids.location,
        from_quality_status_code: 'NORMAL', from_inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWN',
      },
    });
    const adjustment = await prisma.inventory_adjustment.create({ data: { inventory_adjustment_no: no, reason_code: 'TRANSPORT_DAMAGE', status_code: 'POSTED' } });
    await prisma.inventory_adjustment_line.create({
      data: {
        inventory_adjustment_id: adjustment.inventory_adjustment_id, line_no: 1, location_id: ids.location, item_id: ids.item, lot_id: lotId,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', adjustment_qty: qty, uom_id: ids.uom, reason_code: 'TRANSPORT_DAMAGE',
        inventory_transaction_line_id: line.inventory_transaction_line_id,
      },
    });
  }

  async function list(query: string) {
    const response = await request(app.getHttpServer()).get(`${LIST}?${query}`).set('Cookie', cookie).expect(200);
    return response.body;
  }

  /** 원조 LOT 에서 `qty` 를 부분 출고한 분할 LOT — 출고 라인 → 분할 LOT(원천) → 라인 LOT 교체 순서로 넣는다. */
  async function split(qty: number, at: Date, parent: bigint = ids.root, sourceWarehouse: bigint = ids.warehouse): Promise<{ lotId: bigint }> {
    splitSeq += 1;
    const seq = splitSeq;
    const issue = await prisma.goods_issue.create({
      data: {
        goods_issue_no: `${PREFIX}-GI-${String(seq)}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER',
        source_document_id: 1, source_warehouse_id: sourceWarehouse, issued_at: at, status_code: 'POSTED',
        destination_type_code: 'LOCATION', destination_id: ids.wipLocation,
      },
    });
    const line = await prisma.goods_issue_line.create({
      data: {
        goods_issue_id: issue.goods_issue_id, line_no: 1, item_id: ids.item, lot_id: parent, issue_qty: qty,
        uom_id: ids.uom, source_location_id: ids.location,
      },
    });
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-A|${String(qty)}|260731|SUP|0001-S${String(seq)}`, item_id: ids.item, lot_type_code: 'MATERIAL',
        plant_id: ids.plant, initial_qty: qty, uom_id: ids.uom, source_type_code: 'GOODS_ISSUE_SPLIT',
        source_id: line.goods_issue_line_id, parent_lot_id: parent, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
      },
    });
    await prisma.lot_relation.create({
      data: {
        source_lot_id: parent, target_lot_id: lot.lot_id, relation_type_code: 'SPLIT', relation_qty: qty, uom_id: ids.uom,
        source_event_type_code: 'GOODS_ISSUE_LINE', source_event_id: line.goods_issue_line_id,
        allocation_method_code: 'EXACT', trace_accuracy_code: 'EXACT', occurred_at: at,
      },
    });
    await prisma.goods_issue_line.update({ where: { goods_issue_line_id: line.goods_issue_line_id }, data: { lot_id: lot.lot_id } });
    return { lotId: lot.lot_id };
  }

  async function label(lotId: bigint, issueSeq: number, outcome: string): Promise<void> {
    await prisma.document_issue_log.create({
      data: {
        document_type_code: 'MATERIAL_LOT_LABEL', target_type_code: 'LOT', target_id: lotId, lot_id: lotId, issue_seq: issueSeq,
        print_outcome_code: outcome, issued_at: new Date(Date.now() + issueSeq * 1000), issued_by: ids.user,
        ...(outcome === 'PENDING' ? {} : { print_reported_at: new Date(), print_reported_worker_id: ids.worker }),
        ...(outcome === 'FAILED' ? { print_failure_reason: '용지 걸림' } : {}),
        ...(issueSeq > 1 ? { reissue_reason_code: 'DAMAGED' } : {}),
      },
    });
  }

  async function terminalToken(plant: bigint, type: 'POP' | 'MOBILE', warehouse: bigint | null = null): Promise<string> {
    seq += 1;
    const terminal = await prisma.terminal.create({
      data: {
        terminal_code: `${PREFIX}-T${String(seq)}`, plant_id: plant, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouse,
      },
    });
    return jwt.sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version,
      terminalCode: terminal.terminal_code, plantId: Number(plant),
    });
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '분할라벨법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '분할라벨사업부' },
    });
    ids.entity = entity.legal_entity_id;
    ids.unit = unit.business_unit_id;
    for (const [name, code] of [['plant', 'P'], ['foreignPlant', 'PF']] as const) {
      ids[name] = (await prisma.plant.create({
        data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-${code}`, plant_name: `분할라벨공장 ${code}`, timezone_code: 'Asia/Ho_Chi_Minh' },
      })).plant_id;
    }
    ids.uom = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    ids.item = (await prisma.item.create({
      data: { item_code: `${PREFIX}-A`, item_name: '분할라벨자재', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.uom, lot_controlled: true },
    })).item_id;
    ids.worker = (await prisma.worker.create({
      data: { worker_no: `${PREFIX}-W1`, worker_name: '분할라벨작업자', business_unit_id: unit.business_unit_id, plant_id: ids.plant, status_code: 'EMPLOYED' },
    })).worker_id;
    const supplier = await prisma.partner.create({ data: { partner_code: `${PREFIX}-S`, partner_name: `${PREFIX} 공급사` } });
    const warehouse = async (code: string) => {
      const wh = await prisma.warehouse.create({
        data: {
          plant_id: ids.plant, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-${code}`, warehouse_name: code,
          warehouse_type_code: 'MATERIAL', management_level_code: 'WAREHOUSE',
        },
      });
      const location = await prisma.location.create({
        data: { warehouse_id: wh.warehouse_id, location_code: `${PREFIX}-${code}-01`, location_name: code, location_type_code: 'DEFAULT' },
      });
      return { warehouseId: wh.warehouse_id, locationId: location.location_id };
    };
    const material = await warehouse('M1');
    ids.warehouse = material.warehouseId;
    ids.location = material.locationId;
    ids.wipLocation = (await warehouse('WIP')).locationId;
    ids.warehouse2 = (await warehouse('M2')).warehouseId;
    ids.root = (await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-A|1000|260731|SUP|0001`, item_id: ids.item, lot_type_code: 'MATERIAL', plant_id: ids.plant,
        initial_qty: 1000, uom_id: ids.uom, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 0, status_code: 'NORMAL',
      },
    })).lot_id;
    // 원조 LOT 의 입하 — 옛 줄 모양(줄 lot_id = 원조)이라 공급사를 줄에서 푼다.
    const receipt = await prisma.inbound_receipt.create({
      data: { inbound_receipt_no: `${PREFIX}-IR`, supplier_id: supplier.partner_id, plant_id: ids.plant, receipt_datetime: DAY(-40), status_code: 'REGISTERED' },
    });
    await prisma.inbound_receipt_line.create({
      data: {
        inbound_receipt_id: receipt.inbound_receipt_id, line_no: 1, item_id: ids.item, received_qty: 1000, uom_id: ids.uom,
        supplier_lot_label_attached: false, inspection_required: false, status_code: 'REGISTERED', lot_id: ids.root,
      },
    });
  }

  async function makeUser(suffix: string, permissions: string[]): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${suffix}`, user_name: `분할라벨 ${suffix}`, status_code: 'EMPLOYED' } });
    ids.user ??= user.app_user_id;
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_${suffix}`, role_name: `분할라벨 ${suffix}` } });
    await prisma.role_permission.createMany({ data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    const users = `SELECT app_user_id FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`;
    const roles = `SELECT role_id FROM app.role WHERE role_code LIKE '${PREFIX}%'`;
    const issues = `SELECT goods_issue_id FROM logistics.goods_issue WHERE goods_issue_no LIKE '${PREFIX}%'`;
    // 재고원장은 트리거가 삭제를 막는다 — 이 시험이 심은 조정 원장만 트리거를 끄고 지운다.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`DELETE FROM inventory.inventory_transaction_line WHERE lot_id IN (${lots})`);
      await tx.$executeRawUnsafe(`DELETE FROM inventory.inventory_transaction WHERE transaction_no LIKE '${PREFIX}%'`);
    });
    for (const sql of [
      `DELETE FROM app.document_issue_log WHERE lot_id IN (${lots}) OR (target_type_code = 'LOT' AND target_id IN (${lots}))`,
      `DELETE FROM inventory.inventory_adjustment_line WHERE lot_id IN (${lots})`,
      `DELETE FROM inventory.inventory_adjustment WHERE inventory_adjustment_no LIKE '${PREFIX}%'`,
      `DELETE FROM trace.lot_relation WHERE target_lot_id IN (${lots})`,
      `DELETE FROM inventory.inventory_balance WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_issue_line WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM logistics.goods_issue WHERE goods_issue_id IN (${issues})`,
      `DELETE FROM logistics.picking_line WHERE picking_order_id IN (SELECT picking_order_id FROM logistics.picking_order WHERE picking_order_no LIKE '${PREFIX}%')`,
      `DELETE FROM logistics.picking_order WHERE picking_order_no LIKE '${PREFIX}%'`,
      `DELETE FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (SELECT inbound_receipt_id FROM logistics.inbound_receipt WHERE inbound_receipt_no LIKE '${PREFIX}%')`,
      `DELETE FROM logistics.inbound_receipt WHERE inbound_receipt_no LIKE '${PREFIX}%'`,
      `DELETE FROM trace.lot_lifecycle_history WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`,
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%')`,
      `DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`,
      `DELETE FROM app.idempotency_record WHERE app_user_id IN (${users})`,
      `DELETE FROM app.user_role WHERE app_user_id IN (${users})`,
      `DELETE FROM app.role_permission WHERE role_id IN (${roles})`,
      `DELETE FROM app.role WHERE role_code LIKE '${PREFIX}%'`,
      `DELETE FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
  }
});
