import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { BOM_COMPONENT_SELECT, MaterialIssueLine, UomConversionSource, loadStockUomTable, materialRequirements, operationComponentWhere, regrindOf, stockUomLines } from '../../core/bom';
import { ISSUED_OUT_SQL } from '../../core/material-issue/issued-out';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { usableQty } from '../../production/work-order/close-adjustment/close-adjustment-rules';
import { loadIssuedLotsMany } from '../../production/work-order/issued-lots';

/** 계약 `MaterialIssueShortageLine` — 매퍼가 정본이다(`work-order-view.ts` 관행). */
export type MaterialIssueShortageLine = ReturnType<typeof shortageLines>[number];

/** ⓐ 축 — `bom.base_qty` 까지 한 번에 읽는다. 공장 시간대는 품목 환산의 유효일(공장 오늘)을 푼다. */
const PLAN_SELECT = {
  select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant: { select: { timezone_code: true } } } } },
};

/**
 * `GET …/material-issue-requests/shortage` — 한 W/O 의 품목별 소요·기출고·부족. 화면
 * `W-02-10` §3 ② 의 표를 이 한 호출이 채운다(계약 L-2 — 화면이 BOM 을 따로 안 읽는다).
 * 축 셋(I-8.md §7 · R-18~R-20):
 * ⓐ BOM = `work_order → production_plan.bom_id` 와 그 `bom.base_qty` **하나**다 — 선발행 LOT
 *   의 스냅샷으로 가면 미배포 W/O 에서 소요를 못 내므로 폴백 없이 축을 고정한다(§7-2).
 *   ⚠ 배포 뒤 계획의 BOM 이 **바뀌면**(`ProductionPlanUpdate.bomId` 실재) 이 값이 선발행
 *   스냅샷과 갈린다 — 갈리는 폭은 I-24 가 안다(「알려둘 것」 ⓓ).
 * ⓑ 기출고 = 출고 **헤더** 축이다(R-18) — 라인 축(`goods_issue_line.picking_line_id`)은 계약이
 *   그 칸을 선택으로 두어 새고 인덱스도 헤더 쪽에만 있다(`ix_goods_issue_source`).
 *   ⛔ `material_issue_request_line.issued_qty` 는 **여기서 안 쓴다**. 그 칸은 이제 출고 전기가
 *   올리지만(P-16 · 046 해소) 축이 다르다 — 이 화면은 «W/O 앞으로» 나간 합이라 요청 라인과
 *   짝이 없는 출고(피킹 라인을 안 실은 건)도 세야 한다. 두 값이 같은지는 e2e 가 지킨다.
 * ⓒ 부족 = `max(소요 − 기출고 − 출고 뒤 변화, 0)`(계약 ⌜음수면 0 으로 낸다⌝). 출고 뒤 변화는 받은 이관은 더하고 폐기 · 반납 · 퍼지 · 보낸 이관 ·
 *   투입 전 불량은 뺀 양이다(omf-all-around#542) — 기출고 칸은 나간 양 그대로다.
 * ⛔ `skipsMaterialIssue` 판정은 안 건다 — 그 둘은 배포의 «자동
 *   발행» 조건이고, 이 화면은 긴급 W/O 도 검색해 요청을 만든다.
 */
@Injectable()
export class MaterialIssueShortageService {
  constructor(private readonly prisma: PrismaService) {}

  async shortage(query: { workOrderId?: unknown }): Promise<{ items: MaterialIssueShortageLine[] }> {
    // 필수·정수 판정은 계약 검증 가드가 이미 했다(`contract-validator.ts` — 400 REQUIRED).
    const workOrderId = Number(query.workOrderId);
    const row = await this.prisma.work_order.findUnique({
      where: { work_order_id: workOrderId },
      select: { order_qty: true, routing_operation_id: true, production_plan: PLAN_SELECT },
    });
    // ⛔ 404 가 아니라 400 이다 — 계약이 이 경로에 404 를 선언하지 않았다(§7-4).
    if (row === null || row.production_plan === null) {
      throw one(field('workOrderId', ERROR_CODE.INVALID, 'BOM 을 풀 계획이 없는 MES W/O 입니다.'));
    }
    const plan = row.production_plan;

    // 배포(`bomComponents`)와 **같은 공정 맞추기** — 공정 미지정 라인은 담지 않는다
    // (「공정 미지정 = 전 공정 공통」은 우리가 지어내는 뜻이다 · 문의 037).
    const sameOperation = await operationComponentWhere(this.prisma, row.routing_operation_id);
    const components = sameOperation === null ? [] : await this.prisma.bom_component.findMany({
      where: { bom_id: plan.bom_id, ...sameOperation },
      select: BOM_COMPONENT_SELECT,
      orderBy: { sequence_no: 'asc' },
    });
    // 재고 단위로 낸다 — 기출고(출고 전기)가 재고 단위이고, 배포가 같은 함수로 출고요청을 만든다. 환산이 없는 자재만 BOM 단위로 남는다.
    const required = materialRequirements(components, row.order_qty, plan.bom.base_qty);
    const table = await loadStockUomTable(this.prisma, required.map((line) => line.item_id), localDate(new Date(), plan.production_order.plant.timezone_code));
    const lines = stockUomLines(table, required).map(({ line, conversion }) => ({ ...line, conversionSource: conversion.source }));
    const [issued, changed] = await Promise.all([this.issuedByItem(workOrderId), this.changedByItem(workOrderId)]);
    // 재생재는 신재 줄을 대신해 나갔다(사용자 결정 2026-12-16) — 신재 기출고에 더한다. 상한은 피킹이 이미 지켰다.
    for (const [regrind, virgin] of await regrindOf(this.prisma, required.map((line) => line.item_id))) {
      for (const byItem of [issued, changed]) {
        const qty = byItem.get(String(regrind));
        if (qty !== undefined) byItem.set(String(virgin), (byItem.get(String(virgin)) ?? new Prisma.Decimal(0)).plus(qty));
      }
    }
    return { items: shortageLines(lines, issued, changed) };
  }

  /** 품목별 출고 뒤 변화 — LOT 마다 「쓸 수 있는 양 − 출고」. 최종 마감 · 이관과 같은 셈이다. */
  private async changedByItem(workOrderId: number): Promise<Map<string, Prisma.Decimal>> {
    const facts = (await loadIssuedLotsMany(this.prisma, [BigInt(workOrderId)])).get(BigInt(workOrderId));
    const changed = new Map<string, Prisma.Decimal>();
    for (const { itemId, tally } of facts?.lots ?? []) {
      changed.set(String(itemId), (changed.get(String(itemId)) ?? new Prisma.Decimal(0)).plus(usableQty(tally)).minus(tally.issued));
    }
    return changed;
  }

  /** 품목별 기출고 합 — FK 가 없는 다형 조인이라 Prisma `where` 로 못 쓴다. */
  private async issuedByItem(workOrderId: number): Promise<Map<string, Prisma.Decimal>> {
    const rows = await this.prisma.$queryRaw<{ item_id: bigint; issued_qty: Prisma.Decimal }[]>`
      SELECT gil.item_id AS item_id, SUM(gil.issue_qty) AS issued_qty
        FROM logistics.goods_issue_line gil
        JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
         AND ${ISSUED_OUT_SQL} AND gi.source_document_type_code = 'PICKING_ORDER'
        JOIN logistics.picking_order po ON po.picking_order_id = gi.source_document_id
         AND po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST'
        JOIN logistics.material_issue_request mir
          ON mir.material_issue_request_id = po.source_document_id
       WHERE mir.work_order_id = ${BigInt(workOrderId)}
       GROUP BY gil.item_id`;
    return new Map(rows.map((row) => [String(row.item_id), row.issued_qty]));
  }
}

interface MergedItem {
  itemId: number;
  bomComponentId: number | null;
  uomId: number;
  qty: Prisma.Decimal;
  conversionSource: UomConversionSource | null;
}

/** 소요 한 줄과 그 줄의 재고 단위 환산 출처(`core/bom` `stockUomLines`). */
export type ShortageInput = MaterialIssueLine & { conversionSource?: UomConversionSource | null };

/**
 * BOM 라인을 **품목·단위로 합친다**(계약 「품목별 소요·기출고·부족」). 입력이 `sequence_no`
 * 오름차순이라 처음 나온 순서가 곧 「합친 뒤 최소 `sequence_no`」다. `bomComponentId` 는
 * 라인이 하나일 때만 채우고 둘 이상이면 **널**이다(R-20).
 * 같은 품목이라도 환산이 없어(NONE) BOM 단위로 남은 줄은 따로 낸다 — 단위가 다른 수량은 더할 수 없다. 기출고는 재고 단위라
 * 재고 단위 행에만 견준다.
 */
export function shortageLines(required: ShortageInput[], issued: Map<string, Prisma.Decimal>, changed: ReadonlyMap<string, Prisma.Decimal> = new Map()) {
  const merged = new Map<string, MergedItem>();
  for (const line of required) {
    const key = `${line.item_id}:${line.uom_id}`;
    const seen = merged.get(key);
    if (seen === undefined) {
      merged.set(key, {
        itemId: Number(line.item_id),
        bomComponentId: Number(line.bom_component_id),
        uomId: Number(line.uom_id),
        qty: line.requested_qty,
        conversionSource: line.conversionSource ?? null,
      });
      continue;
    }
    seen.qty = seen.qty.plus(line.requested_qty);
    seen.bomComponentId = null;
    seen.conversionSource ??= line.conversionSource ?? null;
  }
  return [...merged.values()].map(({ qty, ...item }) => {
    const issuedQty = item.conversionSource === 'NONE' ? new Prisma.Decimal(0) : (issued.get(String(item.itemId)) ?? new Prisma.Decimal(0));
    const shortage = qty.minus(issuedQty).minus(item.conversionSource === 'NONE' ? 0 : (changed.get(String(item.itemId)) ?? 0));
    return {
      ...item,
      requiredQty: qty.toNumber(),
      issuedQty: issuedQty.toNumber(),
      shortageQty: shortage.isNegative() ? 0 : shortage.toNumber(),
    };
  });
}
