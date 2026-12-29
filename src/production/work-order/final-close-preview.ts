import { Prisma } from '@prisma/client';

import { ReconcileBlocker } from '../../core/lot';
import { CONSUMPTION_CANCELLED } from '../../core/lot/counted-consumption';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { IN_PROCESS_AUTO_CONSUMPTION } from '../production-result/in-process-auto-deduction';
import { autoFinalizeDays, autoFinalizeOn } from './auto-finalize-date';
import { attemptView } from './auto-finalize-status';
import { adjustmentPlan } from './close-adjustment/adjustment-plan';
import { loadFinalCloseFacts } from './final-close-load';
import { issuedLotRow } from './issued-lots';
import { lostMaterialShortages } from './lost-material-shortage';
import { wipReconcileView } from './wip-reconcile-load';

/** 계약 `WorkOrderFinalClosePreviewMaterial` — 품목 하나의 대조 줄(피처 020 FR-005). 수량은 재고 단위다. */
export interface FinalClosePreviewMaterial {
  itemId: number;
  itemCode: string;
  itemName: string;
  uomId: number;
  uomCode: string;
  expectedQty: number | null;
  issuedQty: number;
  returnedQty: number;
  scrappedQty: number;
  /** POP 퍼지 합(사용자 결정 2026-12-11) — 폐기처럼 실제에서 빠진다. */
  purgedQty: number;
  filledQty: number;
  transferredInQty: number;
  transferredOutQty: number;
  actualQty: number;
  diffQty: number | null;
  /** MATCH·SURPLUS·SHORTAGE·UOM_UNCONVERTIBLE, 반제품은 NOT_RECONCILED(반제품 대조 대상이 아닌 W/O 만 · 018 — 대상은 `wipReconcile` 줄). */
  judgement: string;
  /** 모자람 허용량(기대 × 자재 반납 허용 %) — 모자람이 이 안이면 최종 마감을 막지 않는다. 0 이면 키가 없다. */
  toleranceQty?: number;
  /** 서버가 실적에 맞춰 재공에서 뺀 양(자동 차감) — 있으면 실제 사용 LOT 은 추정이다. 없으면 키가 없다. */
  autoDeductedQty?: number;
}

const num = (value: Prisma.Decimal) => value.toNumber();
const orNull = (value: Prisma.Decimal | null) => (value === null ? null : value.toNumber());
const blockerLotNos = (blockers: ReconcileBlocker[], code: 'ISSUE_CANCEL_PENDING' | 'RETURN_NOT_RECEIVED') =>
  blockers.flatMap((blocker) => (blocker.code === code && 'lotNos' in blocker ? blocker.lotNos : []));

/**
 * `GET /production/work-orders/{id}/final-close-preview`(피처 020 contracts §1) — 최종 마감 화면의 대조. 저장하지 않는다.
 * `:finalize` 와 «같은 함수»(`loadFinalCloseFacts`)로 센다 — 화면을 연 뒤 등록된 반납 등은 마감 순간 서버가 다시 센다(US1-5).
 */
export async function finalClosePreview(prisma: PrismaService, workOrderId: number) {
  const id = BigInt(workOrderId);
  const facts = await loadFinalCloseFacts(prisma, id);
  const [openSessionCount, finalized, autoRows, attempt] = await Promise.all([
    prisma.work_session.count({ where: { work_order_id: id, ended_at: null } }),
    prisma.work_order_final_close.findUnique({ where: { work_order_id: id }, select: { work_order_id: true } }),
    prisma.material_consumption.groupBy({
      by: ['item_id'], where: { work_order_id: id, consumption_type_code: IN_PROCESS_AUTO_CONSUMPTION, status_code: { not: CONSUMPTION_CANCELLED } }, _sum: { input_qty: true },
    }),
    prisma.work_order_auto_finalize_attempt.findUnique({ where: { work_order_id: id } }),
  ]);
  const autoDeducted = new Map(autoRows.map((row) => [row.item_id, row._sum.input_qty]));
  const lostShortages = await lostMaterialShortages(prisma, facts);
  const days = await autoFinalizeDays(prisma, facts.plantId, localDate(new Date(), facts.timezone));
  // 반제품 대조 대상 W/O 는 반제품을 materials[] 가 아니라 반제품 대조 줄(wipReconcile)로 보인다(피처 018 FR-008a).
  const wipRows = facts.wipReconcile?.target === true ? [] : facts.wipMaterials;
  const itemIds = [...new Set([...facts.reconcile.rows.map((row) => row.itemId), ...facts.wipMaterials.map((m) => m.itemId), ...lostShortages.keys()])];
  const items = new Map((await prisma.item.findMany({
    where: { item_id: { in: itemIds } }, select: { item_id: true, item_code: true, item_name: true, base_uom_id: true },
  })).map((item) => [item.item_id, item]));
  const lotUom = new Map(facts.issuedLots.lots.map((lot) => [lot.itemId, lot.uomId]));
  const uomOf = (itemId: bigint) => lotUom.get(itemId) ?? facts.table.stockUomOf.get(itemId) ?? items.get(itemId)?.base_uom_id ?? null;
  const uomCodes = new Map((await prisma.uom.findMany({
    where: { uom_id: { in: itemIds.map(uomOf).filter((uom): uom is bigint => uom !== null) } }, select: { uom_id: true, uom_code: true },
  })).map((uom) => [uom.uom_id, uom.uom_code]));
  const head = (itemId: bigint, uomId: bigint | null) => ({
    itemId: Number(itemId), itemCode: items.get(itemId)?.item_code ?? '', itemName: items.get(itemId)?.item_name ?? '',
    uomId: uomId === null ? 0 : Number(uomId), uomCode: uomId === null ? '' : uomCodes.get(uomId) ?? '',
  });

  const materials: FinalClosePreviewMaterial[] = [
    ...facts.reconcile.rows.map((row) => ({
      ...head(row.itemId, uomOf(row.itemId)), expectedQty: orNull(row.expectedQty), issuedQty: num(row.issuedQty), returnedQty: num(row.returnedQty),
      scrappedQty: num(row.scrappedQty), purgedQty: num(row.purgedQty), filledQty: num(row.filledQty), transferredInQty: num(row.transferredInQty),
      transferredOutQty: num(row.transferredOutQty), actualQty: num(row.actualQty), diffQty: orNull(row.diffQty), judgement: row.judgement,
      ...(row.toleranceQty.greaterThan(0) ? { toleranceQty: num(row.toleranceQty) } : {}),
      ...(autoDeducted.get(row.itemId)?.greaterThan(0) ? { autoDeductedQty: num(autoDeducted.get(row.itemId) as Prisma.Decimal) } : {}),
    })),
    // 반제품은 대조하지 않는다 — 쓴 양만 실제로 보인다(FR-001 · US1-6).
    ...wipRows.map((m) => ({
      ...head(m.itemId, m.uomId), expectedQty: null, issuedQty: 0, returnedQty: 0, scrappedQty: 0, purgedQty: 0, filledQty: 0, transferredInQty: 0, transferredOutQty: 0, actualQty: num(m.usedQty),
      diffQty: null, judgement: 'NOT_RECONCILED',
    })),
  ];

  return {
    workOrderId,
    closed: facts.closedAt !== null,
    finalized: finalized !== null,
    openSessionCount,
    autoFinalizeOn: autoFinalizeOn(facts.closedAt ?? facts.cancelledAt, facts.timezone, days),
    ...(attempt === null || finalized !== null ? {} : { lastAutoFinalizeAttempt: attemptView(attempt) }),
    materialInputScan: facts.inputScan,
    wipReconcile: await wipReconcileView(prisma, facts.wipReconcile),
    reconcileTarget: facts.reconcileTarget,
    trackingSystem: facts.trackingSystem,
    blockers: facts.reconcile.blockers.map((blocker) => blocker.code),
    issueCancelPendingLotNos: blockerLotNos(facts.reconcile.blockers, 'ISSUE_CANCEL_PENDING'),
    returnNotReceivedLotNos: blockerLotNos(facts.reconcile.blockers, 'RETURN_NOT_RECEIVED'),
    productionLots: facts.products.map((p) => ({ lotId: Number(p.lotId), lotNo: facts.productLotNos.get(p.lotId) ?? '', producedQty: num(p.producedQty) })),
    materials,
    ...(lostShortages.size === 0 ? {} : { lostMaterialShortages: [...lostShortages].map(([itemId, qty]) => ({ ...head(itemId, uomOf(itemId)), shortageQty: num(qty) })) }),
    lots: facts.issuedLots.lots.map((lot) => issuedLotRow(lot, facts.issuedLots)),
    adjustmentPlan: await adjustmentPlan(prisma, facts, finalized !== null),
  };
}
