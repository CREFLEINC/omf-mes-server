import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { TRANSFER_ARRIVAL_TARGET, bundleLotWhere } from './inspection-request-lots';
import { judgedResultsOf } from './iqc-inbound-lot-result';
import { iqcOverallJudgment } from './iqc-overall-judgment';
import { BundleResultDetailView, InspectionRequestLotView, LOT_VIEW_SELECT, bundleResultDetail, requestLotView } from './iqc-request-detail';

/**
 * 공장간 이동 도착 검사(`TRANSFER_ARRIVAL` · 사용자 결정 2026-12-25)의 목록 · 상세 칸. 입하 LOT 검사와 같은 화면이 그리게 칸 이름을
 * 맞춘다(`lotCount` · `previewJudgmentCode` · `lots` · `results` · `lotJudgments`) — 입하 LOT · P/O 배정 칸은 없다.
 */
export interface TransferArrivalSummary {
  stockTransferId: number;
  stockTransferNo: string;
  /** 보낸 공장 이름. */
  fromPlantName: string;
  lotCount: number;
  previewJudgmentCode: string | null;
  /** 원래 공급사 — 묶인 LOT 의 입하 LOT 공급사가 한 곳일 때만. 여러 곳이거나 입하를 거치지 않은 LOT 뿐이면 null. */
  supplierId: number | null;
  supplierCode: string | null;
  supplierName: string | null;
}

export type TransferArrivalDetailView = { lots: InspectionRequestLotView[] } & BundleResultDetailView;

type Row = { inspection_request_id: bigint; target_type_code: string; stock_transfer_id: bigint | null; inbound_lot_id: bigint | null };

export async function transferArrivalSummaries(prisma: PrismaService, rows: readonly Row[]): Promise<(TransferArrivalSummary | undefined)[]> {
  const mine = rows.filter((row) => row.target_type_code === TRANSFER_ARRIVAL_TARGET && row.stock_transfer_id !== null);
  if (mine.length === 0) return rows.map(() => undefined);
  const requestIds = mine.map((row) => row.inspection_request_id);
  const [transfers, links, judgments] = await Promise.all([
    prisma.stock_transfer.findMany({
      where: { stock_transfer_id: { in: [...new Set(mine.map((row) => row.stock_transfer_id as bigint))] } },
      select: {
        stock_transfer_id: true, stock_transfer_no: true,
        warehouse_stock_transfer_from_warehouse_idTowarehouse: { select: { plant: { select: { plant_name: true } } } },
      },
    }),
    prisma.inspection_request_lot.findMany({
      where: { inspection_request_id: { in: requestIds } },
      select: {
        inspection_request_id: true,
        lot: { select: { inbound_lot: { select: { supplier: { select: { partner_id: true, partner_code: true, partner_name: true } } } } } },
      },
    }),
    judgedResultsOf(prisma, requestIds),
  ]);
  const transferOf = new Map(transfers.map((transfer) => [transfer.stock_transfer_id, transfer]));
  return rows.map((row) => {
    if (row.target_type_code !== TRANSFER_ARRIVAL_TARGET || row.stock_transfer_id === null) return undefined;
    const transfer = transferOf.get(row.stock_transfer_id);
    const own = links.filter((link) => link.inspection_request_id === row.inspection_request_id);
    const suppliers = new Map(own.flatMap((link) => (link.lot.inbound_lot === null ? [] : [[link.lot.inbound_lot.supplier.partner_id, link.lot.inbound_lot.supplier] as const])));
    const supplier = suppliers.size === 1 ? [...suppliers.values()][0] : undefined;
    return {
      stockTransferId: Number(row.stock_transfer_id),
      stockTransferNo: transfer?.stock_transfer_no ?? '',
      fromPlantName: transfer?.warehouse_stock_transfer_from_warehouse_idTowarehouse.plant.plant_name ?? '',
      lotCount: own.length,
      previewJudgmentCode: iqcOverallJudgment(judgments.filter((result) => result.requestId === row.inspection_request_id)).judgmentCode,
      supplierId: supplier === undefined ? null : Number(supplier.partner_id),
      supplierCode: supplier?.partner_code ?? null,
      supplierName: supplier?.partner_name ?? null,
    };
  });
}

/** 상세 — 묶인 LOT 과 결과 · LOT별 판정. 도착 검사가 아니면 `undefined`. */
export async function transferArrivalRequestDetail(
  prisma: PrismaService,
  row: Row & { status_code: string; confirmed_at: Date | null; confirmed_by?: bigint | null },
): Promise<TransferArrivalDetailView | undefined> {
  if (row.target_type_code !== TRANSFER_ARRIVAL_TARGET) return undefined;
  const [lots, arrived] = await Promise.all([
    prisma.lot.findMany({ where: bundleLotWhere(row) ?? { lot_id: -1n }, orderBy: { lot_no: 'asc' }, select: LOT_VIEW_SELECT }),
    prisma.stock_transfer_line.groupBy({ by: ['lot_id'], where: { stock_transfer_id: row.stock_transfer_id ?? -1n }, _sum: { received_qty: true } }),
  ]);
  const arrivedQty = new Map(arrived.map((line) => [line.lot_id, line._sum.received_qty]));
  return {
    lots: lots.map((lot) => arrivedLotView(lot, arrivedQty.get(lot.lot_id) ?? null)),
    ...(await bundleResultDetail(prisma, row, lots)),
  };
}

/**
 * 도착 검사의 LOT 한 줄 — 수량은 LOT 의 처음 수량이 아니라 «이 이동으로 도착한 수량»이다(쓰다 남은 LOT 도 넘어온다).
 * 처음 포장(봉지 수 × 봉지당 수량)은 처음 수량을 말하므로, 도착한 수량이 그와 다르면 내지 않는다.
 * 도착 검사 뒤에는 입고 전표가 없다 — 재고는 도착 확정 때 이미 창고에 들어왔다.
 */
function arrivedLotView(lot: Prisma.lotGetPayload<{ select: typeof LOT_VIEW_SELECT }>, arrived: Prisma.Decimal | null): InspectionRequestLotView {
  const view = requestLotView(lot, false);
  return arrived === null || arrived.eq(lot.initial_qty) ? view : { ...view, lotQty: Number(arrived), package: null };
}
