import { ERROR_CODE, field, one } from '../../common/errors';
import { InventoryPostingService } from '../../core/inventory-posting';
import { Tx } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { ResultLotAllocation } from './production-result-rules';

/** 재공 재고를 잡는 원장의 거래 유형 — 원천은 그 실적(`PRODUCTION_RESULT`)이다. 입고 전표는 사람이 창고에 넣을 때만 생긴다. */
export const PRODUCTION_OUTPUT_TRANSACTION = 'PRODUCTION_OUTPUT';
const RESULT_DOCUMENT = 'PRODUCTION_RESULT';

export interface InProcessOutput {
  workOrderId: number;
  productionResultId: bigint;
  productionResultNo: string;
  allocations: readonly ResultLotAllocation[];
  uomId: number;
  occurredAt: Date;
  /** 단말이 보낸 영업일. 없으면 실적 시각의 공장 현지 날짜다 — 수신 시각이 아니라 재전송이 날짜를 바꾸지 않는다(C-8). */
  businessDate: string | undefined;
  appUserId: number | undefined;
}

/**
 * 실적이 배분한 양품을 W/O 의 재공 위치에 재고로 잡는다(사용자 결정 2026-12-08 — 창고에 넣기 전까지는 재공에 있다).
 * 재공 위치가 없는 W/O 는 아무것도 하지 않는다 — 그 W/O 의 생산품은 지금처럼 제품 입고 때 재고가 처음 생긴다.
 * ⭐ LOT 판정을 «옮긴 뒤»에 부른다 — 잔액의 품질 칸은 그 순간의 LOT 상태(정상·검사 대기)다.
 */
export async function postInProcessStock(tx: Tx, posting: InventoryPostingService, output: InProcessOutput): Promise<void> {
  if (output.allocations.length === 0) return;
  const workOrder = await tx.work_order.findUniqueOrThrow({
    where: { work_order_id: BigInt(output.workOrderId) },
    select: {
      item_id: true,
      in_process_location: {
        select: { location_id: true, warehouse_id: true, warehouse: { select: { plant: { select: { plant_id: true, timezone_code: true } } } } },
      },
    },
  });
  const location = workOrder.in_process_location;
  if (location === null) return;
  const plant = location.warehouse.plant;
  if (plant === null) throw new Error(`재공 위치 ${location.location_id} 의 창고에 공장이 없다`);
  const lots = await tx.lot.findMany({
    where: { lot_id: { in: output.allocations.map((allocation) => BigInt(allocation.lotId)) } },
    select: { lot_id: true, status_code: true, uom_id: true },
  });
  const lotOf = new Map(lots.map((lot) => [lot.lot_id, lot]));
  // 재고 수량은 LOT 단위로 센다 — 다른 단위의 실적을 그대로 실으면 한 LOT 의 잔액에 두 단위가 섞인다.
  if (lots.some((lot) => lot.uom_id !== BigInt(output.uomId))) {
    throw one(field('uomId', ERROR_CODE.INVALID, '재공 재고를 잡는 W/O 의 실적 단위는 생산 LOT 의 단위와 같아야 합니다.'));
  }
  const posted = await posting.post(tx, {
    businessDate: output.businessDate ?? localDate(output.occurredAt, plant.timezone_code),
    occurredAt: output.occurredAt,
    transactionTypeCode: PRODUCTION_OUTPUT_TRANSACTION,
    // 실적 번호를 그대로 원장 번호로 쓴다 — 두 표를 사람이 맞대 볼 수 있다(입고 전표와 같은 방식).
    transactionNo: output.productionResultNo,
    statusCode: 'POSTED',
    plantId: Number(plant.plant_id),
    sourceDocumentTypeCode: RESULT_DOCUMENT,
    sourceDocumentId: Number(output.productionResultId),
    idempotencyKey: `${PRODUCTION_OUTPUT_TRANSACTION}:${output.productionResultId}`,
    ...(output.appUserId === undefined ? {} : { createdBy: output.appUserId }),
    lines: output.allocations.map((allocation) => ({
      itemId: Number(workOrder.item_id),
      lotId: allocation.lotId,
      qty: allocation.allocatedQty,
      uomId: output.uomId,
      to: {
        warehouseId: Number(location.warehouse_id),
        locationId: Number(location.location_id),
        qualityStatusCode: (lotOf.get(BigInt(allocation.lotId)) as { status_code: string }).status_code,
        inventoryStatusCode: 'AVAILABLE',
      },
      ownershipTypeCode: 'OWNED',
    })),
  });
  if (posted.alreadyPosted) throw new Error(`재공 원장이 이미 있다: 실적 ${output.productionResultId}`);
}
