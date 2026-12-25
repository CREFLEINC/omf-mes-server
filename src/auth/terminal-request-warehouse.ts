import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE, field, one } from '../common/errors';
import type { TerminalContext } from './terminal-context';

/** 단말이 이번 요청의 작업 창고를 고르는 헤더(사용자 결정 2026-12-25). 없으면 기본 창고다. */
const WAREHOUSE_HEADER = 'X-Warehouse-Id';

/**
 * ⛔ 새 객체를 돌려준다 — 받은 것은 토큰마다 30초 기억하는 객체라, 고쳐 쓰면 창고를 바꾼 다음 요청이 앞 창고로 처리된다.
 */
export function withRequestWarehouse(terminal: TerminalContext, header: string | string[] | undefined): TerminalContext {
  if (header === undefined) return terminal;
  const raw = String(header).trim();
  // 비었거나 틀린 값을 기본 창고로 넘기지 않는다 — 작업자가 고른 것과 다른 창고에 쓰게 된다.
  if (!/^[1-9]\d*$/.test(raw)) {
    throw one(field(WAREHOUSE_HEADER, ERROR_CODE.INVALID, '작업 창고 번호(X-Warehouse-Id)가 올바르지 않습니다. 작업 창고를 다시 고르세요.'));
  }
  const warehouseId = BigInt(raw);
  if (!terminal.assignedWarehouseIds?.includes(warehouseId)) {
    throw new ContractException(HttpStatus.FORBIDDEN, [{
      scope: 'screen', code: ERROR_CODE.TERMINAL_WAREHOUSE_NOT_ASSIGNED,
      message: '이 기기에 지정되지 않은 창고입니다. 작업 창고를 다시 고르세요.',
    }]);
  }
  return { ...terminal, warehouseId };
}
