import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { maintenanceDateRange } from '../../maintenance/maintenance-calendar';
import { PrismaService } from '../../prisma/prisma.service';
import { notificationView } from '../notification/notification-view';
import { DashboardAvailabilityService, DashboardPlant } from './dashboard-availability.service';
import { DashboardEquipmentService } from './dashboard-equipment.service';
import { DashboardQualityService } from './dashboard-quality.service';
import { DashboardRange, DashboardRangeQuery, previousRange } from './dashboard-range';
import { readItemGroupRows } from './dashboard-item-group';
import { SharedResult } from './dashboard-shared-result';
import { LEAF_RESULT, dashboardPlant, dashboardScope, localToday } from './dashboard-scope';
import { DashboardShipmentService } from './dashboard-shipment.service';
import {
  DailyProduction,
  DashboardCard,
  DashboardSummary,
  PerformanceFigures,
  availabilityCard,
  itemGroupProduction,
  oeeCard,
  performanceCard,
  productionCards,
  productionSection,
  productionTrend,
} from './dashboard-view';

export interface DashboardSummaryQuery extends DashboardRangeQuery {
  plantId?: number;
}

const ALERT_LIMIT = 5;

interface DailyRow {
  day: string;
  group_code: string | null;
  group_name: string | null;
  total_qty: string;
  good_qty: string;
  ng_qty: string;
  hold_qty: string;
  rework_good_qty: string;
}

interface PerformanceRow {
  included: number;
  excluded: number;
  ideal_sec: string;
}

type Scope = Awaited<ReturnType<typeof dashboardScope>>;
type Figures = Awaited<ReturnType<DashboardSummaryService['figures']>>;

/** 답을 정하는 것 전부 — 공장·시간대, 기간, 공장을 골랐는지, 공장마다의 「오늘」(설비 현황). */
function sharedKey({ plantRows, range }: Scope, query: DashboardSummaryQuery, now: Date): string {
  const plants = plantRows.map((row) => [String(row.plant_id), row.timezone_code, localToday(now, row.timezone_code)]);
  return JSON.stringify([plants, range.from, range.to, query.plantId ?? null]);
}

@Injectable()
export class DashboardSummaryService {
  private readonly shared = new SharedResult<Figures>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: DashboardAvailabilityService,
    private readonly equipment: DashboardEquipmentService,
    private readonly shipments: DashboardShipmentService,
    private readonly quality: DashboardQualityService,
  ) {}

  /**
   * 공장 범위와 알림은 사람마다 매번 읽고, 나머지 집계는 같은 공장·기간끼리 잠시 함께 쓴다.
   * ⛔ 집계는 앞 트랜잭션이 «끝난 뒤» 기다린다 — 안에서 기다리면 DB 연결을 쥔 채 또 하나를 기다린다.
   */
  async read(actorUserId: number, query: DashboardSummaryQuery): Promise<DashboardSummary> {
    const now = new Date();
    const { scope, alarms } = await this.prisma.$transaction(
      async (tx) => ({
        scope: await dashboardScope(tx, query, now, actorUserId),
        alarms: await this.alarms(tx, actorUserId),
      }),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const { cards, ...figures } = await this.shared.get(sharedKey(scope, query, now), () => this.figures(scope, query, now));
    return omitEmpty({ ...figures, cards: [...cards, alarms.card], alerts: alarms.alerts });
  }

  private figures(scope: Scope, query: DashboardSummaryQuery, now: Date) {
    const asOf = now.toISOString();
    const { plantRows, range, period, plants } = scope;
    return this.prisma.$transaction(
      async (tx) => {
        const byDay = await this.dailyProduction(tx, plants, {
          from: [previousRange(range).from, period.chartDays[0]].sort()[0],
          to: range.to,
        });
        const [productionCard, yieldCard] = productionCards(byDay, range);
        const availability = await this.availability.figures(tx, plants, range, now.getTime());
        const availabilityRate = availabilityCard(availability);
        const performanceRate = performanceCard(await this.performance(tx, plants), availability);
        const todayPlants = plantRows.map((row) => {
          const date = localToday(now, row.timezone_code);
          return dashboardPlant(row.plant_id, row.timezone_code, { from: date, to: date }, now.getTime());
        });
        const equipment = await this.equipment.read(tx, todayPlants, now.getTime());

        return {
          baseDate: range.to,
          dateFrom: range.from,
          dateTo: range.to,
          plantId: query.plantId,
          cards: [
            productionCard,
            yieldCard,
            availabilityRate,
            performanceRate,
            oeeCard([availabilityRate, performanceRate, yieldCard]),
          ],
          asOf,
          trend: productionTrend(byDay, period.chartDays, asOf),
          production: {
            ...productionSection(byDay, range),
            byItemGroup: itemGroupProduction(await readItemGroupRows(tx, plants, range)),
          },
          equipment,
          shipment: await this.shipments.read(tx, plants, range, query.plantId !== undefined),
          quality: await this.quality.read(tx, plants, period),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * 일자 = 실적 발생 시각의 공장 현지 달력 날짜(자정 기준 — 야간조 경계는 설계 미정).
   * 재작업 W/O 실적은 총생산에 넣지 않고 그 양품만 그날 NG→양품으로 옮긴다(#116 결정).
   * 제품군까지 나눠 한 번에 읽는다 — 추이의 제품군별 수량이 그날 총생산과 어긋날 수 없다.
   */
  private async dailyProduction(
    tx: Prisma.TransactionClient,
    plants: readonly DashboardPlant[],
    days: DashboardRange,
  ): Promise<Map<string, DailyProduction>> {
    const byDay = new Map<string, DailyProduction>();
    for (const plant of plants) {
      const range = maintenanceDateRange(days.from, days.to, plant.timezone);
      const rows = await tx.$queryRaw<DailyRow[]>(Prisma.sql`
        SELECT to_char((pr.occurred_at AT TIME ZONE ${plant.timezone})::date, 'YYYY-MM-DD') AS day,
          i.erp_item_group_code AS group_code, MAX(i.erp_item_group_name) AS group_name,
          COALESCE(SUM(pr.good_qty + pr.defect_qty + pr.hold_qty + pr.scrap_qty + pr.rework_qty)
            FILTER (WHERE wo.work_order_type_code <> 'REWORK'), 0)::text AS total_qty,
          COALESCE(SUM(pr.good_qty) FILTER (WHERE wo.work_order_type_code <> 'REWORK'), 0)::text AS good_qty,
          COALESCE(SUM(pr.defect_qty + pr.scrap_qty + pr.rework_qty)
            FILTER (WHERE wo.work_order_type_code <> 'REWORK'), 0)::text AS ng_qty,
          COALESCE(SUM(pr.hold_qty) FILTER (WHERE wo.work_order_type_code <> 'REWORK'), 0)::text AS hold_qty,
          COALESCE(SUM(pr.good_qty) FILTER (WHERE wo.work_order_type_code = 'REWORK'), 0)::text AS rework_good_qty
        FROM production.production_result pr
        JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
        JOIN mdm.production_line l ON l.production_line_id = wo.production_line_id
        JOIN mdm.item i ON i.item_id = wo.item_id
        WHERE l.plant_id = ${plant.plantId}
          AND pr.occurred_at >= ${range.gte} AND pr.occurred_at < ${range.lt}
          AND ${LEAF_RESULT}
        GROUP BY 1, i.erp_item_group_code`);
      for (const row of rows) {
        const before = byDay.get(row.day);
        const totalQty = Number(row.total_qty);
        const goodQty = Number(row.good_qty);
        const ngQty = Number(row.ng_qty);
        const reworkGoodQty = Number(row.rework_good_qty);
        byDay.set(row.day, {
          day: row.day,
          totalQty: (before?.totalQty ?? 0) + totalQty,
          goodQty: (before?.goodQty ?? 0) + goodQty,
          ngQty: (before?.ngQty ?? 0) + ngQty,
          holdQty: (before?.holdQty ?? 0) + Number(row.hold_qty),
          reworkGoodQty: (before?.reworkGoodQty ?? 0) + reworkGoodQty,
          itemGroups: [
            ...(before?.itemGroups ?? []),
            { code: row.group_code, name: row.group_name, totalQty, goodQty: goodQty + reworkGoodQty, ngQty },
          ],
        });
      }
    }
    return byDay;
  }

  /**
   * Σ(표준 C/T × 생산수량 ÷ 캐비티수) — C/T 는 1 shot 기준, 금형이 없으면 캐비티 1.
   * 분모(실제 가동시간)와 같은 구간(`measured`)의 실적만 센다 — 집계 시각 뒤의 실적은 넣지 않는다.
   * ⚠ 총생산과 달리 재작업 W/O 실적도 넣는다 — 분모(실제 가동시간)에 재작업 세션 시간이 들어가므로
   *   그 시간에 만든 수량도 분자에 있어야 설비 속도가 된다(#118 결정).
   * 분모가 설비 있는 세션만 세므로 설비 없는 실적도 뺀다.
   */
  private async performance(
    tx: Prisma.TransactionClient,
    plants: readonly DashboardPlant[],
  ): Promise<PerformanceFigures> {
    let idealSec = 0;
    let includedResultCount = 0;
    let excludedResultCount = 0;
    for (const plant of plants) {
      const [row] = await tx.$queryRaw<PerformanceRow[]>(Prisma.sql`
        SELECT COUNT(*) FILTER (WHERE measurable)::int AS included,
          COUNT(*) FILTER (WHERE NOT measurable)::int AS excluded,
          COALESCE(SUM(cycle_sec * qty / cavity) FILTER (WHERE measurable), 0)::text AS ideal_sec
        FROM (
          SELECT ro.standard_cycle_time_sec AS cycle_sec,
            pr.good_qty + pr.defect_qty + pr.hold_qty + pr.scrap_qty + pr.rework_qty AS qty,
            -- 사용 캐비티(사용자 2026-12-02) — 실적에 남긴 그때 값, 없으면(이 칸 전 실적) 금형의 지금 사용 캐비티.
            COALESCE(pr.mold_active_cavity_count, m.active_cavity_count, NULLIF(m.cavity_count, 0), 1) AS cavity,
            (ro.standard_cycle_time_sec > 0 AND pr.equipment_id IS NOT NULL) IS TRUE AS measurable
          FROM production.production_result pr
          JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
          JOIN mdm.production_line l ON l.production_line_id = wo.production_line_id
          JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
          LEFT JOIN mdm.mold m ON m.mold_id = pr.mold_id
          WHERE l.plant_id = ${plant.plantId}
            AND pr.occurred_at >= ${new Date(plant.measured.start)} AND pr.occurred_at < ${new Date(plant.measured.end)}
            AND ${LEAF_RESULT}
        ) result`);
      idealSec += Number(row.ideal_sec);
      includedResultCount += row.included;
      excludedResultCount += row.excluded;
    }
    return { idealSec, includedResultCount, excludedResultCount };
  }

  /** 미처리 알람 = 로그인 사용자의 안 읽은 알림(`unread-count` 와 같은 값). 알림에는 공장 칸이 없다. */
  private async alarms(tx: Prisma.TransactionClient, actorUserId: number) {
    const where = { recipient_user_id: actorUserId, read_at: null };
    const [count, rows] = await Promise.all([
      tx.notification.count({ where }),
      tx.notification.findMany({
        where,
        include: { notification_event: true },
        orderBy: [{ notification_event: { occurred_at: 'desc' } }, { notification_id: 'desc' }],
        take: ALERT_LIMIT,
      }),
    ]);
    const card: DashboardCard = {
      cardCode: 'UNHANDLED_ALARM',
      label: '미처리 알림',
      value: count,
      unit: '건',
      note: '내가 읽지 않은 알림 기준입니다 — 공장 조건은 적용되지 않습니다.',
      valueStatusCode: 'AVAILABLE',
    };
    return { card, alerts: rows.map(notificationView) };
  }
}
