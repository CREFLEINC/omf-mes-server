import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

import { assertUpdated } from '../../common/optimistic-lock';
import { addDays } from '../../core/calendar/working-day';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { dateOf } from '../replenishment/replenishment-execution';
import { throwIfAny } from '../replenishment/replenishment-rules';
import { startErrors } from '../replenishment/replenishment-setting.service';
import { MaterialIssueReleaseRunner, ReleaseTally } from './material-issue-release.runner';

/** 계약 `MaterialIssueReleaseSettingUpdate` — 켤 때만 `start`. 설정 행이 아직 없는 공장은 `versionNo` 0 으로 보낸다. */
export interface MaterialIssueReleaseSettingUpdate {
  enabled: boolean;
  start?: 'NOW' | 'TOMORROW';
  versionNo: number;
}

type SettingView = Awaited<ReturnType<MaterialIssueReleaseSettingService['view']>>;

/**
 * 출고 요청 0시 자동 배포를 공장마다 켜고 끈다(사용자 결정 2026-12-10). 행이 없는 공장은 꺼짐이다.
 * `NOW` 는 오늘부터 켜고 밀린 대기 요청을 지금 배포한다 — 0시는 이미 지났으므로 「오늘부터」만으로는 다음 회차가 고른다.
 */
@Injectable()
export class MaterialIssueReleaseSettingService {
  private readonly serverEnabled: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: MaterialIssueReleaseRunner,
    config: ConfigService,
  ) {
    this.serverEnabled = config.get<string>('MATERIAL_ISSUE_RELEASE_ENABLED') === 'true';
  }

  async get(plantId: number): Promise<SettingView> {
    const plant = await plantOf(this.prisma, plantId);
    return this.view(this.prisma, BigInt(plantId), localDate(new Date(), plant.timezone_code));
  }

  /** 밀린 요청 배포는 건마다 자기 트랜잭션이다(러너와 같다) — 설정 저장이 충돌하면 배포하지 않도록 저장 뒤에 한다. */
  async update(
    tx: Prisma.TransactionClient,
    plantId: number,
    body: MaterialIssueReleaseSettingUpdate,
    appUserId: number,
  ): Promise<SettingView & { release: ReleaseTally | null }> {
    const plant = await plantOf(tx, plantId);
    throwIfAny(startErrors(body));
    const id = BigInt(plantId);
    const now = new Date();
    const today = localDate(now, plant.timezone_code);
    const autoFrom = body.start === undefined ? null : dateOf(body.start === 'NOW' ? today : addDays(today, 1));
    const columns = { auto_enabled: body.enabled, auto_from: autoFrom, changed_at: now, changed_by: appUserId };
    if (body.versionNo === 0) {
      assertUpdated((await tx.material_issue_release_setting.createMany({ data: [{ plant_id: id, ...columns }], skipDuplicates: true })).count);
    } else {
      assertUpdated(
        (
          await tx.material_issue_release_setting.updateMany({
            where: { plant_id: id, version_no: body.versionNo },
            data: { ...columns, version_no: { increment: 1 } },
          })
        ).count,
      );
    }
    const release = body.start === 'NOW' ? await this.runner.releaseNow(id, today, now, appUserId) : null;
    return { ...(await this.view(tx, id, today)), release };
  }

  private async view(db: Prisma.TransactionClient, plantId: bigint, today: string) {
    const [setting, overdueWaitingCount] = await Promise.all([
      db.material_issue_release_setting.findUnique({ where: { plant_id: plantId } }),
      // 러너가 고르는 것과 같은 범위 — 출발 창고의 공장 · 출고 작업일이 공장 오늘 이하.
      db.material_issue_request.count({ where: { status_code: 'WAITING', issue_work_date: { lte: dateOf(today) }, source_warehouse: { plant_id: plantId } } }),
    ]);
    const changedBy = setting?.changed_by ?? null;
    const user = changedBy === null ? null : await db.app_user.findUnique({ where: { app_user_id: changedBy }, select: { user_name: true } });
    return {
      plantId: Number(plantId),
      autoEnabled: setting?.auto_enabled ?? false,
      autoFrom: setting?.auto_from?.toISOString().slice(0, 10) ?? null,
      changedAt: setting?.changed_at.toISOString() ?? null,
      changedByName: user?.user_name ?? null,
      versionNo: setting?.version_no ?? 0,
      serverEnabled: this.serverEnabled,
      overdueWaitingCount,
    };
  }
}

async function plantOf(db: Prisma.TransactionClient, plantId: number) {
  const plant = await db.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
  if (plant === null) throw new NotFoundException('없는 공장입니다.');
  return plant;
}
