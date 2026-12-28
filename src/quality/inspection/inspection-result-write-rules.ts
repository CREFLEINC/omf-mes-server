import { HttpStatus, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { CodeCheck, assertCodeValues } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PrismaService } from '../../prisma/prisma.service';
import {
  InspectionMeasurementInput,
  InspectionResultCreate,
  InspectionResultWriteContext,
} from './inspection-result-write-input';
import { MANUAL_TARGET } from './manual-request-detail';
import { AQL_VERSION_SELECT, acceptanceNumberOf, aqlPlanOf } from './inspection-aql-plan';
import { JudgmentQuantities, assertJudgmentChangeReason, expectedJudgment, requiredAcceptReason } from './inspection-rules';
import { assertXrfJudgmentChange } from './inspection-xrf';
import { bundleLotWhere, isBundleIqcTarget } from './inspection-request-lots';
import {
  assertInboundLotResultCreate,
  inboundLotReinspectStatus,
  nextResultSequence,
} from './iqc-inbound-lot-result';

/**
 * 검사 결과 쓰기의 **판정** — 쓰기 서비스에서 떼어 냈다(#337 ⓒ · #320 m-4).
 *
 * 남은 쪽(`inspection-result-write.service.ts`)이 「무엇을 저장하는가」이고 여기가 「저장해도
 * 되는가」다. 넷 다 `this` 를 안 쓰던 것들이라 자유 함수로 나온다 — `prisma` 만 받는다.
 * 선례 — `inspection-rules.ts`(순수 판정) · `downtime-rules.ts`(`tx` 를 받는 판정).
 */

const WORKER_NO = 'X-Worker-No';
/** 계약 `QualityConflictResponse.code` — required 라 409 를 낼 때마다 싣는다. */
export const VERSION_CONFLICT = 'VERSION_CONFLICT';
const DUPLICATE_KEY = 'DUPLICATE_KEY';

/**
 * 검사자(`inspector_id`)를 푼다 — 사번 헤더가 먼저고, 없으면 계정에 연결된 작업자다.
 *
 * ⛔ **`WorkerNoOptional` 자리라 공용 `resolveWorkerId` 로 안 접힌다**(#337 · `worker-no.ts` 머리
 * 주석 ⓑ) — 그 셋은 부재를 400 으로 막는데 여기는 **계정 폴백**이 있어 부재가 곧 오류가 아니다.
 * 둘 다 없을 때에만 400 이다.
 */
/**
 * 관리웹 계정에 지정된 작업자 — 없으면 400(omf-all-around#104). 작성·수정·확정 셋이 같은 규칙을 쓴다:
 * 지정을 해제한 계정이 앞서 만든 임시저장을 고치거나 확정하는 길도 함께 닫는다.
 */
export async function assertAccountWorker(
  prisma: Pick<PrismaService, 'worker'> | Prisma.TransactionClient,
  appUserId: number,
): Promise<bigint> {
  const linked = await prisma.worker.findFirst({ where: { app_user_id: BigInt(appUserId) }, select: { worker_id: true } });
  if (linked === null) {
    throw one(field(WORKER_NO, ERROR_CODE.REQUIRED, '이 계정에 지정된 작업자가 없어 판정을 저장할 수 없습니다 — 사용자 관리에서 작업자를 지정하세요.'));
  }
  return linked.worker_id;
}

export async function resolveInspector(
  prisma: PrismaService,
  context: InspectionResultWriteContext,
): Promise<bigint> {
  const workerNo = context.workerNo;
  // ⛔ 관리웹 계정(단말 아님)은 계정에 «지정된» 작업자가 있어야 저장한다(omf-all-around#104 · 2026-10-16 담당자 검증) —
  //    지정을 해제한 계정이 사번 헤더만 실어 저장하던 빈틈을 닫는다. 지정된 계정의 헤더 우선(§5-5)은 그대로다.
  if (context.terminalId === null && context.appUserId !== undefined) {
    const linked = await assertAccountWorker(prisma, context.appUserId);
    if (workerNo === undefined || workerNo.trim() === '') return linked;
  }
  if (workerNo !== undefined && workerNo.trim() !== '') {
    const worker = await prisma.worker.findUnique({ where: { worker_no: workerNo }, select: { worker_id: true } });
    if (worker === null) throw one(field(WORKER_NO, ERROR_CODE.INVALID, '없는 작업자 사번입니다.'));
    return worker.worker_id;
  }
  if (context.appUserId !== undefined) {
    const worker = await prisma.worker.findFirst({
      where: { app_user_id: BigInt(context.appUserId) },
      select: { worker_id: true },
    });
    if (worker !== null) return worker.worker_id;
  }
  throw one(field(WORKER_NO, ERROR_CODE.REQUIRED, '검사자를 풀 수 없습니다 — 사번 헤더를 싣거나 계정에 작업자를 연결하세요.'));
}

/**
 * FK 존재 검증(없으면 400 `INVALID` — 이 경로는 404 를 선언하지 않았다) + **회차 결정**.
 * ⭐ 번호·회차·멱등은 서로 다른 축이다(§5-3) — 여기서 정하는 것은 회차 하나뿐이다.
 * ⛔ `previousResultId` 가 «다른 의뢰»의 행이면 거절한다 — 본문의 required 칸을 서버가 조용히
 *    갈아 끼우지 않고(§2 기준 4), 교차-의뢰 자식은 정상 쓰기 경로가 만들 수 있는 모양이 아니다
 *    (그 이상 데이터를 조회가 어떻게 견디는지는 #298 Major 2 가 따로 지킨다).
 * ⚠ `inspectionItemSpecId`·`inspectionEquipmentId` 는 손으로 안 본다 — 공용 FK 그물(`P2003`)이
 *    같은 400 `INVALID` 로 잡고, 그때 번호 하나가 결번으로 남는다(허용).
 */
export async function assertReferences(
  prisma: PrismaService,
  body: InspectionResultCreate,
  version: number | undefined,
): Promise<number> {
  const request = await prisma.inspection_request.findUnique({
    where: { inspection_request_id: body.inspectionRequestId },
    select: {
      inspection_request_id: true,
      version_no: true,
      inspection_type_code: true,
      status_code: true,
      target_type_code: true,
      inbound_lot_id: true,
      lot: { select: { status_code: true } },
    },
  });
  if (request === null) throw one(field('inspectionRequestId', ERROR_CODE.INVALID, '없는 검사 의뢰입니다.'));
  // 수동 등록 건은 결과가 의뢰와 한 몸이다 — 여기로 회차를 더하면 확정 효과(LOT · 부적합)가 기록만 남기기로 한 건에 걸린다.
  if (request.target_type_code === MANUAL_TARGET) {
    throw new ConflictException('user', '수동 등록한 검사에는 결과를 더할 수 없습니다.', { code: 'INVALID_STATE' });
  }
  // 생산 창고 OQC 의 의뢰는 자기 저장(`LotOqcWriteService`)만 회차를 더한다 — 여기로 오면 피킹·보류·재고 확인을 건너뛴다.
  if (request.inspection_type_code === 'OQC' && request.target_type_code === 'LOT') {
    throw new ConflictException('user', '생산 창고 OQC 는 그 화면에서 판정합니다.', { code: 'INVALID_STATE' });
  }
  // 생략(SKIPPED)된 의뢰는 검사하지 않는다 — 결과가 서면 생략 이력(C26)과 판정이 엇갈린다(omf-all-around#119 · 장부 P-82).
  if (request.status_code === 'SKIPPED') {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      { scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '검사를 생략한 의뢰입니다. 결과를 저장할 수 없습니다.' },
    ]);
  }
  if (request.status_code === 'CANCELLED') throw cancelledRequest();
  // If-Match 는 **선택**이다(오프라인 큐가 토큰을 안 싣는다 · C-9). 값이 오면 의뢰의 버전과
  // 대조한다 — ⚠ 계약이 무엇의 버전인지 안 적었다(결과는 아직 없다). 설계 미정 · 미발행 · I-19 §9-2 후보 10.
  if (version !== undefined && request.version_no !== version) {
    assertUpdated(0, 'user', { code: VERSION_CONFLICT, currentVersion: String(request.version_no) });
  }
  if ((await prisma.uom.count({ where: { uom_id: body.uomId } })) === 0) {
    throw one(field('uomId', ERROR_CODE.INVALID, '없는 단위입니다.'));
  }
  if (isBundleIqcTarget(request.target_type_code)) {
    // 재검사(회차) 시도면 처분 전 불량 LOT 가드가 먼저다 — 새 흐름의 재검사는 확정 취소·재작업 재열기 뒤 결과를 더하는 것이다(R-10·R-15).
    if (body.previousResultId !== undefined) {
      assertIqcReinspectable(request.inspection_type_code, await inboundLotReinspectStatus(prisma, bundleLotWhere(request)));
    }
    assertInboundLotResultCreate(request, body);
    return nextResultSequence(prisma, request.inspection_request_id);
  }
  if (body.previousResultId === undefined) return 1;

  const previous = await prisma.inspection_result.findUnique({
    where: { inspection_result_id: body.previousResultId },
    select: { inspection_request_id: true },
  });
  if (previous === null) throw one(field('previousResultId', ERROR_CODE.INVALID, '없는 앞 회차입니다.'));
  if (previous.inspection_request_id !== request.inspection_request_id) {
    throw one(field('previousResultId', ERROR_CODE.INVALID, '앞 회차가 다른 검사 의뢰의 것입니다.'));
  }
  assertIqcReinspectable(request.inspection_type_code, request.lot?.status_code);
  const max = await prisma.inspection_result.aggregate({
    where: { inspection_request_id: request.inspection_request_id },
    _max: { inspection_round: true },
  });
  return (max._max.inspection_round ?? 0) + 1;
}

/**
 * IQC 재검사 회차는 LOT 이 «검사 대기»일 때만 받는다(omf-all-around#106 · 3단계 검증 2026-10-16).
 *
 * ⛔ 불합격(불량) LOT 은 처분 판정을 거쳐야 한다 — 재작업이 검사 대기로 되돌린 뒤에 재검사한다(장부 P-43). 이 가드가 없을 때
 *    API 로는 처분 전 불량 LOT 에 재검사 회차를 «작성중»으로 만들 수 있었고, 그 회차는 확정할 수 없어(합격·불합격 전이 모두
 *    `from` 밖 → 400) 영영 남았다. 합격·폐기 LOT 도 다시 검사할 대상이 아니다.
 * ⚠ 보류 판정(`HELD`)은 LOT 을 검사 대기로 두므로 그대로 재검사할 수 있다. PQC·OQC 재검사는 지금 동작 그대로다.
 */
export function assertIqcReinspectable(inspectionTypeCode: string, lotStatusCode: string | undefined): void {
  if (inspectionTypeCode !== 'IQC' || lotStatusCode === undefined || lotStatusCode === 'INSPECTION_PENDING') return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    {
      scope: 'screen',
      code: ERROR_CODE.STATE_LOCKED,
      message:
        lotStatusCode === 'DEFECTIVE'
          ? '불합격 LOT 은 처분 판정(재작업) 뒤에 재검사할 수 있습니다.'
          : '검사 대기 중인 LOT 만 재검사할 수 있습니다.',
    },
  ]);
}

/** 생산 실적 상태 — 실적은 취소·삭제가 없고 정정도 새 «확정» 행이다(`production-result-correct.service.ts`). */
const PRODUCTION_RESULT_CONFIRMED = 'CONFIRMED';
const DRAFT = 'DRAFT';

/** 취소된 의뢰(W/O 취소 · 입하 마감 취소)에는 결과를 저장·확정하지 않는다(결함 15) — 확정하면 의뢰가 완료로 되살아난다. */
export function cancelledRequest(): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '취소된 의뢰입니다. 결과를 저장할 수 없습니다.' },
  ]);
}

/**
 * PQC 결과 쓰기 앞의 판정 두 가지(omf-all-around#107 · 장부 P-49). PQC 가 아니면 아무것도 하지 않는다.
 *
 * 1. **실적이 먼저다**(사용자 결정 2026-10-19 「실적 입력해야 PQC 가 가능한 게 맞다」) — 그 W/O 에 생산 실적이
 *    한 건도 없으면 작성중이든 확정이든 받지 않는다. 실적은 «원본» 행만 센다(`corrects_production_result_id`
 *    가 빈 행 — 정정본은 원본이 있어야 생긴다). 실적에는 취소 상태가 없다.
 * 2. **작성중 1회차를 덮는다** — 오프라인 큐는 서버가 만든 id 를 몰라 `PUT`·`:confirm` 을 못 부르고 늘 `POST` 로
 *    온다. 앞 회차 없이 온 저장인데 그 의뢰의 1회차가 «작성중»이면 409 대신 그 회차를 고친다(확정이면 그 자리에서
 *    확정). 1회차가 이미 확정이면 지금처럼 409 `DUPLICATE_KEY` 다. 고칠 회차의 id 를 돌려준다.
 *    재검사도 같다 — 같은 앞 회차로 만든 «작성중» 회차가 있으면 그 회차를 덮는다(omf-all-around#533).
 */
export async function preparePqcWrite(
  prisma: PrismaService,
  body: Pick<InspectionResultCreate, 'inspectionRequestId' | 'previousResultId'>,
  round: number,
): Promise<bigint | null> {
  if (!(await assertPqcAfterProduction(prisma, BigInt(body.inspectionRequestId)))) return null;
  if (body.previousResultId !== undefined) {
    const redo = await prisma.inspection_result.findFirst({
      where: { inspection_request_id: BigInt(body.inspectionRequestId), previous_result_id: BigInt(body.previousResultId), status_code: DRAFT },
      orderBy: { inspection_round: 'desc' },
      select: { inspection_result_id: true },
    });
    return redo?.inspection_result_id ?? null;
  }
  if (round !== 1) return null;
  const first = await prisma.inspection_result.findFirst({
    where: { inspection_request_id: BigInt(body.inspectionRequestId), inspection_round: 1 },
    select: { inspection_result_id: true, status_code: true },
  });
  return first?.status_code === DRAFT ? first.inspection_result_id : null;
}

/** 위 1번 — `:confirm` 도 같은 판정을 탄다. PQC 의뢰면 `true`(실적이 없으면 400), 아니면 `false`. */
export async function assertPqcAfterProduction(prisma: PrismaService, inspectionRequestId: bigint): Promise<boolean> {
  const request = await prisma.inspection_request.findUnique({
    where: { inspection_request_id: inspectionRequestId },
    select: { inspection_type_code: true, work_order_id: true },
  });
  if (request?.inspection_type_code !== 'PQC') return false;
  const results =
    request.work_order_id === null
      ? 0
      : await prisma.production_result.count({
          where: {
            work_order_id: request.work_order_id,
            status_code: PRODUCTION_RESULT_CONFIRMED,
            corrects_production_result_id: null,
          },
        });
  if (results > 0) return true;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    {
      scope: 'screen',
      code: ERROR_CODE.STATE_LOCKED,
      message: '이 MES W/O 의 생산 실적이 아직 없습니다. 실적을 먼저 등록하세요.',
    },
  ]);
}

/** 합격판정개수 기준 판정 규칙을 거는 검사 유형 — IQC(#125)·OQC(#126). PQC 는 `pqcAcceptReason` 이 본다(#533). */
const JUDGMENT_RULE_TYPES = new Set(['IQC', 'OQC']);
const PQC = 'PQC';
const ACCEPTED = 'ACCEPTED';
const REJECTED = 'REJECTED';
export const NG_ITEM_BASIS = '불합격(NG)인 검사 항목이 있습니다.';

/**
 * IQC·OQC 확정의 판정 변경 사유(omf-all-around#125·#126 · 장부 P-70) — 의뢰의 검사기준 버전에 합격판정개수가 있으면
 * 자동 판정과 다른 확정에 사유를 요구한다. 확정 경로 둘(`:confirm`·`POST` 확정)이 같은 함수를 부른다.
 * 기록할 사유(다르게 확정할 때만)를 돌려준다. 대상 유형이 아니거나 합격판정개수가 없으면 종전 그대로 `undefined`.
 * ⭐ OQC 는 출하 관문(`shipment-inspection.ts`)이 판정 코드만 본다 — 수량과 어긋난 합격을 여기서 막는다(#126).
 */
export async function assertJudgmentChange(
  prisma: Pick<PrismaService, 'inspection_request' | 'inspection_item_spec'> | Prisma.TransactionClient,
  inspectionRequestId: bigint,
  input: JudgmentQuantities & {
    judgment: string;
    reason: string | undefined;
    /** 측정값 — AQL 버전일 때만 읽는다(치수 항목 불합격 판정 · omf-all-around#264). */
    measurements?: () => Promise<readonly JudgedMeasurement[]> | readonly JudgedMeasurement[];
  },
): Promise<string | undefined> {
  const request = await prisma.inspection_request.findUnique({
    where: { inspection_request_id: inspectionRequestId },
    select: {
      inspection_type_code: true,
      target_qty: true,
      inspection_plan_version: { select: AQL_VERSION_SELECT },
    },
  });
  if (request === null) return undefined;
  const measured = input.measurements === undefined ? undefined : await input.measurements();
  const ruled = JUDGMENT_RULE_TYPES.has(request.inspection_type_code)
    ? await quantityJudgmentChange(prisma, request, input, measured)
    : request.inspection_type_code === PQC
      ? pqcAcceptReason(input, request.inspection_plan_version?.acceptance_number ?? null, measured)
      : undefined;
  if (ruled !== undefined) return ruled;
  // XRF 원소 불합격은 검사 유형 · 합격판정개수와 상관없이 합격 확정에 사유를 요구한다(사용자 결정 2026-12-17).
  return measured === undefined ? undefined : assertXrfJudgmentChange(prisma, input.judgment, measured, input.reason);
}

/**
 * PQC 는 자동 판정이 불합격·보류인데 «합격»으로 확정할 때만 사유를 요구한다(omf-all-around#533 · 2026-10-20 「PQC 는 범위 밖」을 바꾼다).
 * 합격판정개수가 비면 불합격 1개부터 불합격이다 — 관리웹 자동 판정(#524)과 같다.
 */
function pqcAcceptReason(
  input: JudgmentQuantities & { judgment: string; reason: string | undefined },
  acceptanceNumber: number | null,
  measured: readonly JudgedMeasurement[] | undefined,
): string | undefined {
  if (input.judgment !== ACCEPTED) return undefined;
  if (measured?.some((m) => m.judgmentCode === REJECTED)) return requiredAcceptReason(NG_ITEM_BASIS, input.reason);
  const allowed = acceptanceNumber ?? 0;
  const expected = expectedJudgment(input, allowed);
  if (expected === ACCEPTED) return undefined;
  return requiredAcceptReason(
    expected === REJECTED ? `불합격 수량이 합격 허용 불량 수(${allowed})를 넘었습니다.` : '보류 수량이 있습니다.',
    input.reason,
  );
}

/**
 * 출하 지시 OQC — 불합격 항목이 있는데 «합격»이면 사유를 요구한다(omf-all-around#533). 수치 항목은 불합격 시료 수가 허용 수를 넘을 때만
 * 불합격 항목이다(관리웹 자동 판정과 같다). XRF 는 넘겨받은 판정을 그대로 본다.
 */
export async function shipmentAcceptReason(
  prisma: PrismaService,
  input: { requestId: bigint; judgment: string | null; reason: string | undefined; measured: readonly JudgedMeasurement[] },
): Promise<string | undefined> {
  const rejected = input.measured.filter((m) => m.judgmentCode === REJECTED);
  if (input.judgment !== ACCEPTED || rejected.length === 0) return undefined;
  const [request, others] = await Promise.all([
    prisma.inspection_request.findUnique({
      where: { inspection_request_id: input.requestId },
      select: { inspection_plan_version: { select: { acceptance_number: true } } },
    }),
    prisma.inspection_item_spec.count({
      where: {
        inspection_item_spec_id: { in: rejected.map((m) => BigInt(m.inspectionItemSpecId)) },
        data_type_code: { not: 'NUMERIC' },
      },
    }),
  ]);
  const isRejected =
    others > 0 || (await hasRejectedDimension(prisma, rejected, request?.inspection_plan_version?.acceptance_number ?? null));
  // 허용 수 안의 NG 는 사유를 요구하지 않되, 단말이 보낸 사유는 남긴다.
  return isRejected ? requiredAcceptReason(NG_ITEM_BASIS, input.reason) : input.reason?.trim() || undefined;
}

async function quantityJudgmentChange(
  prisma: Pick<PrismaService, 'inspection_item_spec'> | Prisma.TransactionClient,
  request: Prisma.inspection_requestGetPayload<{ select: { target_qty: true; inspection_plan_version: { select: typeof AQL_VERSION_SELECT } } }>,
  input: JudgmentQuantities & { judgment: string; reason: string | undefined },
  measured: readonly JudgedMeasurement[] | undefined,
): Promise<string | undefined> {
  // AQL 샘플링 버전은 의뢰 수량으로 표에서 낸 합격 판정 수(Ac)로 잰다(omf-all-around#264).
  const plan = aqlPlanOf(request.inspection_plan_version, request.target_qty);
  const acceptanceNumber = acceptanceNumberOf(request.inspection_plan_version, plan);
  const dimensionRejected =
    plan !== null && measured !== undefined
      ? await hasRejectedDimension(prisma, measured, request.inspection_plan_version?.acceptance_number ?? null)
      : false;
  return assertJudgmentChangeReason(input, input.judgment, acceptanceNumber, input.reason, dimensionRejected);
}

/** `:confirm` 은 본문에 측정값이 없다 — 저장된 측정값으로 판정한다(omf-all-around#264). */
export async function storedJudgedMeasurements(
  tx: Pick<PrismaService, 'inspection_measurement'> | Prisma.TransactionClient,
  inspectionResultId: bigint,
): Promise<JudgedMeasurement[]> {
  const rows = await tx.inspection_measurement.findMany({
    where: { inspection_result_id: inspectionResultId },
    select: { inspection_item_spec_id: true, judgment_code: true },
  });
  return rows.map((m) => ({ inspectionItemSpecId: m.inspection_item_spec_id, judgmentCode: m.judgment_code }));
}

/** 판정에 쓰는 측정값 두 칸. */
export interface JudgedMeasurement {
  inspectionItemSpecId: number | bigint;
  judgmentCode: string;
}

/**
 * 치수(수치) 항목 중 불합격이 있는가 — 항목마다 불합격 시료 수가 그 항목의 합격판정개수(없으면 버전 값, 그것도 없으면 0)를
 * 넘으면 불합격이다. 화면(부품 IQC `judgeDimension`)과 같은 기준이다(omf-all-around#264).
 */
async function hasRejectedDimension(
  prisma: Pick<PrismaService, 'inspection_item_spec'> | Prisma.TransactionClient,
  measurements: readonly JudgedMeasurement[],
  versionAcceptance: number | null,
): Promise<boolean> {
  const rejected = new Map<string, number>();
  for (const m of measurements) {
    if (m.judgmentCode !== 'REJECTED') continue;
    const id = String(m.inspectionItemSpecId);
    rejected.set(id, (rejected.get(id) ?? 0) + 1);
  }
  if (rejected.size === 0) return false;
  const specs = await prisma.inspection_item_spec.findMany({
    where: { inspection_item_spec_id: { in: [...rejected.keys()].map(BigInt) }, data_type_code: 'NUMERIC' },
    select: { inspection_item_spec_id: true, acceptance_number: true },
  });
  return specs.some(
    (spec) =>
      (rejected.get(String(spec.inspection_item_spec_id)) ?? 0) > (spec.acceptance_number ?? versionAcceptance ?? 0),
  );
}

/** ⛔ 종합 판정과 항목 판정은 **그룹이 다르다** — 항목에는 「보류」가 없다(§1-5). */
export function assertCodes(
  prisma: PrismaService,
  statusCode: string | undefined,
  overallJudgmentCode: string | undefined,
  measurements: readonly InspectionMeasurementInput[] | undefined,
): Promise<void> {
  const checks: CodeCheck[] = [
    { field: 'overallJudgmentCode', value: overallJudgmentCode, groupCode: 'INSPECTION_RESULT_OVERALL_JUDGMENT' },
    ...(measurements ?? []).map((measurement, index) => ({
      field: `measurements[${index}].judgmentCode`,
      value: measurement.judgmentCode,
      groupCode: 'INSPECTION_MEASUREMENT_JUDGMENT',
    })),
  ];
  if (statusCode !== undefined) checks.push({ field: 'statusCode', value: statusCode, groupCode: 'INSPECTION_RESULT_STATUS' });
  return assertCodeValues(prisma, checks);
}

/**
 * 확정으로 태어나는 저장의 확정 축. ⛔ 주체는 **계정 세션뿐**이다 — `lot_status_event.changed_by`
 * 가 NOT NULL 이고 `X-Worker-No` 가 푸는 `worker_id` 는 그 칸의 축이 아니다(`:confirm` 컨트롤러의
 * `userOf` 와 같은 자리). 오프라인 큐도 로그인 세션으로 온다.
 */
export function bornConfirmed(context: InspectionResultWriteContext): {
  appUserId?: number;
  terminalAudit?: InspectionResultWriteContext['terminalAudit'];
  changedAt: Date;
} {
  if (context.appUserId === undefined && context.terminalAudit === undefined)
    throw new UnauthorizedException('검사 확정 주체가 필요합니다.');
  return { appUserId: context.appUserId, terminalAudit: context.terminalAudit, changedAt: new Date() };
}

/**
 * `uq_inspection_round(의뢰, 회차)` 충돌은 **409 `DUPLICATE_KEY`** 다 — 재시도하지 않는다(§5-1).
 * 회차 채기를 `FOR UPDATE` 로 잠그지 않는 대가다: 잠그면 의뢰 행을 업무 트랜잭션 내내 쥔다.
 */
export function throwRoundConflict(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002' &&
    String(error.meta?.target ?? '').includes('inspection_round')
  ) {
    throw new ConflictException('user', '같은 의뢰에 같은 회차가 이미 있습니다. 다시 불러온 뒤 저장하세요.', { code: DUPLICATE_KEY });
  }
  throw error;
}
