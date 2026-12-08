import { Prisma } from '@prisma/client';

/**
 * 투입 취소(omf-all-around#479) — 원 투입은 값을 그대로 두고 상태만 `CANCELLED`, 취소 기록은 같은 표의 새 행
 * (`consumption_type_code = 'CANCEL'`, `corrects_consumption_id` = 원 투입)이다. 둘 다 투입 집계에서 뺀다.
 */
export const CONSUMPTION_CANCELLED = 'CANCELLED';
export const CONSUMPTION_TYPE_CANCEL = 'CANCEL';
/** 집계에 드는 투입(취소된 원 투입·취소 기록 제외) — Prisma 조건. */
export const COUNTED_CONSUMPTION = {
  status_code: { not: CONSUMPTION_CANCELLED },
  consumption_type_code: { not: CONSUMPTION_TYPE_CANCEL },
} as const;
/** 같은 조건의 SQL — `alias` 는 `material_consumption` 의 별칭. */
export function countedConsumptionSql(alias: string): string {
  return `${alias}.status_code <> '${CONSUMPTION_CANCELLED}' AND ${alias}.consumption_type_code <> '${CONSUMPTION_TYPE_CANCEL}'`;
}
/** `Prisma.sql` 안에 끼우는 판 — 고정 문자열이라 값 바인딩이 아니다. */
export function countedConsumption(alias: string): Prisma.Sql {
  return Prisma.raw(countedConsumptionSql(alias));
}
