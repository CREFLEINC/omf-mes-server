import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { InspectionMeasurementInput } from './inspection-result-write-input';
import { assertCodes } from './inspection-result-write-rules';
import { CONFIRMED, assertConfirmedShape, assertMeasurementValues, assertQuantityBounds } from './inspection-rules';

/** 계약 `InspectionRequestManualCreate`(사용자 결정 2026-12-15). */
export interface InspectionRequestManualCreate {
  inspectionTypeCode: ManualInspectionType;
  itemId: number;
  lotId?: number;
  processId?: number;
  workOrderId?: number;
  productionLineId?: number;
  supplierId?: number;
  shipmentRequestId?: number;
  inspectionPlanVersionId?: number;
  targetQty: number;
  uomId: number;
  inspectedQty: number;
  acceptedQty: number;
  rejectedQty: number;
  heldQty: number;
  overallJudgmentCode: string;
  inspectedAt: string;
  measurements?: InspectionMeasurementInput[];
  remarks?: string;
}

export type ManualInspectionType = 'IQC' | 'PQC' | 'OQC';

/** 수동 등록 의뢰의 대상 유형 — 짝 id 는 자기 의뢰 id 다. */
export const MANUAL_TARGET = 'MANUAL';

/** 종류별 화면 — 경로 권한은 셋 중 하나면 지나가서 여기서 다시 본다. */
const SCREEN_OF: Record<ManualInspectionType, string> = { IQC: 'W-01-01', PQC: 'W-03-11', OQC: 'W-04-03' };

/** 종류마다 받는 연결 칸 — 다른 종류의 칸을 실으면 400(사용자 결정 2026-12-15). */
type LinkField = 'processId' | 'workOrderId' | 'productionLineId' | 'supplierId' | 'shipmentRequestId';
const LINKS_OF: Record<ManualInspectionType, readonly LinkField[]> = {
  IQC: ['supplierId'],
  PQC: ['processId', 'workOrderId', 'productionLineId'],
  OQC: ['shipmentRequestId'],
};
const ALL_LINKS: readonly LinkField[] = ['processId', 'workOrderId', 'productionLineId', 'supplierId', 'shipmentRequestId'];

export function assertManualPermission(type: ManualInspectionType, permissions: readonly string[]): void {
  if (permissions.includes(SCREEN_OF[type])) return;
  throw new ContractException(HttpStatus.FORBIDDEN, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '이 검사 종류를 등록할 권한이 없습니다.' },
  ]);
}

/** 본문 모양 — 형·필수·enum 은 계약 가드가 이미 봤다. 여기는 계약이 못 적는 규칙이다. */
export async function assertManualShape(prisma: PrismaService, body: InspectionRequestManualCreate): Promise<void> {
  const errors: ErrorItem[] = ALL_LINKS.filter((name) => body[name] !== undefined && !LINKS_OF[body.inspectionTypeCode].includes(name))
    .map((name) => field(name, ERROR_CODE.INVALID, '이 검사 종류에는 넣을 수 없는 칸입니다.'));
  if (body.inspectionTypeCode === 'PQC' && body.processId === undefined) {
    errors.push(field('processId', ERROR_CODE.REQUIRED, 'PQC 는 공정이 필요합니다.'));
  }
  if (body.inspectionPlanVersionId === undefined && (body.measurements ?? []).length > 0) {
    errors.push(field('measurements', ERROR_CODE.INVALID, '검사 기준이 없으면 측정치를 넣을 수 없습니다.'));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  assertQuantityBounds(body);
  assertConfirmedShape({ ...body, statusCode: CONFIRMED });
  assertMeasurementValues(body.measurements);
  await assertCodes(prisma, CONFIRMED, body.overallJudgmentCode, body.measurements);
}

/** 참조가 실재하는가 · LOT 품목 · 검사 기준이 품목 · 종류 · 공정과 맞는가 · 측정 항목이 그 기준의 것인가. */
export async function assertManualReferences(prisma: PrismaService, body: InspectionRequestManualCreate): Promise<void> {
  const id = (value: number | undefined) => (value === undefined ? undefined : BigInt(value));
  const [item, uom, lot, process, workOrder, line, supplier, shipment, plan] = await Promise.all([
    prisma.item.count({ where: { item_id: body.itemId } }),
    prisma.uom.count({ where: { uom_id: body.uomId } }),
    body.lotId === undefined ? null : prisma.lot.findUnique({ where: { lot_id: id(body.lotId) }, select: { item_id: true } }),
    body.processId === undefined ? 1 : prisma.process.count({ where: { process_id: id(body.processId) } }),
    body.workOrderId === undefined ? 1 : prisma.work_order.count({ where: { work_order_id: id(body.workOrderId) } }),
    body.productionLineId === undefined ? 1 : prisma.production_line.count({ where: { production_line_id: id(body.productionLineId) } }),
    body.supplierId === undefined ? 1 : prisma.partner.count({ where: { partner_id: id(body.supplierId) } }),
    body.shipmentRequestId === undefined ? 1 : prisma.shipment_request.count({ where: { shipment_request_id: id(body.shipmentRequestId) } }),
    body.inspectionPlanVersionId === undefined ? null : prisma.inspection_plan_version.findUnique({
      where: { inspection_plan_version_id: id(body.inspectionPlanVersionId) },
      select: {
        status_code: true,
        inspection_plan: { select: { item_id: true, process_id: true, inspection_type_code: true } },
        inspection_item_spec: { select: { inspection_item_spec_id: true } },
      },
    }),
  ]);
  const missing: [boolean, string, string][] = [
    [item === 0, 'itemId', '없는 품목입니다.'],
    [uom === 0, 'uomId', '없는 단위입니다.'],
    [process === 0, 'processId', '없는 공정입니다.'],
    [workOrder === 0, 'workOrderId', '없는 MES W/O 입니다.'],
    [line === 0, 'productionLineId', '없는 라인입니다.'],
    [supplier === 0, 'supplierId', '없는 공급사입니다.'],
    [shipment === 0, 'shipmentRequestId', '없는 출하작업지시입니다.'],
  ];
  const errors = missing.filter(([gone]) => gone).map(([, name, message]) => field(name, ERROR_CODE.INVALID, message));
  if (body.lotId !== undefined) {
    if (lot === null) errors.push(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    else if (lot.item_id !== BigInt(body.itemId)) errors.push(field('lotId', ERROR_CODE.INVALID, 'LOT 의 품목이 검사 품목과 다릅니다.'));
  }
  if (body.inspectionPlanVersionId !== undefined) errors.push(...planErrors(body, plan));
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

type PlanRow = {
  status_code: string;
  inspection_plan: { item_id: bigint | null; process_id: bigint | null; inspection_type_code: string };
  inspection_item_spec: { inspection_item_spec_id: bigint }[];
} | null;

function planErrors(body: InspectionRequestManualCreate, plan: PlanRow): ErrorItem[] {
  if (plan === null) return [field('inspectionPlanVersionId', ERROR_CODE.INVALID, '없는 검사기준 버전입니다.')];
  const header = plan.inspection_plan;
  // 공정이 빈 기준은 그 품목의 모든 공정에 쓴다 — 공정이 적힌 기준만 공정을 맞춰 본다.
  const mismatch = plan.status_code !== CONFIRMED || header.item_id !== BigInt(body.itemId) ||
    header.inspection_type_code !== body.inspectionTypeCode ||
    (header.process_id !== null && body.processId !== undefined && header.process_id !== BigInt(body.processId));
  if (mismatch) return [field('inspectionPlanVersionId', ERROR_CODE.INVALID, '검사 기준이 품목·검사 종류·공정과 맞지 않습니다.')];
  const specs = new Set(plan.inspection_item_spec.map((spec) => spec.inspection_item_spec_id));
  return (body.measurements ?? []).flatMap((measurement, index) => specs.has(BigInt(measurement.inspectionItemSpecId))
    ? []
    : [field(`measurements[${index}].inspectionItemSpecId`, ERROR_CODE.INVALID, '이 검사 기준의 항목이 아닙니다.')]);
}

/** 본문의 연결 칸 → 수동 표(`inspection_request_manual`) 칸. */
export function manualLinkColumns(body: InspectionRequestManualCreate) {
  const id = (value: number | undefined) => (value === undefined ? null : BigInt(value));
  return {
    process_id: id(body.processId),
    work_order_id: id(body.workOrderId),
    production_line_id: id(body.productionLineId),
    lot_id: id(body.lotId),
    supplier_id: id(body.supplierId),
    shipment_request_id: id(body.shipmentRequestId),
  };
}
