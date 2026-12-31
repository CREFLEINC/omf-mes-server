import { HttpStatus } from "@nestjs/common";

import { ContractException, ERROR_CODE, field } from "../../common/errors";
import { OQC_REMOVAL_SPLIT_SOURCE } from "../../core/lot/lot-source";
import { PRODUCED_LOT_TYPES } from "../../core/lot/lot-type";
import { DocumentTargetType } from "./document-issue-target-lookup";
import { DocumentIssueView } from "./document-issue-view";

// 변경 비용이 낮은 발행 가장자리는 원문을 보존하는 거부 정책으로 서버가 결정했다.
// 결정 — 통보(레인 B), `docs/design-inquiries/재정리-2026-09-08-레인B.md` §5.
export const MATERIAL_LABEL_UNRESOLVED_STATE_POLICY = {
  code: ERROR_CODE.STATE_LOCKED,
  message: "자재 LOT 라벨을 발행할 수 없는 상태입니다.",
} as const;
export const IDENTIFICATION_LABEL_ELIGIBILITY_POLICY = {
  code: ERROR_CODE.STATE_LOCKED,
  message: "개체별 발행 자격 원천이 확정되지 않았습니다.",
} as const;

/**
 * 생산 LOT 라벨을 낼 수 있는 품질 상태(P-18). 선발행 LOT 은 `INSPECTION_PENDING` 으로 태어나고
 * 공정 검사가 서야 `NORMAL` 이 된다 — 검사 전에도 라벨은 필요하다. ⛔ `DEFECTIVE`·`SCRAPPED`
 * 는 넣지 않는다.
 * 예외는 하나다 — 생산 창고 OQC 가 합격 LOT 에서 뺀 불량 LOT 은 필요할 때 따로 뽑는다(사용자 결정 2026-12-25 · 판정 때 저절로 뽑지는 않는다 2026-12-26).
 */
const ISSUABLE_PRODUCTION_LOT_STATUS: readonly string[] = [
  "INSPECTION_PENDING",
  "NORMAL",
];
/** 폐기된 자재 관리 LOT(생애 축 · 피처 005 L5). */
const MATERIAL_LOT_VOIDED = "VOIDED";
/** 실적이 한 번이라도 반영된 슬롯(`production-result-recorded` 가 `WAITING` 에서 옮긴다). */
const PRODUCTION_LOT_ACTIVE = "ACTIVE";

export type DocumentIssueDocumentType = DocumentIssueView["documentTypeCode"];

export interface DocumentIssueCreateTargetInput {
  targetTypeCode: DocumentTargetType;
  targetId: number;
  lotId?: number | null;
}

export interface DocumentIssueCreateInput {
  documentTypeCode: DocumentIssueDocumentType;
  targets: DocumentIssueCreateTargetInput[];
  reissueReasonCode?: string | null;
  printerName?: string | null;
  remarks?: string | null;
}

export interface PreparedDocumentIssueTarget {
  index: number;
  targetTypeCode: DocumentTargetType;
  targetId: bigint;
  requestedLotId: bigint | null;
}

export type DocumentIssueTargetFacts =
  | {
      targetTypeCode: "LOT";
      targetId: bigint;
      lotTypeCode: string;
      statusCode: string;
      /** 생산 LOT 라벨 자격의 「실적이 반영됐나」 축(P-18). 선발행 직후는 `WAITING` 이다. */
      lifecycleStatusCode?: string | null;
      completedAt: Date | null;
      sourceTypeCode?: string;
      sourceId?: bigint;
    }
  | {
      targetTypeCode: "SERIAL_NUMBER";
      targetId: bigint;
      lotId: bigint;
    }
  | {
      targetTypeCode: "GOODS_ISSUE_LINE";
      targetId: bigint;
      lotId: bigint;
      goodsIssueStatusCode: string;
    }
  | { targetTypeCode: "PICKING_CART"; targetId: bigint; voided: boolean; printable: boolean }
  | { targetTypeCode: "MOLD"; targetId: bigint }
  | { targetTypeCode: "LOCATION"; targetId: bigint }
  | { targetTypeCode: "EQUIPMENT"; targetId: bigint }
  | {
      targetTypeCode: "INSPECTION_RESULT";
      targetId: bigint;
      lotId: bigint | null;
      statusCode: string;
      confirmedAt: Date | null;
    };

export function prepareDocumentIssueTargets(
  input: DocumentIssueCreateInput,
): PreparedDocumentIssueTarget[] {
  const seen = new Set<string>();
  return input.targets.map((target, index) => {
    assertSafeId(target.targetId, `targets[${index}].targetId`);
    if (target.lotId !== undefined && target.lotId !== null)
      assertSafeId(target.lotId, `targets[${index}].lotId`);
    assertSupportedPair(input.documentTypeCode, target.targetTypeCode, index);

    const key = `${target.targetTypeCode}:${target.targetId}`;
    if (seen.has(key))
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `targets[${index}].targetId`,
        ERROR_CODE.INVALID,
        "같은 발행 대상은 한 요청에 한 번만 지정할 수 있습니다.",
      );
    seen.add(key);

    return {
      index,
      targetTypeCode: target.targetTypeCode,
      targetId: BigInt(target.targetId),
      requestedLotId:
        target.lotId === undefined || target.lotId === null
          ? null
          : BigInt(target.lotId),
    };
  });
}

export function qualifyDocumentIssueTarget(
  documentTypeCode: DocumentIssueDocumentType,
  target: PreparedDocumentIssueTarget,
  facts: DocumentIssueTargetFacts | undefined,
): bigint | null {
  if (facts === undefined)
    failTarget(target, ERROR_CODE.INVALID, "없는 발행 대상입니다.");
  if (
    facts.targetTypeCode !== target.targetTypeCode ||
    facts.targetId !== target.targetId
  )
    throw new Error("발행 대상 조회 결과가 요청과 일치하지 않습니다.");

  let sourceLotId: bigint | null = null;
  switch (documentTypeCode) {
    case "MATERIAL_LOT_LABEL":
      if (
        facts.targetTypeCode !== "LOT" ||
        facts.lotTypeCode !== "MATERIAL" ||
        !["INSPECTION_PENDING", "NORMAL"].includes(facts.statusCode)
      )
        failTarget(target, MATERIAL_LABEL_UNRESOLVED_STATE_POLICY);
      // 폐기된 자재 관리 LOT 은 다시 쓰지 않는다 — 대기(WAITING) LOT 은 입하 전에 미리 찍으므로 받는다(피처 005).
      if (facts.lifecycleStatusCode === MATERIAL_LOT_VOIDED)
        failTarget(target, ERROR_CODE.STATE_LOCKED, "폐기된 LOT은 라벨을 발행할 수 없습니다.");
      sourceLotId = facts.targetId;
      break;
    case "PRODUCTION_LOT_LABEL":
      // ⭐ 자격을 «마감 전»으로 연다(P-18 · 사용자 결정 2026-09-15). 전에는 「완료된 정상 LOT」
      // 이었는데, P-02-04 는 **라벨을 찍어 그 라벨을 스캔하는 것이 마감 입력**이다 — 완료를
      // 요구하면 라벨과 마감이 서로를 기다린다. 그래서 「실적이 반영됐나」로 바꾼다.
      //  ⓐ 실적 반영 = 생명주기 `ACTIVE`(`production-result-recorded` 가 WAITING 에서 옮긴다)
      //  ⓑ 이미 마감된 LOT 도 그대로 받는다 — 재발행이 회차로 열려 있다
      //  ⛔ 품질 축은 좁게 남긴다 — 불량·폐기 LOT 의 라벨은 계속 막는다.
      if (
        facts.targetTypeCode !== "LOT" ||
        // 공정 반제품(WIP)도 W/O 가 만든 생산 LOT 이다 — P-02-04 가 같은 라벨을 찍는다(피처 016).
        !PRODUCED_LOT_TYPES.includes(facts.lotTypeCode) ||
        !(ISSUABLE_PRODUCTION_LOT_STATUS.includes(facts.statusCode) || isRemovedDefect(facts)) ||
        (facts.lifecycleStatusCode !== PRODUCTION_LOT_ACTIVE &&
          facts.completedAt === null)
      )
        failTarget(
          target,
          ERROR_CODE.STATE_LOCKED,
          "실적이 반영된 생산 LOT만 발행할 수 있습니다.",
        );
      sourceLotId = facts.targetId;
      break;
    case "GOODS_ISSUE_QR":
      if (facts.targetTypeCode === "GOODS_ISSUE_LINE") {
        if (facts.goodsIssueStatusCode !== "POSTED")
          failTarget(
            target,
            ERROR_CODE.STATE_LOCKED,
            "전기된 출고 라인만 발행할 수 있습니다.",
          );
        sourceLotId = facts.lotId;
      } else if (facts.targetTypeCode === "PICKING_CART") {
        if (facts.voided) failTarget(target, ERROR_CODE.STATE_LOCKED, "못 쓰게 된 대차입니다. 라벨 목록을 새로 고치세요.");
        if (!facts.printable) failTarget(target, ERROR_CODE.STATE_LOCKED, "아직 덜 찬 대차입니다. PDA 에서 대차를 마감한 뒤 라벨을 찍으세요.");
      }
      break;
    case "CERTIFICATE_OF_ANALYSIS":
      if (
        facts.targetTypeCode !== "INSPECTION_RESULT" ||
        facts.statusCode !== "CONFIRMED" ||
        facts.confirmedAt === null
      )
        failTarget(
          target,
          ERROR_CODE.STATE_LOCKED,
          "확정된 검사 결과만 성적서를 발행할 수 있습니다.",
        );
      sourceLotId = facts.lotId;
      break;
    case "IDENTIFICATION_TAG":
      return failTarget(target, IDENTIFICATION_LABEL_ELIGIBILITY_POLICY);
    case "TOOL_LABEL":
      break;
    case "LOCATION_LABEL":
      break;
    case "EQUIPMENT_LABEL":
      break;
  }

  assertLotMatches(target, sourceLotId);
  return sourceLotId;
}

export function assertReissueReason(
  needsReason: boolean,
  reason: string | null | undefined,
  isActiveReason: boolean,
): string | null {
  if (reason === undefined || reason === null || reason.trim() === "") {
    if (needsReason)
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "reissueReasonCode",
        ERROR_CODE.REQUIRED,
        "재발행 사유가 필요합니다.",
      );
    if (reason !== undefined && reason !== null)
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "reissueReasonCode",
        ERROR_CODE.INVALID,
        "재발행 사유 코드가 올바르지 않습니다.",
      );
    return null;
  }
  if (!isActiveReason)
    fail(
      HttpStatus.UNPROCESSABLE_ENTITY,
      "reissueReasonCode",
      ERROR_CODE.INVALID,
      "사용 가능한 재발행 사유가 아닙니다.",
    );
  return reason;
}

function assertSupportedPair(
  documentTypeCode: DocumentIssueDocumentType,
  targetTypeCode: DocumentTargetType,
  index: number,
): void {
  const supported: Partial<
    Record<DocumentIssueDocumentType, readonly DocumentTargetType[]>
  > = {
    MATERIAL_LOT_LABEL: ["LOT"],
    GOODS_ISSUE_QR: ["GOODS_ISSUE_LINE", "PICKING_CART"],
    PRODUCTION_LOT_LABEL: ["LOT"],
    IDENTIFICATION_TAG: ["SERIAL_NUMBER"],
    CERTIFICATE_OF_ANALYSIS: ["INSPECTION_RESULT"],
    TOOL_LABEL: ["MOLD"],
    LOCATION_LABEL: ["LOCATION"],
    EQUIPMENT_LABEL: ["EQUIPMENT"],
  };
  if (!(supported[documentTypeCode] ?? []).includes(targetTypeCode))
    fail(
      HttpStatus.UNPROCESSABLE_ENTITY,
      `targets[${index}].targetTypeCode`,
      ERROR_CODE.INVALID,
      "출력물 종류와 대상 유형이 맞지 않습니다.",
    );
}

function assertLotMatches(
  target: PreparedDocumentIssueTarget,
  sourceLotId: bigint | null,
): void {
  if (target.requestedLotId !== null && target.requestedLotId !== sourceLotId)
    fail(
      HttpStatus.UNPROCESSABLE_ENTITY,
      `targets[${target.index}].lotId`,
      ERROR_CODE.PAIR,
      "대상에 귀속된 LOT과 일치해야 합니다.",
    );
}

/** 생산 창고 OQC 가 뺀 불량 LOT — 판정을 취소해 폐번되면 뽑지 않는다. */
function isRemovedDefect(facts: { sourceTypeCode?: string; statusCode: string; lifecycleStatusCode?: string | null }): boolean {
  return facts.sourceTypeCode === OQC_REMOVAL_SPLIT_SOURCE && facts.statusCode === "DEFECTIVE" && facts.lifecycleStatusCode !== MATERIAL_LOT_VOIDED;
}

function assertSafeId(value: number, name: string): void {
  if (!Number.isSafeInteger(value))
    fail(
      HttpStatus.BAD_REQUEST,
      name,
      ERROR_CODE.RANGE,
      "안전한 정수 ID여야 합니다.",
    );
}

function failTarget(
  target: PreparedDocumentIssueTarget,
  policy: { code: string; message: string },
): never;
function failTarget(
  target: PreparedDocumentIssueTarget,
  code: string,
  message: string,
): never;
function failTarget(
  target: PreparedDocumentIssueTarget,
  codeOrPolicy: string | { code: string; message: string },
  message?: string,
): never {
  const code =
    typeof codeOrPolicy === "string" ? codeOrPolicy : codeOrPolicy.code;
  return fail(
    HttpStatus.UNPROCESSABLE_ENTITY,
    `targets[${target.index}].targetId`,
    code,
    typeof codeOrPolicy === "string" ? String(message) : codeOrPolicy.message,
  );
}

function fail(
  status: number,
  name: string,
  code: string,
  message: string,
): never {
  throw new ContractException(status, [field(name, code, message)]);
}
