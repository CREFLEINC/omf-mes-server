import { Prisma } from '@prisma/client';

import { NumberingService } from '../../core/numbering/numbering.service';
import { findInspectionPlanVersion, inspectionPlanMissing, planDefaultSkip, resolveInspectionPlanVersionOrNone } from '../../core/quality/inspection-plan-version';

/** 출하검사. 의뢰·결과·판정이 모두 이 문자열로 묶인다(`shipment-oqc.ts` 와 같은 값). */
const OQC = 'OQC';
/** 채번 키 — 접두어 `IRQ`(`numbering.service.ts`). */
const INSPECTION_REQUEST_DOCUMENT_TYPE = 'INSPECTION_REQUEST';
/** 의뢰가 서는 첫 상태(시드 `INSPECTION_REQUEST_STATUS`). IQC 선례와 같다. */
const REQUESTED = 'REQUESTED';
const SKIPPED = 'SKIPPED';
/** 생략 근거 — 기준의 기본 생략(omf-all-around#212). 결재 승인 실행은 `APPROVAL` 이다. */
const DEFAULT_SKIP = 'DEFAULT';

/** 편성 본문에서 이 모듈이 보는 것만. */
export interface OqcRequestLine {
  /** 출고 창고 — 공장을 정한다. 비면 공장을 모른다. */
  warehouseId?: number | null;
  itemId: number;
  uomId: number;
  allocatedQty: number;
  shippingInspectionRequired: boolean;
}

/** 트랜잭션 «밖»에서 다 마친 한 건. 안에서는 그대로 INSERT 하기만 한다. */
export interface PreparedOqcRequest {
  requestNo: string;
  itemId: number;
  uomId: number;
  targetQty: number;
  /** 품목 전용 기준이 없으면 `null` — 그 의뢰는 생략이다(omf-all-around#366). */
  planVersionId: bigint | null;
  /** 고른 기준이 「기본 생략」이거나 기준이 없다 — 의뢰를 생략(SKIPPED · 근거 DEFAULT)으로 세운다. 관문이 합격으로 읽는다(omf-all-around#212 · #366). */
  defaultSkip: boolean;
}

/**
 * 편성이 만들 OQC 의뢰를 **품목별로** 묶는다.
 *
 * ⭐ **왜 품목별인가.** 편성 시점에는 LOT 이 아직 없다 — 예약은 `:pick` 이 건다. 그래서
 * 의뢰는 헤더 대상(`SHIPMENT_REQUEST` · `lot_id` null)일 수밖에 없는데, 물리가
 * `item_id`·`uom_id`·`target_qty` 를 NOT NULL 로 요구한다. 헤더에는 그 셋이 없으므로
 * 품목이 여럿이면 의뢰도 여럿이 된다.
 *
 * ⚠ **의도된 거친 판정.** 헤더 대상 의뢰 하나는 그 지시의 «모든» 필수 라인을 물들인다
 * (`shipment-inspection.ts` 의 `targetsLine` — `target_id` 가 지시이고 `lot_id` 가 null이면
 * 라인을 가리지 않는다). 그래서 품목별로 나눠 만들어도 서로의 라인까지 함께 물들여,
 * 실질은 「전 의뢰 합격 = 전 라인 PASSED」가 된다. 품목 하나가 떨어지면 전 라인이 막히는
 * 쪽이라 안전한 방향이고, 설계 문의 195 ②가 이 동작을 묻고 있어 선행 구현으로 확정한다.
 *
 * ⛔ **`uom_id` 는 그 품목의 «첫» 필수 라인 것을 쓴다.** 한 품목이 라인마다 다른 단위로
 * 오면 수량 합이 단위를 섞게 되는데, 그 경우를 막을 근거가 계약에 없다 — 실제로 섞여
 * 들어오면 검사 수량이 뜻을 잃으므로, 그때는 이 자리에 단위별 분할을 더해야 한다.
 */
export function groupOqcLines(lines: OqcRequestLine[]): Map<number, { uomId: number; qty: number }> {
  const byItem = new Map<number, { uomId: number; qty: number }>();
  for (const line of lines) {
    if (!line.shippingInspectionRequired) continue;
    const found = byItem.get(line.itemId);
    if (found === undefined) byItem.set(line.itemId, { uomId: line.uomId, qty: line.allocatedQty });
    else found.qty += line.allocatedQty;
  }
  return byItem;
}

/**
 * 생산 LOT 이 완료될 때 OQC 를 따로 받는 품목(`quality.item_oqc_setting` · 사용자 결정 2026-12-21)의 줄을 뺀다 — 이중으로 의뢰를 세우지 않는다.
 * 그 줄의 출하 관문은 피킹한 LOT 의 마지막 OQC 판정(합격)만 본다(`lineInspectionStatus` · `COMPLETION_READY_SQL`).
 * 공장은 줄의 출고 창고가 정한다(지시서에는 공장이 없다) — 창고가 없으면 공장을 몰라 그대로 둔다.
 * OQC 생략 품목(기준 없음 · 「기본 생략」)은 빼지 않는다 — LOT 의뢰가 서지 않으니 생략 기록이 있어야 피킹과 출하 완료가 통과로 읽는다(omf-all-around#518).
 * ⚠ 같은 지시서에 같은 품목의 다른 줄이 남아 있으면 헤더 의뢰가 서고, 헤더 의뢰는 그 품목의 모든 필수 줄을 겨눈다(`targetsLine`).
 */
async function withoutLotOqcItems(prisma: Prisma.TransactionClient, lines: OqcRequestLine[], shipDate: string): Promise<OqcRequestLine[]> {
  const required = lines.filter((line) => line.shippingInspectionRequired && line.warehouseId != null);
  if (required.length === 0) return lines;
  const warehouses = await prisma.warehouse.findMany({
    where: { warehouse_id: { in: [...new Set(required.map((line) => BigInt(line.warehouseId as number)))] } },
    select: { warehouse_id: true, plant_id: true },
  });
  const plantOf = new Map(warehouses.map((row) => [Number(row.warehouse_id), row.plant_id]));
  const pairs = required.flatMap((line) => {
    const plantId = plantOf.get(line.warehouseId as number);
    return plantId === undefined ? [] : [{ plant_id: plantId, item_id: BigInt(line.itemId) }];
  });
  if (pairs.length === 0) return lines;
  const designated = await prisma.item_oqc_setting.findMany({ where: { enabled: true, OR: pairs }, select: { plant_id: true, item_id: true } });
  const keyOf = (plantId: bigint, itemId: bigint): string => `${plantId}:${itemId}`;
  const skipped = await Promise.all(designated.map((row) => oqcSkipped(prisma, Number(row.item_id), shipDate)));
  const on = new Set(designated.filter((_, index) => !skipped[index]).map((row) => keyOf(row.plant_id, row.item_id)));
  return lines.map((line) => {
    const plantId = line.warehouseId == null ? undefined : plantOf.get(line.warehouseId);
    return plantId !== undefined && on.has(keyOf(plantId, BigInt(line.itemId))) ? { ...line, shippingInspectionRequired: false } : line;
  });
}

/** 그날 이 품목의 OQC 가 생략인가 — 기준이 없거나 하나로 정해진 기준이 「기본 생략」이다. */
async function oqcSkipped(prisma: Prisma.TransactionClient, itemId: number, date: string): Promise<boolean> {
  const versionId = await findInspectionPlanVersion(prisma, OQC, itemId, date);
  return versionId === null ? inspectionPlanMissing(prisma, OQC, itemId, date) : planDefaultSkip(prisma, versionId);
}

/**
 * 트랜잭션 **밖**에서 검사 기준을 풀고 번호를 뽑는다.
 *
 * ⛔⛔ 채번을 `$transaction` 안에서 부르면 한 요청이 커넥션을 둘 쥐고, 동시 요청이 풀에
 * 이르면 서로를 기다려 `P2024` 로 죽는다(편성이 자기 번호를 밖에서 뽑는 것과 같은 이유).
 * ⛔ 기준 버전 조회도 밖이다 — 없거나 둘이면 **400 으로 편성을 막는** 검사라, 트랜잭션을
 * 열어 놓고 던지면 롤백할 것이 없는데도 커넥션을 잡고 있게 된다.
 *
 * ⭐ 품목 전용 기준이 없으면 의뢰를 생략(SKIPPED · DEFAULT)으로 세운다(omf-all-around#366) — 생략 기록이 있어야
 * 출하 관문이 통과로 읽는다. 기준이 둘 이상이면 종전처럼 400 으로 막는다(어느 기준인지 모른다).
 */
export async function prepareOqcRequests(
  prisma: Prisma.TransactionClient,
  numbering: NumberingService,
  lines: OqcRequestLine[],
  requestedShipDate: string,
): Promise<PreparedOqcRequest[]> {
  const byItem = groupOqcLines(await withoutLotOqcItems(prisma, lines, requestedShipDate));
  if (byItem.size === 0) return [];

  const items = [...byItem.entries()].sort(([a], [b]) => a - b);
  const planVersions = await Promise.all(
    items.map(([itemId]) => resolveInspectionPlanVersionOrNone(prisma, OQC, itemId, requestedShipDate)),
  );
  const defaultSkips = await Promise.all(
    planVersions.map((versionId) => (versionId === null ? true : planDefaultSkip(prisma, versionId))),
  );
  const numbers = await numbering.nextMany(
    INSPECTION_REQUEST_DOCUMENT_TYPE,
    null,
    requestedShipDate,
    items.length,
  );

  return items.map(([itemId, { uomId, qty }], index) => ({
    requestNo: numbers[index],
    itemId,
    uomId,
    targetQty: qty,
    planVersionId: planVersions[index],
    defaultSkip: defaultSkips[index],
  }));
}

/**
 * 준비된 의뢰를 편성 트랜잭션 안에 세운다.
 *
 * ⛔ **이미 `REQUESTED` 인 의뢰가 있는 (대상, 품목)은 건너뛴다.** IQC 는 DB 가 막아 주지만
 * (`uq_iqc_inspection_request_lot`) OQC 에는 그런 제약이 없어 서버가 지켜야 한다.
 * 편성 재전송은 멱등 기록이 막지만, 그 밖의 경로로 같은 지시에 다시 오면 여기서 걸린다.
 */
export async function writeOqcRequests(
  tx: Prisma.TransactionClient,
  shipmentRequestId: bigint,
  prepared: PreparedOqcRequest[],
  appUserId: number,
  requestedAt: Date,
): Promise<void> {
  if (prepared.length === 0) return;
  const existing = await tx.inspection_request.findMany({
    where: {
      inspection_type_code: OQC,
      target_type_code: 'SHIPMENT_REQUEST',
      target_id: shipmentRequestId,
      // 기본 생략 의뢰도 «살아 있는» 의뢰다 — 다시 와도 하나만 둔다(PQC 배포와 같은 규칙 · #212).
      OR: [{ status_code: REQUESTED }, { status_code: SKIPPED, skip_basis_code: DEFAULT_SKIP }],
    },
    select: { item_id: true },
  });
  const already = new Set(existing.map((row) => row.item_id));

  for (const request of prepared) {
    if (already.has(BigInt(request.itemId))) continue;
    await tx.inspection_request.create({
      data: {
        inspection_request_no: request.requestNo,
        inspection_type_code: OQC,
        inspection_plan_version_id: request.planVersionId,
        target_type_code: 'SHIPMENT_REQUEST',
        target_id: shipmentRequestId,
        item_id: BigInt(request.itemId),
        // ⛔ `lot_id` 는 null 이다 — 편성 시점에 LOT 이 없고, null 이어야 헤더 대상이
        //    그 지시의 모든 필수 라인을 물들인다(`shipment-inspection.ts` 의 판정).
        lot_id: null,
        target_qty: request.targetQty,
        uom_id: BigInt(request.uomId),
        status_code: request.defaultSkip ? SKIPPED : REQUESTED,
        skip_basis_code: request.defaultSkip ? DEFAULT_SKIP : null,
        requested_at: requestedAt,
        created_by: appUserId,
      },
    });
  }
}
