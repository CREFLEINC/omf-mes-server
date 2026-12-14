import { Prisma } from '@prisma/client';

import { CustomsClearances } from '../../integration/erp/customs-clearance';
import { PrismaService } from '../../prisma/prisma.service';
import { askCustoms, assertCustomsFilled } from './inbound-lot-customs';

/** 손대면 실패하는 DB — 「묻지도 막지도 않는다」를 본다. */
const untouchable = new Proxy({}, { get: () => { throw new Error('DB 를 읽으면 안 된다'); } });

describe('입하 LOT 최종 마감의 통관번호 확인', () => {
  it('ERP 통관번호 함수가 설정되지 않은 서버는 묻지 않고 막지도 않는다', async () => {
    const disabled = new CustomsClearances(untouchable as PrismaService, null);

    const precheck = await askCustoms(untouchable as PrismaService, disabled, 1n);

    expect(precheck).toBeNull();
    await expect(assertCustomsFilled(untouchable as Prisma.TransactionClient, 1n, precheck)).resolves.toBeUndefined();
  });
});
