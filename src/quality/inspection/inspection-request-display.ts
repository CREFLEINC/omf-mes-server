import { PrismaService } from '../../prisma/prisma.service';

/** 검사 의뢰 줄이 사람에게 보이는 값 — 화면이 줄마다 품목 · LOT · 입하 LOT · 입고 · 거래처를 따로 부르지 않게 한다(성능 점검 S-3). */
export interface InspectionRequestDisplay {
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  itemNameKo: string | null;
  itemNameVi: string | null;
  lotNo: string | null;
  supplierId: number | null;
  supplierCode: string | null;
  supplierName: string | null;
  processId: number | null;
  processName: string | null;
}

type Row = {
  item_id: bigint; lot_id: bigint | null; inbound_lot_id: bigint | null; work_order_id: bigint | null; inspection_plan_version_id: bigint | null;
};
type Process = { process_id: bigint; process_name: string };
const PROCESS = { select: { process_id: true, process_name: true } } as const;
type Supplier = { partner_id: bigint; partner_code: string; partner_name: string };

const SUPPLIER = { select: { partner_id: true, partner_code: true, partner_name: true } } as const;

export async function inspectionRequestDisplays(prisma: PrismaService, rows: readonly Row[]): Promise<InspectionRequestDisplay[]> {
  if (rows.length === 0) return [];
  const lotIds = unique(rows.flatMap((row) => (row.lot_id === null ? [] : [row.lot_id])));
  const inboundLotIds = unique(rows.flatMap((row) => (row.inbound_lot_id == null ? [] : [row.inbound_lot_id])));
  const workOrderIds = unique(rows.flatMap((row) => (row.work_order_id === null ? [] : [row.work_order_id])));
  const planVersionIds = unique(rows.flatMap((row) => (row.inspection_plan_version_id === null ? [] : [row.inspection_plan_version_id])));
  const [items, lots, inboundLots, workOrders, planVersions] = await Promise.all([
    prisma.item.findMany({
      where: { item_id: { in: unique(rows.map((row) => row.item_id)) } },
      select: { item_id: true, item_code: true, item_name: true, erp_spec: true, name_ko: true, name_vi: true },
    }),
    lotIds.length === 0 ? [] : prisma.lot.findMany({
      where: { lot_id: { in: lotIds } },
      select: {
        lot_id: true, lot_no: true,
        inbound_receipt_line: {
          orderBy: { inbound_receipt_line_id: 'asc' }, take: 1,
          select: { inbound_receipt: { select: { partner: SUPPLIER } } },
        },
      },
    }),
    inboundLotIds.length === 0 ? [] : prisma.inbound_lot.findMany({
      where: { inbound_lot_id: { in: inboundLotIds } },
      select: { inbound_lot_id: true, supplier: SUPPLIER },
    }),
    workOrderIds.length === 0 ? [] : prisma.work_order.findMany({
      where: { work_order_id: { in: workOrderIds } }, select: { work_order_id: true, routing_operation: { select: { process: PROCESS } } },
    }),
    planVersionIds.length === 0 ? [] : prisma.inspection_plan_version.findMany({
      where: { inspection_plan_version_id: { in: planVersionIds } },
      select: { inspection_plan_version_id: true, inspection_plan: { select: { process: PROCESS } } },
    }),
  ]);
  const itemOf = new Map(items.map((item) => [item.item_id, item]));
  const lotOf = new Map(lots.map((lot) => [lot.lot_id, lot]));
  const inboundLotOf = new Map(inboundLots.map((inboundLot) => [inboundLot.inbound_lot_id, inboundLot]));
  const workOrderProcess = new Map(workOrders.map((row) => [row.work_order_id, row.routing_operation.process]));
  const planProcess = new Map(planVersions.map((row) => [row.inspection_plan_version_id, row.inspection_plan.process]));
  return rows.map((row) => {
    const item = itemOf.get(row.item_id);
    const lot = row.lot_id === null ? undefined : lotOf.get(row.lot_id);
    // 입하 LOT 이 먼저다 — 입하 LOT 없는 옛 의뢰만 LOT 을 받은 입고의 공급사로 간다(supplierWhere 와 같은 두 갈래).
    const supplier: Supplier | undefined =
      (row.inbound_lot_id == null ? undefined : inboundLotOf.get(row.inbound_lot_id)?.supplier) ??
      lot?.inbound_receipt_line[0]?.inbound_receipt.partner;
    // 결과 목록과 같은 두 갈래(inspection-result-view) — W/O 공정을 먼저, 없으면 검사 기준의 공정.
    const process: Process | null =
      (row.work_order_id === null ? undefined : workOrderProcess.get(row.work_order_id)) ??
      (row.inspection_plan_version_id === null ? undefined : planProcess.get(row.inspection_plan_version_id)) ?? null;
    return {
      itemCode: item?.item_code ?? '',
      itemName: item?.item_name ?? '',
      itemSpec: item?.erp_spec ?? null,
      itemNameKo: item?.name_ko ?? null,
      itemNameVi: item?.name_vi ?? null,
      lotNo: lot?.lot_no ?? null,
      supplierId: supplier === undefined ? null : Number(supplier.partner_id),
      supplierCode: supplier?.partner_code ?? null,
      supplierName: supplier?.partner_name ?? null,
      processId: process === null ? null : Number(process.process_id),
      processName: process?.process_name ?? null,
    };
  });
}

function unique(ids: bigint[]): bigint[] {
  return [...new Set(ids)];
}
