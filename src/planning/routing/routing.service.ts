import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import {
  Editability,
  Referrer,
  assertNotBlank,
  countReferences,
  givenCode,
  optionalDate,
  toDateString,
} from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PrismaService } from '../../prisma/prisma.service';
import { localDate } from '../production-plan/plan-window';
import { REVISION_STATUS } from '../revision-status';
import { blankRoutingCode } from './auto-routing';
import { recordRoutingAudit, recordRoutingChange } from './routing-audit';

/**
 * `planning.routing` 을 FK 로 가리키는 자리 전부. 실측(`pg_constraint`)이고 e2e 가 대조한다.
 *
 * ⚠ 자기 공정 라인(`routing_operation`)도 센다. 창고가 자기 로케이션을 세는 것과 같은
 * 규칙이다 — 잠금이 묻는 것은 「이 Rev 를 가리키는 곳이 있는가」이지 「남이 가리키는가」가
 * 아니다. 그래서 라인을 한 줄이라도 저장한 Rev 는 코드가 잠긴다. 코드는 Rev 를 여는
 * 순간(라인 없음) 고치는 값이다.
 */
export const ROUTING_REFERRERS: readonly Referrer[] = [
  ['planning.production_plan', 'routing_id'],
  ['planning.routing_operation', 'routing_id'],
  ['quality.inspection_plan', 'routing_id'],
];

/** 계약 `Routing` 과 동형. 필드는 `x-source-column` 을 그대로 따른다. */
interface RoutingView {
  routingId: number;
  itemId: number;
  routingCode: string;
  routingVersion: number;
  statusCode: string;
  /** ⛔ 없으면 «필드를 안 싣는다» — 계약 타입이 nullable 이 아니다(단말 `locationId` 와 같다). */
  effectiveFrom?: string;
  effectiveTo: string | null;
  isDefault: boolean;
  confirmedAt: string | null;
}

export interface RoutingCreate {
  itemId: number;
  /** 비우면 서버가 `blankRoutingCode` 로 매긴다. */
  routingCode?: string | null;
  effectiveFrom?: string;
  effectiveTo?: string | null;
}

export interface RoutingUpdate {
  routingCode: string;
  effectiveFrom?: string;
  effectiveTo?: string | null;
}

export interface RoutingQuery {
  itemId?: number;
  /** 품목 목록 화면이 품목마다 따로 묻지 않게(사용자 결정 2026-12-26). */
  itemIds?: number[];
  usableOnly?: boolean;
}

type RoutingRow = Prisma.routingGetPayload<object>;

export interface RoutingResult {
  routing: RoutingView;
  editability: Editability;
  versionNo: number;
}

@Injectable()
export class RoutingService {
  constructor(private readonly prisma: PrismaService) {}

  /** 「Rev 목록은 품목당 소수라 페이지네이션을 두지 않는다」(계약). 최신이 위다. */
  async list(query: RoutingQuery): Promise<RoutingView[]> {
    if (query.itemId === undefined && query.itemIds === undefined) {
      throw one(field('itemId', ERROR_CODE.REQUIRED, '품목을 고르세요.'));
    }
    const rows = await this.prisma.routing.findMany({
      where: { item_id: { in: query.itemIds ?? [query.itemId as number] }, ...(query.usableOnly ? usableWhere() : {}) },
      orderBy: [{ item_id: 'asc' }, { routing_version: 'desc' }],
    });
    return rows.map(view);
  }

  async get(routingId: number): Promise<RoutingResult> {
    const row = await this.prisma.routing.findUnique({ where: { routing_id: routingId } });
    if (!row) throw new NotFoundException('없는 Routing 입니다.');

    const referenceCount = await countReferences(this.prisma, ROUTING_REFERRERS, row.routing_id);
    return {
      routing: view(row),
      editability: {
        codeEditable: referenceCount === 0,
        reason: referenceCount === 0 ? 'EDITABLE' : 'REFERENCED',
        referenceCount,
      },
      versionNo: row.version_no,
    };
  }

  /**
   * 「품목에 아직 Routing 이 하나도 없을 때만 쓴다 — routingVersion 을 항상 1로,
   * statusCode 를 항상 작성중으로 채운다」(계약). 두 번째 이후 Rev 는 `:new-revision` 이다.
   */
  async create(input: RoutingCreate, actorId?: number | null): Promise<RoutingView> {
    assertDates(input.effectiveFrom, input.effectiveTo);
    const itemCode = await this.assertItem(input.itemId);

    const existing = await this.prisma.routing.findFirst({
      where: { item_id: input.itemId },
      select: { routing_id: true },
    });
    if (existing) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        {
          scope: 'field',
          field: 'itemId',
          code: ERROR_CODE.UNIQUE_VIOLATION,
          uniqueScope: ['itemId'],
          message: '이 품목에는 이미 Routing 이 있습니다. 신규 Rev 는 최신 확정 Rev 에서 발행합니다.',
        },
      ]);
    }

    return view(
      await this.prisma.$transaction(async (tx) => {
        const created = await tx.routing.create({
          data: {
            item_id: input.itemId,
            routing_code: givenCode(input.routingCode) ?? blankRoutingCode(itemCode),
            routing_version: 1,
            status_code: REVISION_STATUS.DRAFT,
            ...optionalDate('effective_from', input.effectiveFrom),
            ...optionalDate('effective_to', input.effectiveTo),
          },
        });
        await recordRoutingAudit(tx, {
          routingId: created.routing_id,
          eventTypeCode: 'CREATE',
          actorId,
          after: {
            routingCode: created.routing_code,
            routingVersion: created.routing_version,
            statusCode: created.status_code,
          },
        });
        return created;
      }),
    );
  }

  /** 「상태=작성중일 때만 허용한다 — 확정 Rev 는 in-place 수정을 금지한다」(결정 07). */
  async update(
    routingId: number,
    version: number,
    input: RoutingUpdate,
    actorId?: number | null,
  ): Promise<RoutingResult> {
    assertNotBlank([['routingCode', input.routingCode]]);
    assertDates(input.effectiveFrom, input.effectiveTo);
    await this.assertDraft(routingId, '수정');

    const updated = await this.prisma.$transaction(async (tx) => {
      const before = await tx.routing.findUnique({ where: { routing_id: routingId } });
      const result = await tx.routing.updateMany({
        // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
        where: { routing_id: routingId, version_no: version },
        data: {
          routing_code: input.routingCode,
          ...optionalDate('effective_from', input.effectiveFrom),
          ...optionalDate('effective_to', input.effectiveTo),
          version_no: { increment: 1 },
        },
      });
      if (result.count > 0 && before) {
        const after = await tx.routing.findUnique({ where: { routing_id: routingId } });
        if (after) {
          await recordRoutingChange(tx, routingId, actorId, headerFields(before), headerFields(after));
        }
      }
      return result;
    });
    await this.assertExists(routingId, updated.count);
    return this.get(routingId);
  }

  /**
   * 「유효 기간이 겹치는 Rev 가 둘일 때 이 값으로 어느 것을 쓸지 정한다」(계약).
   *
   * ⛔ 한 트랜잭션에서 같은 품목의 기존 기본을 내리고 이것을 올린다. 순서를 뒤집으면
   * `uq_routing_default(item_id) WHERE is_default` 가 중간 상태에서 깨진다.
   */
  async setDefault(routingId: number, actorId?: number | null): Promise<RoutingResult> {
    const row = await this.prisma.routing.findUnique({
      where: { routing_id: routingId },
      select: { item_id: true, is_default: true },
    });
    if (!row) throw new NotFoundException('없는 Routing 입니다.');

    await this.prisma.$transaction(async (tx) => {
      const previous = await tx.routing.findMany({
        where: { item_id: row.item_id, is_default: true, routing_id: { not: routingId } },
        select: { routing_id: true },
      });
      await tx.routing.updateMany({
        where: { item_id: row.item_id, is_default: true, routing_id: { not: routingId } },
        data: { is_default: false, version_no: { increment: 1 } },
      });
      await tx.routing.update({
        where: { routing_id: routingId },
        data: { is_default: true, version_no: { increment: 1 } },
      });
      // 해제된 이전 기본도 이력에 남긴다 — 사용자가 고르지 않은 줄이 함께 바뀐다.
      for (const prior of previous) {
        await recordRoutingChange(tx, prior.routing_id, actorId, { isDefault: true }, { isDefault: false });
      }
      await recordRoutingChange(tx, routingId, actorId, { isDefault: row.is_default }, { isDefault: true });
    });

    return this.get(routingId);
  }

  /** 있으면 품목 코드를 돌려준다 — 코드를 비운 등록이 쓴다. */
  private async assertItem(itemId: number): Promise<string> {
    const item = await this.prisma.item.findUnique({
      where: { item_id: itemId },
      select: { item_code: true },
    });
    if (item) return item.item_code;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      { scope: 'field', field: 'itemId', code: ERROR_CODE.INVALID, message: '없는 품목입니다.' },
    ]);
  }

  /**
   * ⛔ 「상태≠작성중이면 400(`STATE_LOCKED`)」 — 409 가 아니다. 재로드해도 풀리지 않는
   * 잠금이라 저장 충돌과 갈라야 한다(공유계약 `G-1`).
   */
  private async assertDraft(routingId: number, action: string): Promise<void> {
    const row = await this.prisma.routing.findUnique({
      where: { routing_id: routingId },
      select: { status_code: true },
    });
    if (!row) throw new NotFoundException('없는 Routing 입니다.');
    if (row.status_code === REVISION_STATUS.DRAFT) return;

    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'screen',
        code: ERROR_CODE.STATE_LOCKED,
        message: `확정되었거나 폐기된 Rev 는 ${action}할 수 없습니다. 신규 Rev 를 발행하세요.`,
      },
    ]);
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(routingId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.routing.findUnique({
      where: { routing_id: routingId },
      select: { routing_id: true },
    });
    if (!exists) throw new NotFoundException('없는 Routing 입니다.');
    assertUpdated(0);
  }
}

/**
 * 생산계획이 W/O 를 전개할 Routing — 목록의 `usableOnly` 와 같은 조건에 ERP W/O 품목의 것이어야 한다.
 * 작성중 Rev 로 계획을 확정하면 고칠 수 있는 공정이 그대로 W/O 가 된다.
 */
export async function assertPlannableRouting(
  prisma: Pick<Prisma.TransactionClient, 'routing' | 'plant'>,
  routingId: number | bigint,
  itemId: bigint,
  plantId: bigint,
): Promise<void> {
  const usable = await prisma.routing.count({
    where: { routing_id: BigInt(routingId), item_id: itemId, ...usableWhere(await plantToday(prisma, plantId)) },
  });
  if (usable > 0) return;
  throw one(field('routingId', ERROR_CODE.INVALID, '확정되고 유효 기간 안인 이 품목의 Routing 만 쓸 수 있습니다.'));
}

/** 공장을 모르는 조회의 「오늘」 시간대 — 현장이 하노이 한 곳이다(대시보드 `DEFAULT_TIMEZONE` 과 같다). */
const SITE_TIMEZONE = 'Asia/Ho_Chi_Minh';

/** 그 공장의 오늘(`YYYY-MM-DD`) — `plant.timezone_code` 로 푼다(CLAUDE.md). */
export async function plantToday(prisma: Pick<Prisma.TransactionClient, 'plant'>, plantId: bigint, now: Date = new Date()): Promise<string> {
  const plant = await prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
  return localDate(now, plant.timezone_code);
}

/** 공장을 모를 때의 오늘(`YYYY-MM-DD`) — 현장 시간대로 푼다. */
export function siteToday(now: Date = new Date()): string {
  return localDate(now, SITE_TIMEZONE);
}

/**
 * 「지금 새 작업지시에 걸 수 있는 개정만 낸다. **판정은 서버가 한다**」(계약).
 * 확정 상태이고 유효 기간 안이다. 비어 있는 끝은 제한이 없다는 뜻이다.
 *
 * 「오늘」은 현지 날짜(`YYYY-MM-DD`)다. 공장을 아는 호출(계획 생성·확정·자동 계획)은 `plantToday` 를
 * 넘기고, 공장을 모르는 조회(Routing 후보 목록 등)는 현장 시간대의 오늘을 쓴다. UTC 날짜로 읽으면
 * 현지 00:00~07:00 에 하루 이르다(omf-all-around#218).
 */
export function usableWhere(localToday: string = siteToday()): Prisma.routingWhereInput {
  // DATE 칸은 그 날짜의 UTC 자정으로 온다 — 현지 날짜 문자열을 같은 모양으로 맞춘다.
  const today = new Date(localToday);
  return {
    status_code: REVISION_STATUS.CONFIRMED,
    AND: [
      { OR: [{ effective_from: null }, { effective_from: { lte: today } }] },
      { OR: [{ effective_to: null }, { effective_to: { gte: today } }] },
    ],
  };
}

/** `ck_routing_dates` — 둘 다 있을 때만 본다. 「시작 없이 종료만」은 «~까지»라 뜻이 있다. */
function assertDates(from: string | undefined, to: string | null | undefined): void {
  if (from === undefined || to === undefined || to === null) return;
  if (to >= from) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    {
      scope: 'field',
      field: 'effectiveTo',
      code: ERROR_CODE.PAIR,
      message: '유효 종료일은 시작일보다 앞설 수 없습니다.',
    },
  ]);
}

/** 헤더 수정 이력이 견주는 칸 — 계약 이름. */
function headerFields(row: RoutingRow): Record<string, unknown> {
  return {
    routingCode: row.routing_code,
    effectiveFrom: toDateString(row.effective_from),
    effectiveTo: toDateString(row.effective_to),
  };
}

function view(row: RoutingRow): RoutingView {
  return {
    routingId: Number(row.routing_id),
    itemId: Number(row.item_id),
    routingCode: row.routing_code,
    routingVersion: row.routing_version,
    statusCode: row.status_code,
    ...(row.effective_from === null ? {} : { effectiveFrom: toDateString(row.effective_from) ?? '' }),
    effectiveTo: toDateString(row.effective_to),
    isDefault: row.is_default,
    confirmedAt: row.confirmed_at === null ? null : row.confirmed_at.toISOString(),
  };
}
