import { Injectable } from '@nestjs/common';

import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { LocationPlace, LocationUsage, locationPlaces, PlaceName, PlaceScope, placesInScope, searchPlaces } from '../../inventory/location-stock/location-places';
import { addDays, zonedToUtc } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { documentIssuesOf } from '../document-issue/document-issue-summary.service';
import { LabelIssue, labelIssue, LabelState } from './tool-label-target.service';

export interface LocationLabelTargetQuery extends PlaceScope {
  usage?: LocationUsage;
  q?: string;
  labelState?: LabelState;
  lastIssuedDateFrom?: string; lastIssuedDateTo?: string;
  page?: number; size?: number;
}

/** 계약 `LocationLabelTarget`. */
type LocationLabelTarget = Pick<LocationPlace, 'zone' | 'rack' | 'level'> & LabelIssue & { location: PlaceName & { isActive: boolean } };
export type LocationLabelTargetPage = PagedResponse<LocationLabelTarget>;

@Injectable()
export class LocationLabelTargetService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: LocationLabelTargetQuery, plantId: bigint): Promise<LocationLabelTargetPage> {
    const page = pageRequest(query);
    const places = searchPlaces(await placesInScope(this.prisma, await locationPlaces(this.prisma, query.warehouseId, query.usage), query), query.q);
    const [issues, inPeriod] = await Promise.all([
      documentIssuesOf(this.prisma, 'LOCATION', places.map((place) => place.location.locationId), 'LOCATION_LABEL'),
      this.period(plantId, query),
    ]);
    const rows = places
      .map(({ location, zone, rack, level, isActive }): LocationLabelTarget => ({
        location: { ...location, isActive }, zone, rack, level, ...labelIssue(issues.get(location.locationId)),
      }))
      // 인쇄에 실패한 위치도 발행한 것이다 — 금형 · 설비 라벨과 기준이 다르다(사용자 승인 2026-12-26).
      .filter((row) => (query.labelState === undefined || (row.issueCount > 0) === (query.labelState === 'PRINTED')) && inPeriod(row.lastIssuedAt));
    return pagedResponse(rows.slice(page.skip, page.skip + page.take), rows.length, page);
  }

  /** 마지막 발행 시각이 공장 현지 날짜로 기간 안인가 — 기간이 없으면 발행한 적 없는 위치도 든다. */
  private async period(plantId: bigint, { lastIssuedDateFrom: from, lastIssuedDateTo: to }: LocationLabelTargetQuery): Promise<(at: string | null) => boolean> {
    if (from === undefined && to === undefined) return () => true;
    const { timezone_code: timezone } = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const start = from === undefined ? -Infinity : zonedToUtc(from, '00:00:00', timezone).getTime();
    const end = to === undefined ? Infinity : zonedToUtc(addDays(to, 1), '00:00:00', timezone).getTime();
    return (at) => at !== null && Date.parse(at) >= start && Date.parse(at) < end;
  }
}
