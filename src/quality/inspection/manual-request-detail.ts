import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { PrismaService } from '../../prisma/prisma.service';
import { InspectionRequestResultView, RESULT_SELECT, reinspectionReasonNames, resultView } from './iqc-request-detail';

/** 수동 등록 의뢰의 대상 유형 — 짝 id 는 자기 의뢰 id 다. */
export const MANUAL_TARGET = 'MANUAL';

const LINK_SELECT = {
  inspection_request_id: true,
  process: { select: { process_id: true, process_name: true } },
  work_order_id: true,
  production_line: { select: { production_line_id: true, line_name: true } },
  lot: { select: { lot_id: true, lot_no: true } },
  supplier: { select: { partner_id: true, partner_code: true, partner_name: true } },
  shipment_request: { select: { shipment_request_id: true, shipment_request_no: true } },
} satisfies Prisma.inspection_request_manualSelect;

type LinkRow = Prisma.inspection_request_manualGetPayload<{ select: typeof LINK_SELECT }>;
export type ManualLinkView = ReturnType<typeof manualLinkView>;

/** 수동 의뢰의 연결 — 의뢰 행의 LOT · W/O 칸은 비어 있어 표시 칸(`inspectionRequestDisplays`)을 이 값으로 덮는다. */
export function manualLinkView(link: LinkRow) {
  return omitEmpty({
    lotId: link.lot === null ? undefined : Number(link.lot.lot_id),
    lotNo: link.lot?.lot_no ?? null,
    workOrderId: link.work_order_id === null ? undefined : Number(link.work_order_id),
    processId: link.process === null ? null : Number(link.process.process_id),
    processName: link.process?.process_name ?? null,
    productionLineId: link.production_line === null ? null : Number(link.production_line.production_line_id),
    productionLineName: link.production_line?.line_name ?? null,
    supplierId: link.supplier === null ? null : Number(link.supplier.partner_id),
    supplierCode: link.supplier?.partner_code ?? null,
    supplierName: link.supplier?.partner_name ?? null,
    shipmentRequestId: link.shipment_request === null ? null : Number(link.shipment_request.shipment_request_id),
    shipmentRequestNo: link.shipment_request?.shipment_request_no,
  });
}

/** 수동 의뢰 여럿의 연결 — 의뢰 id → 화면 칸. 수동이 아닌 의뢰는 빠진다. */
export async function manualLinkViews(
  prisma: PrismaService,
  rows: readonly { inspection_request_id: bigint; target_type_code: string }[],
): Promise<Map<bigint, ReturnType<typeof manualLinkView>>> {
  const ids = rows.filter((row) => row.target_type_code === MANUAL_TARGET).map((row) => row.inspection_request_id);
  if (ids.length === 0) return new Map();
  const links = await prisma.inspection_request_manual.findMany({ where: { inspection_request_id: { in: ids } }, select: LINK_SELECT });
  return new Map(links.map((link) => [link.inspection_request_id, manualLinkView(link)]));
}

/** 상세 — 연결 칸과 결과(회차 순). 수동이 아니면 `undefined`. */
export async function manualRequestDetail(
  prisma: PrismaService,
  row: { inspection_request_id: bigint; target_type_code: string },
): Promise<(Partial<ManualLinkView> & { results: InspectionRequestResultView[] }) | undefined> {
  if (row.target_type_code !== MANUAL_TARGET) return undefined;
  const [links, results] = await Promise.all([
    manualLinkViews(prisma, [row]),
    prisma.inspection_result.findMany({ where: { inspection_request_id: row.inspection_request_id }, orderBy: { inspection_round: 'asc' }, select: RESULT_SELECT }),
  ]);
  const reasonNames = await reinspectionReasonNames(prisma, results);
  return { ...links.get(row.inspection_request_id), results: results.map((result) => resultView(result, reasonNames)) };
}
