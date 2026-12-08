import { CONSUMED_RELATION, INPUT_ROW_SELECT, inputWindows, lotsAt, madeAt, tracedWorkOrders } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';

/** 계약 `InspectionSheet.fourMChanges` 한 줄 — 그 W/O 에 투입된 4M 변경품 자재 LOT. */
export interface InspectionSheetFourMView {
  lotNo: string;
  itemCode: string;
  itemName: string;
  /** 변경 종류 — 비면 키가 없다(#133 · P-105). */
  changeTypeCode?: string;
  remarks: string | null;
}

/** 검사표 4M — 최종 마감 전 W/O 면 목록이 비고 `blockedCode` 가 선다(피처 020 FR-023 · 계약 `fourMTraceBlockedCode`). */
export interface InspectionSheetFourM {
  items: InspectionSheetFourMView[];
  blockedCode?: 'NOT_FINALIZED';
}

const LEGACY = 'LEGACY';

/**
 * 검사표 머리의 「변경품」(omf-all-around#89 S4 · #63 의 자재 LOT 4M 기록) — 그 시리얼에 들어간 자재 LOT 중 4M 변경품인 것.
 * 투입 시각 기준 계보(#166 · P-107)로 시리얼의 생산 시각에 쓰던 LOT 을 고른다. 계보가 없는 W/O(#166 배포 전)는
 * 그 W/O 에 투입된 것 전부다(W/O 단위). 같은 LOT 을 여러 번 투입했어도 한 줄이다.
 * 피처 020 FR-023 — 위 규칙은 배포 전 마감(LEGACY) W/O 만이다. 최종 마감 전 W/O 는 빈 목록 + `NOT_FINALIZED`, 최종 마감 W/O 는
 * 시리얼이 속한 생산 LOT 의 계보(매칭 줄) 자재 중 4M 변경품이다.
 */
export async function fourMChangesOf(
  prisma: PrismaService,
  workOrderId: bigint | null,
  serialNumberId: bigint,
): Promise<InspectionSheetFourM> {
  if (workOrderId === null) return { items: [] };
  const [serial, traced, finalClose] = await Promise.all([
    prisma.serial_number.findUniqueOrThrow({
      where: { serial_number_id: serialNumberId },
      select: { produced_at: true, created_at: true, lot_id: true },
    }),
    tracedWorkOrders(prisma, [workOrderId]),
    prisma.work_order_final_close.findUnique({ where: { work_order_id: workOrderId }, select: { method_code: true } }),
  ]);
  if (finalClose === null) return { items: [], blockedCode: 'NOT_FINALIZED' };
  if (finalClose.method_code !== LEGACY) {
    const relations = await prisma.lot_relation.findMany({
      where: { target_lot_id: serial.lot_id, relation_type_code: CONSUMED_RELATION, lot_lot_relation_source_lot_idTolot: { lot_four_m_change: { isNot: null } } },
      distinct: ['source_lot_id'],
      select: { lot_lot_relation_source_lot_idTolot: { select: LOT_SELECT } },
      orderBy: { source_lot_id: 'asc' },
    });
    return { items: viewsOf(relations.map((row) => row.lot_lot_relation_source_lot_idTolot)) };
  }
  const lotIds = traced.has(workOrderId)
    ? lotsAt(
        inputWindows(await prisma.material_consumption.findMany({ where: { work_order_id: workOrderId }, select: INPUT_ROW_SELECT })),
        madeAt(serial),
      ).map((w) => w.lotId)
    : undefined;
  const rows = await prisma.material_consumption.findMany({
    where: {
      work_order_id: workOrderId,
      ...COUNTED_CONSUMPTION,
      lot: { lot_four_m_change: { isNot: null } },
      ...(lotIds === undefined ? {} : { lot_id: { in: lotIds } }),
    },
    select: { lot: { select: LOT_SELECT } },
    orderBy: { material_consumption_id: 'asc' },
  });
  return { items: viewsOf(rows.map((row) => row.lot)) };
}

const LOT_SELECT = {
  lot_no: true,
  item: { select: { item_code: true, item_name: true } },
  lot_four_m_change: { select: { change_type_code: true, remarks: true } },
} as const;

type LotRow = { lot_no: string; item: { item_code: string; item_name: string }; lot_four_m_change: { change_type_code: string | null; remarks: string | null } | null };

function viewsOf(lots: readonly LotRow[]): InspectionSheetFourMView[] {
  const seen = new Set<string>();
  return lots.flatMap((lot) => {
    if (lot.lot_four_m_change === null || seen.has(lot.lot_no)) return [];
    seen.add(lot.lot_no);
    return [
      {
        lotNo: lot.lot_no,
        itemCode: lot.item.item_code,
        itemName: lot.item.item_name,
        ...(lot.lot_four_m_change.change_type_code === null
          ? {}
          : { changeTypeCode: lot.lot_four_m_change.change_type_code }),
        remarks: lot.lot_four_m_change.remarks,
      },
    ];
  });
}
