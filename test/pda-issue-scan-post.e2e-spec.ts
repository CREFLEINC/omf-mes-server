/**
 * 반품 · 폐기 출고의 PDA 반출 확정(사용자 결정 2026-12-25) — 관리웹이 등록만 해 둔 출고를 창고 PDA 가 LOT 을 모두 스캔해 확정하고,
 * 그때 재고가 빠진다. 확정 뒤 처리(재고 차감 · 반품 처분의 후속 수량 · 최종 마감 풀림)가 관리웹 전기와 같은지도 여기서 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { IqcFailFixture, RejectedInbound } from './support/iqc-fail-fixture';
import { IssuedMaterialLot } from './support/inbound-lot-fixture';

const PREFIX = 'PISP';
const WORKER_NO = `${PREFIX}-WK9`;
const WORKER_NAME = '불량창고 작업자';
const SCAN_POST = '/logistics/goods-issues/{goodsIssueId}:scan-post';

type Issue = { goodsIssueId: number; versionNo: number };

describe('반품 · 폐기 출고의 PDA 반출 확정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;
  let workerId: bigint;
  let routeId: bigint | null = null;
  const pda: Record<string, { token: string; terminalId: bigint }> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, PREFIX);
    await detachTerminals();
    await fx.setup();
    workerId = (await prisma.worker.create({
      data: { worker_no: WORKER_NO, worker_name: WORKER_NAME, business_unit_id: fx.ids.unit, plant_id: fx.ids.plant, status_code: 'EMPLOYED' },
    })).worker_id;
    pda.DEFECT = await terminal('T1', fx.ids.defect);
    pda.NORMAL = await terminal('T2', fx.ids.normal);
    pda.NONE = await terminal('T3', null);
    routeId = await seedRouteIfAbsent(prisma, 'GOODS_ISSUE_DISPOSAL', [fx.ids.user]);
  }, 120_000);

  afterAll(async () => {
    await detachTerminals();
    await removeRoute(prisma, routeId);
    await fx.cleanup();
    await app.close();
  });

  it('⭐ 등록만 한 반품은 재고가 그대로이고, 그 창고 PDA 가 LOT 을 모두 스캔하면 재고가 빠지며 확정한 작업자와 단말이 남는다', async () => {
    const rejected = await inDefectWarehouse(2);
    const [first, second] = rejected.lots;
    const decisionId = await returnDecision(rejected);
    const issue = await registeredReturn(rejected, [[first, 10], [second, 10]], decisionId);

    expect([await fx.stockOf(first.lotId), await fx.stockOf(second.lotId)]).toEqual([[['defect', 'DEFECTIVE', 10]], [['defect', 'DEFECTIVE', 10]]]);
    expect(await followUpQty(decisionId)).toBe(0);
    expect((await fx.inboundLotDetail(rejected.inboundLotId)).finalizable).toBe(false);

    const key = randomUUID();
    const posted = await expectOnceAfterFailure(prisma, () => scanPost('DEFECT', issue, [second, first]).set('Idempotency-Key', key), 200);

    expect(contractOf(SCAN_POST)(posted.body)).toBe(true);
    expect(posted.body).toMatchObject({ statusCode: 'POSTED', postedByName: WORKER_NAME, issuedByName: WORKER_NAME, pickingCart: null });
    expect(Date.parse(posted.body.postedAt as string)).not.toBeNaN();
    expect([await fx.stockOf(first.lotId), await fx.stockOf(second.lotId)]).toEqual([[], []]);
    expect(await followUpQty(decisionId)).toBe(20);
    // 반품이 실제로 나간 뒤에야 입하 LOT 최종 마감이 풀린다 — 등록만 한 양이 ERP 구매입고로 올라가지 않는다.
    expect((await fx.inboundLotDetail(rejected.inboundLotId)).finalizable).toBe(true);
    const row = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(issue.goodsIssueId) } });
    expect(row).toMatchObject({ posted_worker_id: workerId, posted_by: null });
    await prisma.audit_event.findFirstOrThrow({
      where: { target_type_code: 'GOODS_ISSUE', target_id: BigInt(issue.goodsIssueId), event_type_code: 'POST', terminal_id: pda.DEFECT.terminalId },
    });

    // 한 번 내보낸 출고는 다시 못 내보낸다.
    const again = await scanPost('DEFECT', { ...issue, versionNo: row.version_no }, [first, second]).expect(400);
    expect(codes(again)).toEqual(['STATE_LOCKED']);
  });

  it('LOT 하나를 빠뜨리거나 이 출고에 없는 LOT 을 스캔하면 400 에 그 LOT 번호가 실리고 재고는 그대로다', async () => {
    const rejected = await inDefectWarehouse(3);
    const [first, second, outsider] = rejected.lots;
    const issue = await registeredReturn(rejected, [[first, 10], [second, 10]], await returnDecision(rejected));

    const missing = await scanPost('DEFECT', issue, [first]).expect(400);
    expect(messages(missing)).toEqual([`스캔하지 않은 LOT 이 있습니다. LOT: ${second.lotNo}`]);
    const mixed = await scanPost('DEFECT', issue, [first, outsider]).expect(400);
    expect(messages(mixed)).toEqual([`스캔하지 않은 LOT 이 있습니다. LOT: ${second.lotNo}`, `이 출고에 없는 LOT 을 스캔했습니다. LOT: ${outsider.lotNo}`]);

    expect(await statusOf(issue)).toBe('REGISTERED');
    expect(await fx.stockOf(first.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
    // 그사이 관리웹이 전표를 고쳤으면(버전이 올랐으면) 다시 읽어야 한다.
    await scanPost('DEFECT', { ...issue, versionNo: issue.versionNo + 1 }, [first, second]).expect(409);
    await scanPost('DEFECT', issue, [first, second]).expect(200);
  });

  it('다른 창고 PDA · 창고 없는 PDA 는 401, 계정은 403 이고 반품 · 기타출고가 아닌 출고는 400 이다', async () => {
    const rejected = await inDefectWarehouse(1);
    const [lot] = rejected.lots;
    const issue = await registeredReturn(rejected, [[lot, 10]], await returnDecision(rejected));

    for (const who of ['NORMAL', 'NONE']) {
      const denied = await scanPost(who, issue, [lot]).expect(401);
      expect(messages(denied)).toEqual(['지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.']);
    }
    const byAccount = await fx.session(fx.http.post(`/api/logistics/goods-issues/${String(issue.goodsIssueId)}:scan-post`))
      .send(scanBody(issue, [lot])).expect(403);
    expect(messages(byAccount)).toEqual(['PDA 에서만 스캔해 내보낼 수 있습니다. 관리웹에서는 확정을 누르세요.']);

    await prisma.goods_issue.update({ where: { goods_issue_id: BigInt(issue.goodsIssueId) }, data: { issue_type_code: 'SHIPMENT' } });
    const wrongType = await scanPost('DEFECT', issue, [lot]).expect(400);
    expect(messages(wrongType)).toEqual(['공급사 반품과 기타출고만 PDA 에서 내보낼 수 있습니다.']);
    expect(await fx.stockOf(lot.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
  });

  it('폐기 출고는 승인을 올리지 않았거나 승인을 기다리는 동안 400 이고, 승인이 끝나면 내보낸다', async () => {
    const rejected = await inDefectWarehouse(1);
    const [lot] = rejected.lots;
    const scrap = (await fx.decide(rejected.nonconformanceId, 'SCRAP', 10)).body.dispositionDecisionId as number;
    const created = await fx.issue(
      { issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL', postImmediately: false }, [[lot, 10]],
    );
    const issue = { goodsIssueId: created.body.goodsIssue.goodsIssueId as number, versionNo: 1 };

    const unrequested = await scanPost('DEFECT', issue, [lot]).expect(400);
    expect([codes(unrequested), messages(unrequested)]).toEqual([['APPROVAL_REQUIRED'], ['승인받지 않은 출고입니다. 관리웹에서 승인을 받은 뒤 내보내세요.']]);

    const approvalRequestId = await requestApproval(issue.goodsIssueId);
    expect(codes(await scanPost('DEFECT', issue, [lot]).expect(400))).toEqual(['APPROVAL_IN_PROGRESS']);

    await approve(issue.goodsIssueId, approvalRequestId);

    await scanPost('DEFECT', await listedIssue('DEFECT', issue.goodsIssueId), [lot]).expect(200);
    expect(await fx.stockOf(lot.lotId)).toEqual([]);
  });

  it('내보낼 출고 목록은 그 단말 창고에서 나갈 확정 전 반품과 승인이 끝난 폐기만 준다 — 내보내면 빠지고, 창고 없는 PDA 는 401 이다', async () => {
    const rejected = await inDefectWarehouse(1);
    const toReturn = await registeredReturn(rejected, [[rejected.lots[0], 10]], await returnDecision(rejected));
    const scrapped = await inDefectWarehouse(1);
    const scrap = (await fx.decide(scrapped.nonconformanceId, 'SCRAP', 10)).body.dispositionDecisionId as number;
    const toScrap = (await fx.issue(
      { issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL', postImmediately: false }, [[scrapped.lots[0], 10]],
    )).body.goodsIssue.goodsIssueId as number;
    const accepted = await fx.closedInbound(1);
    await fx.judge(accepted, 'ACCEPTED');
    await fx.putaway(accepted.lots[0].lotId, fx.ids.normalLocation);
    const fromNormal = (await fx.issue({
      issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(accepted.lots[0].lotId),
      destinationTypeCode: 'PARTNER', destinationId: Number(accepted.supplierId), reasonCode: 'DEFECT_AFTER_RECEIPT', postImmediately: false,
    }, [[accepted.lots[0], 4]], 201, { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation })).body.goodsIssue.goodsIssueId as number;
    const mine = [toReturn.goodsIssueId, toScrap, fromNormal];
    const listed = async (who: string | null): Promise<number[]> => (await waiting(who).expect(200)).body.items
      .map((item: { goodsIssueId: number }) => item.goodsIssueId).filter((id: number) => mine.includes(id));

    const first = await waiting('DEFECT').expect(200);
    expect(contractOf('/logistics/goods-issues', 'get')(first.body)).toBe(true);
    const supplier = await prisma.partner.findUniqueOrThrow({ where: { partner_id: rejected.supplierId } });
    expect(first.body.items.find((item: { goodsIssueId: number }) => item.goodsIssueId === toReturn.goodsIssueId)).toMatchObject({
      statusCode: 'REGISTERED', destinationPartnerName: supplier.partner_name, postedAt: null, postedByName: null, issuedByName: null,
    });
    // 승인을 올리지 않은 폐기와 다른 창고의 반품은 이 단말에 안 나온다. 관리웹은 창고를 가리지 않는다.
    expect([await listed('DEFECT'), await listed('NORMAL'), (await listed(null)).sort()]).toEqual([[toReturn.goodsIssueId], [fromNormal], [toReturn.goodsIssueId, fromNormal].sort()]);
    expect(messages(await waiting('NONE').expect(401))).toEqual(['창고가 지정된 기기에서만 내보낼 출고를 볼 수 있습니다.']);

    await approve(toScrap);
    expect((await listed('DEFECT')).sort()).toEqual([toReturn.goodsIssueId, toScrap].sort());
    // 관리웹이 줄을 고치면 버전이 오른다 — PDA 는 상세(ETag)를 못 불러 목록이 준 버전으로 확정한다.
    await fx.session(fx.http.put(`/api/logistics/goods-issues/${String(toReturn.goodsIssueId)}/lines`)).set('If-Match', String(toReturn.versionNo))
      .send({ items: [{ itemId: Number(fx.ids.item), lotId: rejected.lots[0].lotId, issueQty: 10, uomId: Number(fx.ids.ea), sourceLocationId: Number(fx.ids.defectLocation) }] })
      .expect(200);
    const edited = await listedIssue('DEFECT', toReturn.goodsIssueId);
    expect(edited.versionNo).toBe(toReturn.versionNo + 1);
    await scanPost('DEFECT', toReturn, [rejected.lots[0]]).expect(409);
    await scanPost('DEFECT', edited, [rejected.lots[0]]).expect(200);
    expect(await listed('DEFECT')).toEqual([toScrap]);
  });

  it('등록은 재고를 묶어 두지 않는다 — 등록한 LOT 이 먼저 나가 버렸으면 스캔 확정이 400 NEGATIVE_BALANCE 다', async () => {
    const inbound = await fx.closedInbound(1);
    await fx.judge(inbound, 'ACCEPTED');
    const [lot] = inbound.lots;
    await fx.putaway(lot.lotId, fx.ids.normalLocation);
    const afterReceipt = {
      issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(lot.lotId),
      destinationTypeCode: 'PARTNER', destinationId: Number(inbound.supplierId), reasonCode: 'DEFECT_AFTER_RECEIPT',
    };
    const from = { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation };
    const created = await fx.issue({ ...afterReceipt, postImmediately: false }, [[lot, 4]], 201, from);
    await fx.issue(afterReceipt, [[lot, 10]], 201, from);

    const gone = await scanPost('NORMAL', { goodsIssueId: created.body.goodsIssue.goodsIssueId as number, versionNo: 1 }, [lot]).expect(400);
    expect(codes(gone)).toEqual(['NEGATIVE_BALANCE']);
  });

  describe('확정 전 공급사 반품 취소', () => {
    const CANCEL = '/logistics/goods-issues/{goodsIssueId}:cancel-registered';
    const cancel = (issue: Issue, as: 'account' | 'pda' = 'account'): request.Test => {
      const call = fx.http.post(`/api/logistics/goods-issues/${String(issue.goodsIssueId)}:cancel-registered`);
      return (as === 'account' ? fx.session(call) : call.set('Authorization', `Bearer ${pda.DEFECT.token}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID()))
        .send({ versionNo: issue.versionNo, cancelReason: '다른 LOT 을 등록했다' });
    };

    it('⭐ 관리웹이 결재 없이 취소하면 재고는 그대로이고 PDA 목록에서 빠지며, 취소한 양만큼 다시 등록할 수 있다', async () => {
      const rejected = await inDefectWarehouse(1);
      const [lot] = rejected.lots;
      const decisionId = await returnDecision(rejected);
      const issue = await registeredReturn(rejected, [[lot, 10]], decisionId);
      // 등록만 해도 처분 수량을 차지한다 — 취소 전에는 같은 LOT 을 다시 등록하지 못한다.
      await fx.supplierReturn(rejected, [[lot, 10]], { decisionId }, 400, { postImmediately: false });

      await cancel({ ...issue, versionNo: issue.versionNo + 1 }).expect(409);
      await cancel(issue, 'pda').expect(401);
      const cancelled = await cancel(issue).expect(200);

      expect(contractOf(CANCEL)(cancelled.body)).toBe(true);
      expect(cancelled.body).toMatchObject({ statusCode: 'CANCELLED', issuedByName: null, cancelledByName: `${PREFIX} ALL`, cancelReason: '다른 LOT 을 등록했다' });
      expect(await fx.stockOf(lot.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
      expect(await prisma.document_cancellation.findFirstOrThrow({ where: { document_type_code: 'GOODS_ISSUE', document_id: BigInt(issue.goodsIssueId) } }))
        .toMatchObject({ previous_status_code: 'REGISTERED', reason_detail: '다른 LOT 을 등록했다', cancelled_by: fx.ids.user });
      const listed = (await waiting('DEFECT').expect(200)).body.items.map((item: { goodsIssueId: number }) => item.goodsIssueId);
      expect(listed).not.toContain(issue.goodsIssueId);
      expect(codes(await scanPost('DEFECT', { ...issue, versionNo: issue.versionNo + 1 }, [lot]).expect(400))).toEqual(['STATE_LOCKED']);
      expect(codes(await cancel({ ...issue, versionNo: issue.versionNo + 1 }).expect(409))).toEqual(['ALREADY_CANCELLED']);

      await registeredReturn(rejected, [[lot, 10]], decisionId);
    });

    it('확정한 반품은 409 로 취소 결재를 안내하고, 기타출고는 400 이다', async () => {
      const rejected = await inDefectWarehouse(1);
      const [lot] = rejected.lots;
      const issue = await registeredReturn(rejected, [[lot, 10]], await returnDecision(rejected));
      await scanPost('DEFECT', issue, [lot]).expect(200);
      const posted = await cancel({ ...issue, versionNo: issue.versionNo + 1 }).expect(409);
      expect([codes(posted), messages(posted)]).toEqual([['STATE_LOCKED'], ['이미 확정한 반품입니다. 취소 결재를 요청하세요.']]);
      expect(await statusOf(issue)).toBe('POSTED');

      const scrapped = await inDefectWarehouse(1);
      const scrap = (await fx.decide(scrapped.nonconformanceId, 'SCRAP', 10)).body.dispositionDecisionId as number;
      const disposal = (await fx.issue(
        { issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL', postImmediately: false }, [[scrapped.lots[0], 10]],
      )).body.goodsIssue.goodsIssueId as number;
      const refused = await cancel({ goodsIssueId: disposal, versionNo: 1 }).expect(400);
      expect(codes(refused)).toEqual(['TYPE_NOT_CANCELABLE']);
      expect(await statusOf({ goodsIssueId: disposal, versionNo: 1 })).toBe('REGISTERED');
    });
  });

  describe('관리웹 반품 화면(W-01-05)의 출고 확정', () => {
    const post = (cookie: string, issue: Issue): request.Test =>
      fx.http.post(`/api/logistics/goods-issues/${String(issue.goodsIssueId)}:post`)
        .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(issue.versionNo))
        .send({ businessDate: fx.day, occurredAt: fx.at });

    it('⭐ 반품 화면 권한만 있는 계정이 공급사 반품을 확정한다', async () => {
      const rejected = await inDefectWarehouse(1);
      const [lot] = rejected.lots;
      const issue = await registeredReturn(rejected, [[lot, 10]], await returnDecision(rejected));
      const clerk = await account('RET', ['W-01-05']);

      const posted = await post(clerk.cookie, issue).expect(200);

      expect(posted.body.statusCode).toBe('POSTED');
      expect(await fx.stockOf(lot.lotId)).toEqual([]);
      expect((await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(issue.goodsIssueId) } })).posted_by).toBe(clerk.userId);
    });

    it('반품 화면 권한만 있는 계정은 기타 출고를 확정하지 못한다 — 기타 출고 화면 권한도 있으면 확정한다', async () => {
      const scrapped = await inDefectWarehouse(1);
      const [lot] = scrapped.lots;
      const scrap = (await fx.decide(scrapped.nonconformanceId, 'SCRAP', 10)).body.dispositionDecisionId as number;
      const goodsIssueId = (await fx.issue(
        { issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL', postImmediately: false }, [[lot, 10]],
      )).body.goodsIssue.goodsIssueId as number;
      await approve(goodsIssueId);
      const issue = { goodsIssueId, versionNo: (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(goodsIssueId) } })).version_no };

      const refused = await post((await account('RET2', ['W-01-05'])).cookie, issue).expect(403);

      expect([codes(refused), messages(refused)]).toEqual([['PERMISSION_DENIED'], ['공급사 반품 화면 권한으로는 공급사 반품만 확정할 수 있습니다.']]);
      expect(await fx.stockOf(lot.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
      await post((await account('BOTH', ['W-01-05', 'W-01-06'])).cookie, issue).expect(200);
      expect(await fx.stockOf(lot.lotId)).toEqual([]);
    });
  });

  /** 화면 권한 몇 개만 가진 관리웹 계정 — 준비물 정리가 접두어로 함께 지운다. */
  async function account(code: string, permissions: string[]): Promise<{ cookie: string; userId: bigint }> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${code}`, user_name: `${PREFIX} ${code}`, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_${code}`, role_name: `${PREFIX} ${code}` } });
    await prisma.role_permission.createMany({ data: permissions.map((permission) => ({ role_id: role.role_id, permission_code: permission })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const token = app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION });
    return { cookie: `${SESSION_COOKIE}=${token}`, userId: user.app_user_id };
  }

  /** 준비물 정리는 창고를 단말보다 먼저 지운다 — 창고에 묶은 단말을 먼저 풀어 둔다. */
  async function detachTerminals(): Promise<void> {
    await prisma.terminal.updateMany({ where: { terminal_code: { startsWith: `${PREFIX}-T` } }, data: { warehouse_id: null } });
  }

  /** 불합격 LOT 을 모두 불량창고에 넣는다. */
  async function inDefectWarehouse(lotCount: number): Promise<RejectedInbound> {
    const rejected = await fx.rejected(lotCount);
    for (const lot of rejected.lots) await fx.putaway(lot.lotId, fx.ids.defectLocation);
    return rejected;
  }

  async function returnDecision(rejected: RejectedInbound): Promise<number> {
    return (await fx.decide(rejected.nonconformanceId, 'RETURN', rejected.lots.length * 10)).body.dispositionDecisionId as number;
  }

  /** 관리웹이 등록만 해 둔 공급사 반품. */
  async function registeredReturn(rejected: RejectedInbound, lines: readonly (readonly [IssuedMaterialLot, number])[], decisionId: number): Promise<Issue> {
    const created = await fx.supplierReturn(rejected, lines, { decisionId }, 201, { postImmediately: false });
    expect(created.body.goodsIssue.statusCode).toBe('REGISTERED');
    return { goodsIssueId: created.body.goodsIssue.goodsIssueId as number, versionNo: 1 };
  }

  async function requestApproval(goodsIssueId: number): Promise<number> {
    const { version_no: version } = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(goodsIssueId) } });
    const requested = await fx.session(fx.http.post(`/api/logistics/goods-issues/${String(goodsIssueId)}:request-approval`))
      .set('If-Match', `W/"${String(version)}"`).send({ reason: '폐기 승인 요청' }).expect(202);
    return requested.body.approvalRequestId as number;
  }

  /** 결재함 API 로 승인한다 — 요청 번호를 안 주면 상신부터 한다. */
  async function approve(goodsIssueId: number, approvalRequestId?: number): Promise<void> {
    const approval = `/api/app/approval-requests/${String(approvalRequestId ?? await requestApproval(goodsIssueId))}`;
    const detail = await fx.http.get(approval).set('Cookie', fx.cookie).expect(200);
    await fx.session(fx.http.post(`${approval}:approve`)).set('If-Match', detail.headers.etag as string).send({}).expect(200);
  }

  /** 내보낼 출고 목록 — `who` 가 null 이면 관리웹 계정으로 묻는다. */
  function waiting(who: string | null): request.Test {
    const list = fx.http.get('/api/logistics/goods-issues').query({ awaitingScanPostOnly: true, size: 100 });
    return who === null ? list.set('Cookie', fx.cookie) : list.set('Authorization', `Bearer ${pda[who].token}`);
  }

  /** PDA 가 목록에서 받는 그대로 — 확정에 보낼 id 와 버전. */
  async function listedIssue(who: string, goodsIssueId: number): Promise<Issue> {
    const items = (await waiting(who).expect(200)).body.items as Issue[];
    const found = items.find((item) => item.goodsIssueId === goodsIssueId);
    if (found === undefined) throw new Error(`목록에 없는 출고: ${String(goodsIssueId)}`);
    return { goodsIssueId, versionNo: found.versionNo };
  }

  function scanBody(issue: Issue, lots: readonly IssuedMaterialLot[]): Record<string, unknown> {
    return { versionNo: issue.versionNo, lotIds: lots.map((lot) => lot.lotId), businessDate: fx.day, occurredAt: fx.at };
  }

  function scanPost(who: string, issue: Issue, lots: readonly IssuedMaterialLot[]): request.Test {
    return request(app.getHttpServer())
      .post(`/api/logistics/goods-issues/${String(issue.goodsIssueId)}:scan-post`)
      .set('Authorization', `Bearer ${pda[who].token}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send(scanBody(issue, lots));
  }

  async function followUpQty(decisionId: number): Promise<number> {
    const row = (await fx.http.get(`/api/quality/disposition-decisions/${String(decisionId)}`).set('Cookie', fx.cookie).expect(200)).body;
    return row.followUpQty as number;
  }

  async function statusOf(issue: Issue): Promise<string> {
    return (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(issue.goodsIssueId) } })).status_code;
  }

  const errorsOf = (response: { body: { errors?: { code: string; message: string }[] } }) => response.body.errors ?? [];
  const codes = (response: request.Response): string[] => errorsOf(response).map((error) => error.code);
  const messages = (response: request.Response): string[] => errorsOf(response).map((error) => error.message);

  function contractOf(path: string, method = 'post') {
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
    const pointer = `/paths/${path.replace(/\//g, '~1')}/${method}/responses/200/content/application~1json/schema`;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const format of ['int64', 'int32', 'double', 'float']) ajv.addFormat(format, true);
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  }

  async function terminal(code: string, warehouseId: bigint | null): Promise<{ token: string; terminalId: bigint }> {
    const row = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    const token = app.get(JwtService).sign({
      sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(fx.ids.plant),
    });
    return { token, terminalId: row.terminal_id };
  }
});
