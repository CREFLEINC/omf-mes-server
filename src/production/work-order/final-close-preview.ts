import { Prisma } from '@prisma/client';

import { loadStockUomTable, materialRequirements, stockUomLines } from '../../core/bom';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { autoFinalizeDays, autoFinalizeOn } from './auto-finalize-date';
import { loadFinalCloseFacts } from './final-close-load';
import { MaterialSourceCode } from './final-close-sources';
import { bomComponents } from './release-plan';
import { pendingCorrectionCount } from './work-order-finalize.service';

/** 계약 `WorkOrderFinalClosePreview.materials[]` — 품목 하나의 안내(FR-009). 수량은 재료 LOT 재고 단위다. */
export interface FinalClosePreviewMaterial {
  itemId: number;
  itemCode: string;
  itemName: string;
  uomCode: string;
  source: MaterialSourceCode;
  issueQty: number;
  inputQty: number | null;
  returnQty: number;
  usedQty: number;
  requiredQty: number | null;
  leftoverQty: number;
  shortageQty: number;
  uomConvertible: boolean;
  noSource: boolean;
  lotCount: number;
  unconvertibleLotNos: string[];
}

const ZERO = new Prisma.Decimal(0);
const num = (value: Prisma.Decimal) => value.toNumber();

/**
 * `GET /production/work-orders/{id}/final-close-preview`(contracts §2) — 최종 마감 화면의 안내. 저장하지 않는다.
 * 재료 모으기는 최종 마감과 «같은 함수»다(`loadFinalCloseFacts`). BOM 소요량은 안내에만 쓴다 — 이 W/O 실적 합(양품 + 불량) 만큼의
 * 소요를 재고 단위로 바꾸고, 환산이 없으면 `requiredQty=null`·`uomConvertible=false`.
 */
export async function finalClosePreview(prisma: PrismaService, workOrderId: number) {
  const id = BigInt(workOrderId);
  const facts = await loadFinalCloseFacts(prisma, id);
  const [openSessionCount, pendingCount, finalized] = await Promise.all([
    prisma.work_session.count({ where: { work_order_id: id, ended_at: null } }),
    pendingCorrectionCount(prisma, id),
    prisma.work_order_final_close.findUnique({ where: { work_order_id: id }, select: { work_order_id: true } }),
  ]);
  const today = localDate(new Date(), facts.timezone);
  const days = await autoFinalizeDays(prisma, facts.plantId, today);

  const components = facts.bomId === null || facts.baseQty === null
    ? []
    : await bomComponents(prisma, { work_order_type_code: facts.workOrderTypeCode, routing_operation_id: facts.routingOperationId }, facts.bomId);
  const lines = materialRequirements(components, facts.producedTotal, facts.baseQty ?? new Prisma.Decimal(1));
  const table = await loadStockUomTable(prisma, lines.map((line) => line.item_id), today);
  const required = stockUomLines(table, lines);
  // 같은 품목이 BOM 여러 줄이면 합친다 — 투입·출고는 품목으로 묶인다.
  const requiredOf = new Map<bigint, Prisma.Decimal | null>();
  for (const { line, conversion } of required) {
    const seen = requiredOf.get(line.item_id);
    requiredOf.set(line.item_id, conversion.stockQty === null || seen === null ? null : (seen ?? ZERO).plus(line.requested_qty));
  }
  const itemIds = [...new Set([...required.map((row) => row.line.item_id), ...facts.materials.map((m) => m.itemId)])];
  const items = new Map((await prisma.item.findMany({
    where: { item_id: { in: itemIds } }, select: { item_id: true, item_code: true, item_name: true, base_uom_id: true },
  })).map((item) => [item.item_id, item]));
  const uomCode = (uomId: bigint | undefined) => (uomId === undefined ? '' : facts.table.uoms.get(uomId)?.code ?? '');

  const rows: FinalClosePreviewMaterial[] = facts.materials.map((m) => {
    const bomItem = requiredOf.has(m.itemId);
    const requiredQty = bomItem ? requiredOf.get(m.itemId) ?? null : null;
    const shortage = m.source === 'INPUT' && requiredQty !== null ? Prisma.Decimal.max(ZERO, requiredQty.minus(m.usedQty)) : ZERO;
    return {
      itemId: Number(m.itemId), itemCode: items.get(m.itemId)?.item_code ?? '', itemName: items.get(m.itemId)?.item_name ?? '',
      uomCode: uomCode(m.uomId), source: m.source, issueQty: num(m.issueQty), inputQty: m.inputQty === null ? null : num(m.inputQty),
      returnQty: num(m.returnQty), usedQty: num(m.usedQty), requiredQty: requiredQty === null ? null : num(requiredQty),
      leftoverQty: num(m.leftoverQty), shortageQty: num(shortage),
      uomConvertible: !(bomItem && requiredQty === null) && m.unconvertibleLotNos.length === 0,
      noSource: false, lotCount: new Set(m.portions.map((p) => p.lotId)).size, unconvertibleLotNos: m.unconvertibleLotNos,
    };
  });
  // BOM 자재인데 투입(또는 출고) 기록이 없다 — 매칭하지 않고 안내만 한다(FR-009 · 결정 2).
  for (const itemId of requiredOf.keys()) {
    if (facts.materials.some((m) => m.itemId === itemId)) continue;
    const item = items.get(itemId);
    const requiredQty = requiredOf.get(itemId) ?? null;
    rows.push({
      itemId: Number(itemId), itemCode: item?.item_code ?? '', itemName: item?.item_name ?? '', uomCode: uomCode(item?.base_uom_id),
      source: facts.inputScan ? 'INPUT' : 'ISSUE', issueQty: 0, inputQty: facts.inputScan ? 0 : null, returnQty: 0, usedQty: 0,
      requiredQty: requiredQty === null ? null : num(requiredQty), leftoverQty: 0,
      shortageQty: facts.inputScan && requiredQty !== null ? num(requiredQty) : 0,
      uomConvertible: requiredQty !== null, noSource: true, lotCount: 0, unconvertibleLotNos: [],
    });
  }

  return {
    workOrderId,
    closed: facts.closedAt !== null,
    finalized: finalized !== null,
    openSessionCount,
    pendingCorrectionCount: pendingCount,
    autoFinalizeOn: autoFinalizeOn(facts.closedAt, facts.timezone, days),
    materialInputScan: facts.inputScan,
    productionLots: facts.products.map((p) => ({ lotId: Number(p.lotId), lotNo: facts.productLotNos.get(p.lotId) ?? '', producedQty: num(p.producedQty) })),
    materials: rows,
  };
}
