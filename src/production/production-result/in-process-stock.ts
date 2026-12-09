import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { InventoryPostingService, PostingLine, inProcessQty, lockInProcessRows, takeInProcess } from '../../core/inventory-posting';
import { Tx } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';

/** 재공 재고를 잡는 원장의 거래 유형 — 원천은 그 실적(`PRODUCTION_RESULT`)이다. 입고 전표는 사람이 창고에 넣을 때만 생긴다. */
export const PRODUCTION_OUTPUT_TRANSACTION = 'PRODUCTION_OUTPUT';
const RESULT_DOCUMENT = 'PRODUCTION_RESULT';
const OWNERSHIP = 'OWNED';

/** 한 LOT 의 재공 수량 변화 — 양수면 재공에 더하고(실적·정정으로 늘어난 양품), 음수면 재공에서 뺀다(정정으로 줄어든 양품). */
export interface InProcessChange {
  lotId: bigint;
  qty: Prisma.Decimal;
}

export interface InProcessOutput {
  workOrderId: number;
  productionResultId: bigint;
  productionResultNo: string;
  changes: readonly InProcessChange[];
  uomId: bigint;
  occurredAt: Date;
  /** 단말이 보낸 영업일. 없으면 실적 시각의 공장 현지 날짜다 — 수신 시각이 아니라 재전송이 날짜를 바꾸지 않는다(C-8). */
  businessDate: string | undefined;
  /** 정정이면 정정 대상 실적 — 그 실적이 전기한 영업일을 잇는다(정정은 같은 사건의 보정이고 영업일을 받지 않는다). */
  correctsResultId?: bigint;
  appUserId: number | undefined;
}

/**
 * 실적이 배분한 양품을 W/O 의 재공 위치에 재고로 잡는다(사용자 결정 2026-12-08 — 창고에 넣기 전까지는 재공에 있다).
 * 정정은 LOT 마다 바뀐 만큼만 더하거나 뺀다. 재공 위치가 없는 W/O 는 아무것도 하지 않는다 — 그 W/O 의 생산품은
 * 지금처럼 제품 입고 때 재고가 처음 생긴다.
 * ⭐ LOT 판정을 «옮긴 뒤»에 부른다 — 더하는 잔액의 품질 칸은 그 순간의 LOT 상태(정상·검사 대기)다.
 */
export async function postInProcessStock(tx: Tx, posting: InventoryPostingService, output: InProcessOutput): Promise<void> {
  const changes = output.changes.filter((change) => !change.qty.isZero());
  if (changes.length === 0) return;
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
    where: { lot_id: { in: changes.map((change) => change.lotId) } },
    select: { lot_id: true, status_code: true, uom_id: true },
  });
  const statusOf = new Map(lots.map((lot) => [lot.lot_id, lot.status_code]));
  // 재고 수량은 LOT 단위로 센다 — 다른 단위의 실적을 그대로 실으면 한 LOT 의 잔액에 두 단위가 섞인다.
  if (lots.some((lot) => lot.uom_id !== output.uomId)) {
    throw one(field('uomId', ERROR_CODE.INVALID, '재공 재고를 잡는 W/O 의 실적 단위는 생산 LOT 의 단위와 같아야 합니다.'));
  }
  const line = (lotId: bigint, qty: Prisma.Decimal): Pick<PostingLine, 'itemId' | 'lotId' | 'qty' | 'uomId' | 'ownershipTypeCode'> => ({
    itemId: Number(workOrder.item_id), lotId: Number(lotId), qty: qty.toNumber(), uomId: Number(output.uomId), ownershipTypeCode: OWNERSHIP,
  });
  const rows = await lockInProcessRows(tx, changes.filter((change) => change.qty.isNegative()).map((change) => change.lotId));
  const lines = changes.flatMap((change): PostingLine[] => {
    if (change.qty.isPositive()) {
      return [{
        ...line(change.lotId, change.qty),
        to: {
          warehouseId: Number(location.warehouse_id), locationId: Number(location.location_id),
          qualityStatusCode: statusOf.get(change.lotId) as string, inventoryStatusCode: 'AVAILABLE',
        },
      }];
    }
    // 재공에서 이미 나간 양(투입·제품 입고)은 정정의 LOT 이력 검사가 먼저 막는다 — 여기 걸리는 것은 재고 이동·조정으로 재공을 떠난 양이다.
    const takes = takeInProcess(rows.get(change.lotId), change.qty.abs());
    if (takes === null) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [{
        scope: 'screen', code: ERROR_CODE.STATE_LOCKED,
        message: `재공에 남은 수량(${inProcessQty(rows.get(change.lotId)).toString()})보다 많이 줄일 수 없습니다. 재공에서 옮긴 재고를 되돌린 뒤 정정해 주세요.`,
      }]);
    }
    return takes.map((take) => ({ ...line(change.lotId, take.qty), from: take.from }));
  });
  const posted = await posting.post(tx, {
    businessDate: output.businessDate
      ?? (await postedBusinessDate(tx, output.correctsResultId))
      ?? localDate(output.occurredAt, plant.timezone_code),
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
    lines,
  });
  if (posted.alreadyPosted) throw new Error(`재공 원장이 이미 있다: 실적 ${output.productionResultId}`);
}

/** 정정 대상 실적이 재공에 전기한 영업일 — 전기한 적이 없으면(배분 없던 실적) undefined. */
async function postedBusinessDate(tx: Tx, productionResultId: bigint | undefined): Promise<string | undefined> {
  if (productionResultId === undefined) return undefined;
  const row = await tx.inventory_transaction.findFirst({
    where: {
      source_document_type_code: RESULT_DOCUMENT, source_document_id: productionResultId, transaction_type_code: PRODUCTION_OUTPUT_TRANSACTION,
    },
    orderBy: { inventory_transaction_id: 'desc' },
    select: { business_date: true },
  });
  return row?.business_date.toISOString().slice(0, 10);
}
