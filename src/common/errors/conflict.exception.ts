import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * 계약 `ConflictResponse` — 409 의 봉투는 `ErrorResponse` 가 **아니다.**
 *
 * ⛔ 실측: 409 를 선언한 175 오퍼레이션 중 **173** 이 `ConflictResponse` 계열이고
 * `ErrorResponse` 는 둘뿐이다. 그 둘도 「같은 항목이 이미 있다」라 저장 충돌이 아니다.
 * `{ errors: [...] }` 로 내리면 화면이 `conflictCause` 를 못 찾아 **원인을 못 가른다** —
 * 「다른 사용자가 먼저 수정했습니다」와 「기간계 배치가 덮었습니다」가 같은 모양이 된다.
 *
 * ⚠ 계열이 넷 더 있다(`Production`·`Quality`·`Shipment`·`StockReinstatement`). 그쪽은
 * 저장 충돌의 «원인»이 아니라 거부의 «업무 사유»(`code`)를 함께 담고 그 `code` 가
 * **required** 다(`ProductionConflictResponse` 실측). 그래도 **같은 예외에 선택 `code` 를
 * 더한다**(I-6 R-8) — 봉투를 따로 만들면 `assertUpdated()` 를 도메인마다 복제하게 되고
 * If-Match 충돌은 어느 계열에서나 같은 사건이다. 두 축은 직교하며 겹치는 지점이
 * `VERSION_CONFLICT` ↔ `conflictCause='user'` 하나뿐인 것도 계약이 적어 두었다.
 */
export type ConflictCause = 'user' | 'erpSync' | 'workerLease';

/** 계열이 요구하는 선택 칸. 안 주면 봉투는 오늘과 «글자 그대로» 같다. */
export interface ConflictExtra {
  /** `ProductionConflictResponse.code` 등 — 거부의 업무 사유. */
  code?: string;
  /** `VERSION_CONFLICT` 일 때 서버의 현재 `version_no`(계약이 문자열로 적었다). */
  currentVersion?: string;
  /**
   * `QualityConflictResponse.currentLotStatusCode` — 서버의 «현재» LOT 상태. ⛔ 화면이
   * `message` 자유문에서 파싱하지 않는다고 계약이 못박아 구조화 칸이 있어야 한다.
   */
  currentLotStatusCode?: string;
  /**
   * `QualityConflictResponse.conflictingLotId` — 여러 LOT 을 한 트랜잭션으로 보류할 때
   * **어느 LOT 이 걸렸는지**(`W-03-03` §6). 하나라도 어긋나면 전체를 거부하므로 화면이
   * 그 한 건을 짚을 축이 이 칸뿐이다.
   */
  conflictingLotId?: number;
  /**
   * `QualityConflictResponse.remainingQty` — `DISPOSITION_QTY_EXCEEDED` 일 때 서버가 판정한 남은
   * 수량. ⛔ 계약이 「`message` 자유 텍스트에서 파싱하지 않는다」라 못박아 구조화 칸이 있어야
   * 한다(`W-03-10` §6). ⚠ 물리는 `numeric(20,6)` 인데 계약은 `type: number` 라 싣는 쪽이 접는다.
   */
  remainingQty?: number;
  /** `QualityConflictResponse.remainingQtyUomId` — 위 수량의 단위. 둘은 «함께» 실린다. */
  remainingQtyUomId?: number;
  /**
   * `ProductionConflictResponse.openSessions` — `OPEN_SESSION_EXISTS` 일 때 W/O 의 열린 세션들. 화면이
   * 「어느 단말에서 끝내라」를 안내할 축이다(장부 P-108).
   */
  openSessions?: OpenSessionView[];
  /** `ProductionConflictResponse.proposalChanges` — `PROPOSAL_CHANGED` 일 때 바뀐 제안 기준. */
  proposalChanges?: { basis: string; message: string }[];
  /** `ProductionConflictResponse.currentProposal` — 같은 때 지금 기준으로 다시 계산한 제안(계약 `ProductionPlanProposal`). */
  currentProposal?: object;
  /** `ShipmentConflictResponse.blockers` — `COMPLETION_BLOCKED` 일 때 출하 완료를 막는 이유(피처 010). */
  blockers?: { code: string; lineNo?: number; lotNo?: string; warehouseName?: string; itemId?: number; remainingQty?: number; reasonCode?: string }[];
  /** `PickingConflictResponse.preview` — 통째 출고 완료 `COMPLETION_CHANGED` 일 때 새 미리보기(피처 021). */
  preview?: object;
  /** `ShipmentConflictResponse.warehouses` — `LOT_NOT_IN_LINE_WAREHOUSE` 일 때 LOT 이 있는 창고(피처 012). */
  warehouses?: { warehouseId: number; warehouseCode: string; warehouseName: string; plantId: number; plantName: string }[];
  /**
   * `ProductionConflictResponse.meta` — 거부 사유의 수치와
   * 최종 마감 막힘 사유(피처 020 `FINAL_CLOSE_BLOCKED` 의 `reasons`).
   */
  meta?: Record<string, number | string | object[]>;
  /** `ShipmentConflictResponse.detail` — 생산 LOT 분리 거절의 문구 값(피처 013 · 스캔 조회 `blocked.detail` 과 같다). */
  detail?: string | null;
}

export interface OpenSessionView {
  workSessionId: number;
  terminalId: number;
  terminalCode: string;
  workerId?: number;
  workerNo?: string;
  workerName?: string;
  startedAt: string;
  statusCode: string;
}

export interface ConflictResponse extends ConflictExtra {
  conflictCause?: ConflictCause;
  message: string;
}

export class ConflictException extends HttpException {
  readonly conflict: ConflictResponse;

  /**
   * `conflictCause` 는 공유계약 G-1 에서 「다시 불러오면 풀리는 충돌」이다 — 다시 불러도 풀리지 않는 업무 거부
   * (`MOLD_DOUBLE_BOOKED`)는 `null` 을 넘겨 칸을 뺀다. 화면이 그 칸을 보고 「최신 불러오기」를 안내한다.
   * `sentences` 는 `message` 를 이룬 문장들 — 여러 문장을 이은 문구는 통째로는 번역표에 없어 문장마다 옮긴다. 응답에는 싣지 않는다.
   */
  constructor(conflictCause: ConflictCause | null, message: string, extra: ConflictExtra = {}, readonly sentences: readonly string[] = [message]) {
    const body: ConflictResponse = { ...(conflictCause === null ? {} : { conflictCause }), message, ...extra };
    super(body, HttpStatus.CONFLICT);
    this.conflict = body;
  }
}
