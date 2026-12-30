import { Prisma } from '@prisma/client';

import { InventoryPostingService, PostingEndpoint, PostingInput } from '../../core/inventory-posting';
import { erpProductOrders } from '../../core/lot';
import { inProcessSourcesWithin } from './in-process-source';
import { assertProducedQtyWithin } from './produced-qty-limit';

/**
 * 입고 «처리» 한 트랜잭션 — 전표 · 라인 · 원장 전기 · 잔액 · 적치 지시.
 *
 * ⭐ 「입고 전표 생성과 전기가 한 번에 일어난다」(계약 · W-01-10 §5-4 · 공유계약 B-8).
 * 화면이 「입고 처리」 한 버튼이므로 `:confirm`·`:post` 로 쪼개지 않는다.
 *
 * ⛔ **적치 «완료»는 이 트랜잭션 밖이다** — 「입고만 성공하고 적치가 남는 상태는 오류가
 * 아니라 표현 가능한 상태」(계약). 여기서는 지시를 «만들기»만 한다.
 *
 * ⛔ **LOT 보류를 풀지 않는다.** 「LOT 재고 상태(보류→가용)」와 「의심자재 보류 기록
 * (`trace.lot_hold`)」은 다른 축이고, 뒤의 것은 `W-03-02` 소관이다(설계팀 회신 2026-09-05 ·
 * 되돌림 §Z-8). 「LOT 재고 상태 전이」는 라인이 실어 보낸 `inventoryStatusCode` 로
 * **전기하는 것 자체**다 — 따로 고칠 LOT 컬럼이 없다.
 */

/** 원장 한 줄의 «성격». 계약이 넷으로 닫았다 — 늘리려면 계약을 고친다. */
const SOURCE_DOCUMENT_TYPE = 'GOODS_RECEIPT';
/** 생성과 전기가 같은 순간이라 `REGISTERED` 로 머무는 자리가 없다. */
export const POSTED = 'POSTED';
const PUTAWAY_PENDING = 'PENDING';
const PRODUCT_RECEIPT = 'PRODUCT';
/**
 * ⚠ **요청이 소유 구분을 싣지 않는다.** 잔량 차원(`uq_inventory_balance_dim`)에는 그 축이
 * 있는데 `GoodsReceiptLineCreate` 에는 칸이 없어 서버가 고를 수밖에 없다. 자사소유로 둔다 —
 * 고객지급품·위탁재고 입고는 이 값이 틀리므로 계약이 칸을 열면 그때 화면이 보낸다.
 */
const OWNERSHIP = 'OWNED';

export interface GoodsReceiptLineCreate {
  inboundReceiptLineId?: number | null;
  itemId: number;
  lotId: number;
  receiptQty: number;
  uomId: number;
  qualityStatusCode: string;
  inventoryStatusCode: string;
  destinationLocationId: number;
  originalShipmentLotAllocationId?: number | null;
  /** PDA 지시 없는 적치의 적치 방식(`GOODS_RECEIPT_PUTAWAY_MODE` · 피처 009). 그 밖의 입고는 싣지 않는다(NULL). */
  putawayModeCode?: string | null;
}

/** 요청 본문의 라인 — 제품 입고는 두 상태를 서버가 LOT 판정으로 채우므로(`product-receipt-status.ts`) 비어 올 수 있다. */
export type GoodsReceiptRequestLine = Omit<GoodsReceiptLineCreate, 'qualityStatusCode' | 'inventoryStatusCode'>
  & Partial<Pick<GoodsReceiptLineCreate, 'qualityStatusCode' | 'inventoryStatusCode'>>;

export type GoodsReceiptRequest = Omit<GoodsReceiptCreate, 'lines'> & { lines: GoodsReceiptRequestLine[] };

export interface GoodsReceiptCreate {
  receiptTypeCode: string;
  plantId: number;
  warehouseId: number;
  receiptDatetime: string;
  sourceDocumentTypeCode?: string | null;
  sourceDocumentId?: number | null;
  reasonCode?: string | null;
  remarks?: string | null;
  businessDate: string;
  lines: GoodsReceiptLineCreate[];
  /** PDA 지시 없는 적치의 작업자·단말(피처 011). 그 밖의 입고는 싣지 않는다(NULL). */
  putawayActor?: { workerId: bigint; terminalId: bigint } | null;
}

/**
 * ⛔ 번호 둘은 **밖에서 뽑아 받는다** — 채번 카운터가 이 트랜잭션에 걸리면 같은
 * (유형·영업일) 입고가 전기·잔액·적치까지 한 줄로 서고, 롤백이 번호를 되돌려 호출자의
 * 재시도가 «같은 번호»를 다시 뽑는다(I-2.md R-2). `putawayNos` 는 **라인 수만큼** —
 * 적치 지시는 라인마다 하나다.
 *
 * ⭐⭐ **`putawayNos` 가 `null` 이면 적치 지시를 «만들지 않는다»**(I-23 PR ⑤ 가 더했다).
 * 긴급 직행 출하(`W-04-05`)는 **창고 경유를 건너뛰는** 경로라 장부상 입고 직후 그대로 나간다 —
 * 지시를 만들면 **현장 작업자가 `W-01-12` 에서 «유령 작업»을 본다**(물건이 이미 없다).
 * ⛔ 빈 배열로 대신하지 마라 — `putawayNos[index]` 가 `undefined` 가 되어 NOT NULL 위반 500 이다.
 */
export async function postReceipt(
  tx: Prisma.TransactionClient,
  posting: InventoryPostingService,
  input: GoodsReceiptCreate,
  appUserId: number | undefined,
  receiptNo: string,
  putawayNos: string[] | null,
): Promise<bigint> {
  // 재공 W/O 의 생산 LOT 은 재공에서 꺼내 옮긴다 — 재공에 남은 만큼만(넘으면 400). 그 밖의 LOT 은 출발 끝이 없다.
  const sources = await inProcessSourcesWithin(tx, input);
  await assertProducedQtyWithin(tx, input);
  const receipt = await tx.goods_receipt.create({
    data: {
      goods_receipt_no: receiptNo,
      receipt_type_code: input.receiptTypeCode,
      plant_id: input.plantId,
      warehouse_id: input.warehouseId,
      receipt_datetime: new Date(input.receiptDatetime),
      status_code: POSTED,
      source_document_type_code: input.sourceDocumentTypeCode ?? null,
      source_document_id: input.sourceDocumentId ?? null,
      reason_code: input.reasonCode ?? null,
      remarks: input.remarks ?? null,
      putaway_worker_id: input.putawayActor?.workerId ?? null,
      putaway_terminal_id: input.putawayActor?.terminalId ?? null,
      created_by: appUserId == null ? null : BigInt(appUserId),
    },
  });

  const lines: bigint[] = [];
  for (const [index, line] of input.lines.entries()) {
    const created = await tx.goods_receipt_line.create({
      data: {
        goods_receipt_id: receipt.goods_receipt_id,
        line_no: index + 1,
        inbound_receipt_line_id: line.inboundReceiptLineId ?? null,
        item_id: line.itemId,
        lot_id: line.lotId,
        receipt_qty: line.receiptQty,
        uom_id: line.uomId,
        quality_status_code: line.qualityStatusCode,
        inventory_status_code: line.inventoryStatusCode,
        destination_location_id: line.destinationLocationId,
        original_shipment_lot_allocation_id: line.originalShipmentLotAllocationId ?? null,
        putaway_mode_code: line.putawayModeCode ?? null,
        created_by: appUserId == null ? null : BigInt(appUserId),
      },
    });
    lines.push(created.goods_receipt_line_id);
  }

  // ⛔ 재고를 바꾸는 유일한 길이다 — 도메인이 `inventory_balance` 를 직접 쓰지 않는다.
  const posted = await posting.post(tx, {
    ...postingInputOf(input, receipt.goods_receipt_id, receiptNo, appUserId, sources),
    ...((await awayFromErpWarehouse(tx, input)) ? { erpMove: true } : {}),
  });

  // posting 은 라인을 받은 «순서»대로 `line_no` 를 매긴다 — 그래서 자리로 짝지을 수 있다.
  const ledger = await tx.inventory_transaction_line.findMany({
    where: {
      inventory_transaction_id: posted.inventoryTransactionId,
      business_date: new Date(`${input.businessDate}T00:00:00.000Z`),
    },
    orderBy: { line_no: 'asc' },
    select: { inventory_transaction_line_id: true },
  });
  // 전표 번호가 유일하고 멱등키가 거기서 나오므로 흡수가 일어날 수 없다. 그래도 어긋나면
  // 라인이 «남의 원장»을 가리키게 되므로, 조용히 어긋나느니 트랜잭션을 되돌린다.
  if (ledger.length !== lines.length) {
    throw new Error(`원장 라인 수가 입고 라인과 다르다: ${ledger.length} ≠ ${lines.length}`);
  }

  for (const [index, goodsReceiptLineId] of lines.entries()) {
    await tx.goods_receipt_line.update({
      where: { goods_receipt_line_id: goodsReceiptLineId },
      data: { inventory_transaction_line_id: ledger[index].inventory_transaction_line_id },
    });
    if (putawayNos === null) continue;
    await createPutawayTask(
      tx,
      input.lines[index],
      goodsReceiptLineId,
      putawayNos[index],
      appUserId,
    );
  }

  return receipt.goods_receipt_id;
}

/** 입고 한 건의 원장 전기 — 한 건(`postReceipt`)과 여러 건(`receipt-posting-many.ts`)이 같은 모양으로 남긴다. */
export function postingInputOf(
  input: GoodsReceiptCreate, goodsReceiptId: bigint, receiptNo: string, appUserId: number | undefined, sources: readonly (PostingEndpoint | undefined)[] = [],
): PostingInput {
  return {
    businessDate: input.businessDate,
    // ⛔ 영업일은 클라이언트가 보낸 값이다(C-8). `occurredAt` 은 그것과 «다른» 축 —
    //    실제로 일어난 시각이라 입고 일시를 그대로 쓴다.
    occurredAt: new Date(input.receiptDatetime),
    transactionTypeCode: SOURCE_DOCUMENT_TYPE,
    // 전표 번호를 그대로 원장 번호로 쓴다: 채번이 하나면 두 표를 사람이 맞대 볼 수 있다.
    transactionNo: receiptNo,
    statusCode: POSTED,
    plantId: input.plantId,
    sourceDocumentTypeCode: SOURCE_DOCUMENT_TYPE,
    sourceDocumentId: Number(goodsReceiptId),
    idempotencyKey: `${SOURCE_DOCUMENT_TYPE}:${receiptNo}`,
    createdBy: appUserId,
    // 도착지만 있고 출발지가 없다 — 그것이 「들어왔다」의 표현이다(원장은 유형 표를 두지 않는다).
    // 재공에 있던 LOT 만 출발지(재공)가 있다 — 「재공에서 창고로 옮겼다」.
    lines: input.lines.map((line, index) => ({
      ...(sources[index] === undefined ? {} : { from: sources[index] }),
      itemId: line.itemId,
      lotId: line.lotId,
      qty: line.receiptQty,
      uomId: line.uomId,
      to: {
        warehouseId: input.warehouseId,
        locationId: line.destinationLocationId,
        qualityStatusCode: line.qualityStatusCode,
        inventoryStatusCode: line.inventoryStatusCode,
      },
      ownershipTypeCode: OWNERSHIP,
    })),
  };
}

/**
 * 만든 제품을 ERP W/O 의 창고가 아닌 곳에 넣는가 — ERP 는 생산입고를 ERP W/O 의 창고에 넣으므로, 실제 창고로 옮긴 것을 재고이동으로
 * 보낸다(사용자 결정 2026-12-25). 같은 창고면 보낼 것이 없어 넣지 않는다.
 */
async function awayFromErpWarehouse(tx: Prisma.TransactionClient, input: GoodsReceiptCreate): Promise<boolean> {
  if (input.receiptTypeCode !== PRODUCT_RECEIPT) return false;
  const orders = [...(await erpProductOrders(tx, input.lines.map((line) => BigInt(line.lotId)))).values()];
  if (orders.length === 0) return false;
  const warehouse = await tx.warehouse.findUniqueOrThrow({
    where: { warehouse_id: BigInt(input.warehouseId) }, select: { warehouse_code: true, plant_id: true },
  });
  return orders.some((order) => order.warehouseCode !== warehouse.warehouse_code || order.plantId !== warehouse.plant_id);
}

/**
 * 라인마다 적치 지시 하나. 「적치 지시는 라인마다 서버가 함께 만들고, 응답의
 * `GoodsReceiptLine.putawayTaskId` 가 그 식별자를 싣는다」(계약).
 *
 * 둘 곳은 지시에 저장하지 않는다 — 지시를 읽을 때 보관 품목으로 계산한다(`allowed-locations.ts` · 사용자 결정
 * 2026-10-29 적치 규칙 제거). 라인이 보낸 `destinationLocationId` 는 「입고 전기 시점의 장부 위치」이지 적치 판정이
 * 아니다 — 그래서 그 값은 «출발지»(`from_location_id`)가 된다.
 */
async function createPutawayTask(
  tx: Prisma.TransactionClient,
  line: GoodsReceiptLineCreate,
  goodsReceiptLineId: bigint,
  putawayTaskNo: string,
  appUserId: number | undefined,
): Promise<void> {
  await tx.putaway_task.create({
    data: {
      putaway_task_no: putawayTaskNo,
      goods_receipt_line_id: goodsReceiptLineId,
      item_id: line.itemId,
      lot_id: line.lotId,
      task_qty: line.receiptQty,
      uom_id: line.uomId,
      from_location_id: line.destinationLocationId,
      // 두 칸은 다음 릴리스에 지운다(#898).
      recommended_location_id: null,
      applied_putaway_rule_id: null,
      // 적치에 담당자를 두지 않는다(omf-all-around#26 · 2026-09-19 사용자 결정) — 입고 화면
      // W-01-10 에 담당자 칸이 없어 처리 계정의 연결 작업자로 채웠는데, 관리웹 계정엔 연결이
      // 없어 늘 비었고 모바일 「내 담당」 목록에서 지시가 사라졌다. 단말 공장의 대기 지시를 누구나 소화한다.
      assigned_worker_id: null,
      status_code: PUTAWAY_PENDING,
      created_by: appUserId == null ? null : BigInt(appUserId),
    },
  });
}
