import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE, MessageLocale } from '../common/errors';
import { OPERATION_PERMISSIONS } from '../common/permissions/operation-permissions';
import { PERMISSIONS } from '../common/permissions/permissions';
import type { TerminalType } from './terminal-access';
import { SCREEN_NAME_VI } from './terminal-screen-names-vi';

/**
 * 화면 코드 머리가 단말 유형을 말한다 — `P-` 는 POP, `M-` 는 PDA 화면이다(권한 목록 · 화면 코드 = 권한 코드).
 * TRACKING_SYSTEM 은 사람이 쓰는 화면이 없다.
 */
const SCREEN_PREFIX: Readonly<Partial<Record<TerminalType, string>>> = { POP: 'P-', MOBILE: 'M-' };
const NAME_OF = new Map(PERMISSIONS.map((permission) => [permission.code, permission.name]));

/**
 * 문장 틀 — 언어마다 하나. 단말 · 화면 이름을 끼워 만들어 응답 필터의 번역 표로 옮길 수 없어, 요청 언어의 틀로 바로 만든다.
 */
interface Wording {
  type: Readonly<Record<TerminalType, string>>;
  /** 그 단말의 그 화면. */
  at(type: string, screen: string): string;
  where(types: readonly string[]): string;
  doAt(place: string): string;
  doOn(where: string): string;
  onlyOn(where: string, actual: string, action: string): string;
}

const WORDING: Readonly<Record<MessageLocale, Wording>> = {
  ko: {
    type: { POP: 'POP 단말', MOBILE: 'PDA(모바일 단말)', TRACKING_SYSTEM: '추적 시스템 연동' },
    at: (type, screen) => `${type} ${NAME_OF.get(screen) ?? ''}(${screen})`,
    where: (types) => types.join('·'),
    doAt: (place) => `${place}에서 하세요.`,
    doOn: (where) => `${where}에서 하세요.`,
    onlyOn: (where, actual, action) => `이 기능은 ${where}에서만 쓸 수 있습니다(지금 단말: ${actual}) — ${action}`,
  },
  vi: {
    type: { POP: 'máy POP', MOBILE: 'máy quét (PDA)', TRACKING_SYSTEM: 'liên kết hệ thống truy xuất' },
    at: (type, screen) =>
      (Object.hasOwn(SCREEN_NAME_VI, screen) ? `«${SCREEN_NAME_VI[screen]}» (${screen})` : `màn hình ${screen}`) + ` trên ${type}`,
    where: (types) => types.join(' hoặc '),
    doAt: (place) => `Hãy thực hiện ở ${place}.`,
    doOn: (where) => `Hãy thực hiện trên ${where}.`,
    onlyOn: (where, actual, action) => `Chức năng này chỉ dùng được trên ${where}. Máy hiện tại là ${actual}. ${action}`,
  },
};

function isScreenOf(type: TerminalType, code: string): boolean {
  const prefix = SCREEN_PREFIX[type];
  return prefix !== undefined && code.startsWith(prefix);
}

function denied(message: string): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message }]);
}

/**
 * 단말 토큰은 맞는데 그 유형이 이 경로를 쓸 수 없을 때 — 「로그인이 필요합니다」는 원인을 틀리게 알려 화면이 재로그인을 권한다.
 * 그 경로를 부르는 맞는 단말의 화면을 권한 표(오퍼레이션 → 화면 코드 → 이름)에서 찾아 조치로 싣는다. 상태는 401 그대로다.
 */
export function wrongTerminalType(key: string, allowed: readonly TerminalType[], actual: string, locale: MessageLocale): ContractException {
  const say = WORDING[locale];
  const where = say.where(allowed.map((type) => say.type[type]));
  const screen = (OPERATION_PERMISSIONS[key] ?? []).find((code) => allowed.some((type) => isScreenOf(type, code)));
  const actualLabel = say.type[actual as TerminalType] ?? actual;
  const action = screen === undefined
    ? say.doOn(where)
    : say.doAt(say.at(say.type[allowed.find((type) => isScreenOf(type, screen)) as TerminalType], screen));
  return denied(say.onlyOn(where, actualLabel, action));
}
