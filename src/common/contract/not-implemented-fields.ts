import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE, field } from '../errors';

/**
 * 계약에는 있고 서버가 아직 쓰지 않는 요청 칸을 거절한다. 그냥 두면 「일부만 적치」가 전량 적치로 저장된다.
 * 칸을 구현하는 PR 이 그 자리의 호출을 지운다(omf-mes-client#3200).
 */
export function refuseNotImplementedFields(values: object, names: readonly string[], at = ''): void {
  const sent = names.filter((name) => (values as Record<string, unknown>)[name] !== undefined);
  if (sent.length === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST,
    sent.map((name) => field(`${at}${name}`, ERROR_CODE.INVALID, '아직 받지 않는 값입니다. 서버를 업데이트한 뒤 쓸 수 있습니다.')));
}
