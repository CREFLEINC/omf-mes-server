import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE } from '../../../common/errors';
import type { MaterialReturnActor } from '../../terminal-access/terminal-material-return-scope';
import { ADJUSTMENT_KIND, ADJUSTMENT_MESSAGES, AdjustmentKind } from './close-adjustment-rules';
import { FINAL_PERMISSION } from './close-adjustment.constants';

/** 단말(POP 반납 처리) 또는 관리웹 계정 — 계정은 권한 목록을 함께 든다(현장 반납 화면 권한만 있으면 현장 반납만). */
export type CloseAdjustmentActor = MaterialReturnActor & { permissions?: readonly string[] };

/**
 * 현장 POP 은 현장 반납 · 넘김 · 폐기 · 남은 생산 LOT 되돌림만(폐기는 사유 코드로 · 사용자 결정 2026-12-12), 현장 반납 화면 권한만 있는 계정은 현장 반납 · 되돌림만(FR-026 · contracts §3).
 * 최종 마감 권한은 전부. 되돌림은 현장 반납과 같은 범위다 — POP 「남은 자재」 단계·반납 처리에서 작업자가 한다(사용자 결정 2026-12-12).
 * 이관 예정 확정(`transfer-plans:settle`)도 넘김과 같은 사람이 부른다.
 */
export function assertKindAllowed(kind: AdjustmentKind, actor: CloseAdjustmentActor): void {
  if (kind === ADJUSTMENT_KIND.FIELD_RETURN || kind === ADJUSTMENT_KIND.PRODUCTION_LOT_RETURN) return;
  if ((kind === ADJUSTMENT_KIND.TRANSFER || kind === ADJUSTMENT_KIND.SCRAP) && actor.terminalAudit !== undefined) return;
  if (actor.terminalAudit === undefined && (actor.permissions ?? []).includes(FINAL_PERMISSION)) return;
  const message = actor.terminalAudit === undefined ? '자재 사용 확정 권한(W-02-05-FINAL)이 없습니다.' : ADJUSTMENT_MESSAGES.TERMINAL_KIND;
  throw new ContractException(HttpStatus.FORBIDDEN, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message }]);
}
