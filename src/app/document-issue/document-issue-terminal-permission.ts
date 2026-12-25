import { HttpStatus } from "@nestjs/common";
import { Prisma } from "@prisma/client";

import { ContractException, ERROR_CODE } from "../../common/errors";
import { PRODUCT_SPLIT_SOURCES, SPLIT_RELATION, STOCK_DIRECT_REGISTRATION_SOURCE } from "../../core/lot";
import {
  DocumentIssueDocumentType,
  DocumentIssueTargetFacts,
} from "./document-issue-create-rules";

interface WorkOrderGateRow {
  work_order_id: bigint;
  can_print_label: boolean;
}

/**
 * 생산 LOT 단말 요청만 실제 W/O 공정의 라벨 출력 권한을 검사한다.
 * ⭐ 제품 분리 가족 LOT(원래·자식 · 피처 013 D-7)은 P-04-08 을 열 수 있는 단말(공정 하나라도 `can_print_label`)도 낸다 —
 *    제품 창고 POP 은 W/O 공정에 매핑돼 있지 않고, 자식 LOT 은 원천이 W/O 가 아니다.
 */
export async function assertDocumentIssueTerminalPermission(
  tx: Prisma.TransactionClient,
  documentTypeCode: DocumentIssueDocumentType,
  terminalId: bigint | null,
  facts: Iterable<DocumentIssueTargetFacts>,
): Promise<void> {
  if (terminalId === null || documentTypeCode !== "PRODUCTION_LOT_LABEL")
    return;
  const lots = [...facts].filter(
    (
      fact,
    ): fact is Extract<DocumentIssueTargetFacts, { targetTypeCode: "LOT" }> =>
      fact.targetTypeCode === "LOT",
  );
  if (lots.length === 0) return;
  const workOrderLots = lots.filter(
    (lot) => lot.sourceTypeCode === "WORK_ORDER" && lot.sourceId !== undefined,
  );
  const allowed = await workOrderGate(tx, terminalId, workOrderLots);
  const notWorkOrder = lots.filter((lot) => !allowed.has(lot.targetId));
  // 재고 직접 등록 LOT(omf-all-around#376)은 만든 W/O 공정이 없다 — 라벨 공정을 하나라도 가진 단말이 낸다(분리 가족과 같은 축).
  // 창고가 지정된 단말은 라벨 공정이 없어도 지금 재고가 그 창고에 있는 LOT 을 낸다 — 기초 재고 라벨은 창고 담당자가 뽑는다(사용자 결정 2026-12-15).
  const direct = notWorkOrder.filter((lot) => lot.sourceTypeCode === STOCK_DIRECT_REGISTRATION_SOURCE);
  if (direct.length > 0) {
    const ids = direct.map((lot) => lot.targetId);
    // 단말과 같은 공장의 LOT 만 낸다 — 다른 공장 단말이 id 만으로 발행해 그 공장 목록의 「발행 대기」를 바꾸지 못하게(PR #1225 리뷰).
    if (!(await sameTerminalPlant(tx, terminalId, ids))) throw denied();
    if (!(await terminalPrintsLabels(tx, terminalId)) && !(await inTerminalWarehouse(tx, terminalId, ids))) throw denied();
  }
  const rest = notWorkOrder.filter((lot) => lot.sourceTypeCode !== STOCK_DIRECT_REGISTRATION_SOURCE);
  if (rest.length === 0) return;
  if (!(await splitFamilyGate(tx, terminalId, rest.map((lot) => lot.targetId))))
    throw denied();
}

async function sameTerminalPlant(tx: Prisma.TransactionClient, terminalId: bigint, lotIds: bigint[]): Promise<boolean> {
  const terminal = await tx.terminal.findUnique({ where: { terminal_id: terminalId }, select: { plant_id: true } });
  if (terminal === null) return false;
  const others = await tx.lot.count({ where: { lot_id: { in: lotIds }, NOT: { plant_id: terminal.plant_id } } });
  return others === 0;
}

/** 모든 LOT 의 지금 재고(남은 양)가 단말 창고에 있나 — 창고 없는 단말은 아니다. */
async function inTerminalWarehouse(tx: Prisma.TransactionClient, terminalId: bigint, lotIds: bigint[]): Promise<boolean> {
  const terminal = await tx.terminal.findUnique({ where: { terminal_id: terminalId }, select: { warehouse_id: true } });
  if (terminal?.warehouse_id == null) return false;
  const stocked = await tx.inventory_balance.findMany({
    where: { lot_id: { in: lotIds }, warehouse_id: terminal.warehouse_id, on_hand_qty: { gt: 0 } },
    select: { lot_id: true }, distinct: ['lot_id'],
  });
  return stocked.length === new Set(lotIds).size;
}

/** 단말이 라벨 공정을 하나라도 가졌나. */
export async function terminalPrintsLabels(tx: Pick<Prisma.TransactionClient, 'terminal_process'>, terminalId: bigint): Promise<boolean> {
  return (await tx.terminal_process.count({ where: { terminal_id: terminalId, can_print_label: true } })) > 0;
}

/** W/O 공정 단말 규칙 — 통과한 LOT id. */
async function workOrderGate(
  tx: Prisma.TransactionClient,
  terminalId: bigint,
  lots: Extract<DocumentIssueTargetFacts, { targetTypeCode: "LOT" }>[],
): Promise<Set<bigint>> {
  if (lots.length === 0) return new Set();
  const workOrderIds = [
    ...new Set(lots.map((lot) => lot.sourceId as bigint)),
  ].sort(bigintOrder);
  const rows = await tx.$queryRaw<WorkOrderGateRow[]>(Prisma.sql`
    SELECT work_order.work_order_id,
           COALESCE(terminal_process.can_print_label,false) AS can_print_label
    FROM production.work_order
    JOIN planning.routing_operation
      ON routing_operation.routing_operation_id=work_order.routing_operation_id
    LEFT JOIN mdm.terminal_process
      ON terminal_process.terminal_id=${terminalId}
     AND terminal_process.process_id=routing_operation.process_id
    WHERE work_order.work_order_id IN (${joinedIds(workOrderIds)})
    ORDER BY work_order.work_order_id`);
  const open = new Set(
    rows.filter((row) => row.can_print_label === true).map((row) => String(row.work_order_id)),
  );
  return new Set(
    lots.filter((lot) => open.has(String(lot.sourceId))).map((lot) => lot.targetId),
  );
}

/** 모든 LOT 이 제품 분리 가족(생산 창고 OQC 가 제품을 가져간 LOT 도 수량이 줄어 다시 뽑는다)이고 단말이 라벨 공정을 하나라도 가졌나(P-04-08 · 재작업 불량 분리). */
async function splitFamilyGate(
  tx: Prisma.TransactionClient,
  terminalId: bigint,
  lotIds: bigint[],
): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ family: number; label: boolean }[]>(Prisma.sql`
    SELECT (SELECT count(*)::int FROM unnest(ARRAY[${joinedIds(lotIds)}]) AS t(lot_id)
             WHERE EXISTS (SELECT 1 FROM trace.lot_relation r JOIN trace.lot c ON c.lot_id = r.target_lot_id
                            WHERE (r.source_lot_id = t.lot_id OR r.target_lot_id = t.lot_id) AND r.relation_type_code = ${SPLIT_RELATION}
                              AND c.source_type_code = ANY(${[...PRODUCT_SPLIT_SOURCES]}::text[]))
                OR EXISTS (SELECT 1 FROM quality.lot_oqc_refill f WHERE f.source_lot_id = t.lot_id)) AS family,
           EXISTS (SELECT 1 FROM mdm.terminal_process p
                    WHERE p.terminal_id = ${terminalId} AND p.can_print_label) AS label`);
  return row?.label === true && row.family === lotIds.length;
}

function denied(): ContractException {
  return new ContractException(HttpStatus.FORBIDDEN, [
    {
      scope: "screen",
      code: ERROR_CODE.PERMISSION_DENIED,
      message: "이 단말은 해당 생산 공정의 라벨을 출력할 수 없습니다.",
    },
  ]);
}

function joinedIds(ids: bigint[]): Prisma.Sql {
  return Prisma.join(ids.map((id) => Prisma.sql`${id}::bigint`));
}

function bigintOrder(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
