import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";

import { lineAncestors, selectedCalendar } from "../../core/calendar/calendar-selection";
import { PrismaService } from "../../prisma/prisma.service";
import {
  DowntimeCalendarSlot,
  summarizePlannedDowntime,
} from "./downtime-summary-planned";
import type {
  SummaryEquipmentSource,
  SummaryPlantSource,
} from "./downtime-summary-source.types";

type CalendarRow = {
  equipment_id: bigint;
  calendar_date: string;
  calendar_active: boolean | null;
  day_type: string | null;
  shift_id: bigint | null;
  shift_valid: boolean | null;
  shift_start_us: string | null;
  shift_end_us: string | null;
  partial_valid: boolean | null;
  partial_start_us: string | null;
  partial_end_us: string | null;
  range_start_us: bigint;
  range_end_us: bigint;
};

type CalendarEquipment = Pick<
  SummaryEquipmentSource,
  "equipmentId" | "plantId" | "productionLineId"
>;

function instant(value: string | null): bigint | null {
  return value === null ? null : BigInt(value);
}

@Injectable()
export class DowntimeSummaryCalendarService {
  constructor(private readonly prisma: PrismaService) {}

  resolve(
    plants: readonly SummaryPlantSource[],
    equipment: readonly CalendarEquipment[],
    startedFrom: string,
    startedTo: string,
  ): Promise<bigint | null> {
    return this.prisma.$transaction(
      (tx) => this.resolveWithin(tx, plants, equipment, startedFrom, startedTo),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async resolveWithin(
    tx: Prisma.TransactionClient,
    plants: readonly SummaryPlantSource[],
    equipment: readonly CalendarEquipment[],
    startedFrom: string,
    startedTo: string,
  ): Promise<bigint | null> {
    if (!equipment.length) return 0n;
    return summarizePlannedDowntime(
      await this.slotsWithin(tx, plants, equipment, startedFrom, startedTo),
    );
  }

  /** 설비·날짜·교대마다 근무달력을 해석한 칸 — 대시보드 시간가동률이 계획 가동시간을 같은 해석으로 센다. 교대는 설비 공정에 쓰는 것만이다. */
  async slotsWithin(
    tx: Prisma.TransactionClient,
    plants: readonly SummaryPlantSource[],
    equipment: readonly CalendarEquipment[],
    startedFrom: string,
    startedTo: string,
  ): Promise<DowntimeCalendarSlot[]> {
    if (!equipment.length) return [];
    if (startedFrom > startedTo)
      throw new Error("Invalid planned downtime date range");
    const plantById = new Map(plants.map((plant) => [plant.plantId, plant]));
    const values = equipment.map((item) => {
      const plant = plantById.get(item.plantId);
      if (!plant) throw new Error("Missing planned downtime plant");
      return Prisma.sql`(${BigInt(item.equipmentId)}::bigint,
        ${BigInt(item.plantId)}::bigint,
        ${item.productionLineId === null ? null : BigInt(item.productionLineId)}::bigint,
        ${plant.timezone}::text,${plant.rangeStartUs}::bigint,
        ${plant.rangeEndUs}::bigint)`;
    });
    const rows = await tx.$queryRaw<CalendarRow[]>(Prisma.sql`
      WITH RECURSIVE scoped_equipment
        (equipment_id,plant_id,line_id,timezone,range_start_us,range_end_us) AS
        (VALUES ${Prisma.join(values)}),
      ${lineAncestors("scoped_equipment", "equipment_id")},
      -- 날짜(시각) generate_series 는 행 수를 1000 으로 어림해 설비 수만큼 곱한 비용이 JIT 를 켠다.
      -- 정수 열은 실제 일수로 어림한다. 날짜는 from-1 ~ to 그대로다.
      date_scope AS (
        SELECT source.*,dates.day AS calendar_date,
          dates.day < ${startedFrom}::date AS carryover
        FROM scoped_equipment source
        CROSS JOIN (SELECT ${startedFrom}::date-1+n AS day
          FROM generate_series(0,${startedTo}::date-${startedFrom}::date+1) n) dates
      )
      SELECT scope.equipment_id,to_char(scope.calendar_date,'YYYY-MM-DD') calendar_date,
        calendar.is_active AS calendar_active,day.day_type_code AS day_type,
        shift.shift_id,
        CASE WHEN shift.shift_id IS NULL THEN NULL
          WHEN shift.crosses_midnight THEN shift.end_time<=shift.start_time
          ELSE shift.end_time>shift.start_time END AS shift_valid,
        CASE WHEN shift.shift_id IS NULL THEN NULL ELSE
          (extract(epoch FROM ((scope.calendar_date+shift.start_time)
            AT TIME ZONE scope.timezone))*1000000)::bigint::text END shift_start_us,
        CASE WHEN shift.shift_id IS NULL THEN NULL ELSE
          (extract(epoch FROM ((scope.calendar_date+shift.end_time+
            CASE WHEN shift.crosses_midnight THEN INTERVAL '1 day'
              ELSE INTERVAL '0 day' END) AT TIME ZONE scope.timezone))
            *1000000)::bigint::text END shift_end_us,
        CASE WHEN day.day_type_code='PARTIAL' THEN
          day.work_start_time IS NOT NULL AND day.work_end_time IS NOT NULL
          AND day.work_end_time>day.work_start_time ELSE TRUE END partial_valid,
        CASE WHEN day.work_start_time IS NULL THEN NULL ELSE
          (extract(epoch FROM ((scope.calendar_date+day.work_start_time)
            AT TIME ZONE scope.timezone))*1000000)::bigint::text END partial_start_us,
        CASE WHEN day.work_end_time IS NULL THEN NULL ELSE
          (extract(epoch FROM ((scope.calendar_date+day.work_end_time)
            AT TIME ZONE scope.timezone))*1000000)::bigint::text END partial_end_us,
        scope.range_start_us,scope.range_end_us
      FROM date_scope scope
      ${selectedCalendar("equipment_id")}
      LEFT JOIN mdm.work_calendar calendar
        ON calendar.work_calendar_id=selected.work_calendar_id
      LEFT JOIN mdm.work_calendar_day day
        ON day.work_calendar_id=selected.work_calendar_id
        AND day.calendar_date=scope.calendar_date
      LEFT JOIN mdm.equipment equipment ON equipment.equipment_id=scope.equipment_id
      LEFT JOIN mdm.process process ON process.process_id=equipment.process_id
      LEFT JOIN mdm.shift shift ON shift.plant_id=scope.plant_id AND shift.is_active
        AND (NOT scope.carryover OR shift.crosses_midnight)
        -- 설비 공정에 쓰는 교대만 — 그 유형 교대가 있으면 그것만, 없으면 공통 교대. 공정 없는 설비는 전부(사용자 결정 2026-12-16).
        AND (process.process_type_code IS NULL
          OR shift.process_type_code=process.process_type_code
          OR (shift.process_type_code IS NULL AND NOT EXISTS (SELECT 1 FROM mdm.shift typed
            WHERE typed.plant_id=scope.plant_id AND typed.is_active AND typed.process_type_code=process.process_type_code)))
      WHERE NOT scope.carryover OR shift.shift_id IS NOT NULL
      ORDER BY scope.equipment_id,scope.calendar_date,shift.shift_id`);
    return rows.map((row) => this.slot(row));
  }

  private slot(row: CalendarRow): DowntimeCalendarSlot {
    return {
      equipmentId: row.equipment_id.toString(),
      calendarDate: row.calendar_date,
      calendarActive: row.calendar_active,
      dayType: row.day_type,
      shiftId: row.shift_id?.toString() ?? null,
      shiftValid: row.shift_valid,
      shiftStartUs: instant(row.shift_start_us),
      shiftEndUs: instant(row.shift_end_us),
      partialValid: row.partial_valid,
      partialStartUs: instant(row.partial_start_us),
      partialEndUs: instant(row.partial_end_us),
      rangeStartUs: row.range_start_us,
      rangeEndUs: row.range_end_us,
    };
  }
}
