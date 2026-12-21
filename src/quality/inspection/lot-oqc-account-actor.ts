import { Injectable } from '@nestjs/common';

import type { Session } from '../../auth/session.types';
import { ERROR_CODE, field, one } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { assertPlantInScope } from '../plant-scope';
import { resolveInspector } from './inspection-result-write-rules';
import type { LotOqcActor } from './lot-oqc-write.service';

/**
 * 관리웹 계정이 생산 LOT 의 OQC 를 판정할 때의 주체(사용자 결정 2026-12-21). 공장은 LOT 의 공장이고 계정 데이터 범위 안이어야 한다.
 * 검사자는 계정에 지정된 작업자다 — 다른 검사 결과 저장과 같은 규칙(`resolveInspector`).
 */
@Injectable()
export class LotOqcAccountActor {
  constructor(private readonly prisma: PrismaService) {}

  async actorOf(lotId: number, session: Session, workerNo: string | undefined): Promise<LotOqcActor> {
    const lot = await this.prisma.lot.findUnique({ where: { lot_id: BigInt(lotId) }, select: { plant_id: true } });
    if (lot === null) throw one(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    await assertPlantInScope(this.prisma, lot.plant_id, session.scopes);
    const workerId = await resolveInspector(this.prisma, {
      workerNo, idempotencyKey: '', version: undefined, appUserId: session.userId, terminalId: null,
    });
    return { plantId: lot.plant_id, workerId, appUserId: session.userId };
  }
}
