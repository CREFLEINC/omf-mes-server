import { HttpException } from '@nestjs/common';

import { ConflictException, ContractException, MessageLocale, translateMessage } from '../common/errors';

/** 여러 건 처리의 200 본문에 싣는 거절 — 오류 필터를 지나지 않으므로 여기서 언어를 맞춘다. */
export function bulkResultError(refusal: HttpException, locale: MessageLocale): { code: string; message: string } {
  if (refusal instanceof ConflictException) return { code: 'VERSION_CONFLICT', message: translateMessage(refusal.conflict.message, locale) };
  if (refusal instanceof ContractException) return { code: refusal.errors[0].code, message: translateMessage(refusal.errors[0].message, locale) };
  return { code: 'NOT_FOUND', message: translateMessage(refusal.message, locale) };
}
