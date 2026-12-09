import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

import { MaterialIssueReleaser } from '../../core/material-issue/release-request';
import { chooseReleaseSources } from '../../core/material-issue/release-source';
import { recordRequestAudit } from '../../core/material-issue/request-lifecycle';
import { chooseSources, resolveCandidates } from '../../core/material-issue/source-warehouse';
import { MaterialIssueLine } from './material-issue';
import { WaitingPlan } from './release-plan';
import { MaterialReadiness, materialReadiness } from './release-readiness';

const WAITING = 'WAITING';
const ZERO = new Prisma.Decimal(0);
/** 재공에서 투입 스캔으로 받는 품목 유형 — 생산 창고 요청에 담지 않는다(사용자 결정 2026-12-09). */
const IN_PROCESS_ITEM_TYPES = ['SEMI_FINISHED', 'FINISHED'];

/** 배포 응답의 요청 요약 — 창고별로 한 장씩(계약 `WorkOrderReleaseResult.materialIssueRequests`). */
export interface ReleasedRequest {
  materialIssueRequestId: number;
  issueRequestNo: string;
  sourceWarehouseId: number;
  statusCode: string;
  issueWorkDate: string;
}

export interface WaitingResult {
  materialIssueRequests: ReleasedRequest[];
  materialReadiness: MaterialReadiness;
}

type Draft = MaterialIssueLine & { shortage_qty: Prisma.Decimal };

/**
 * 생산 창고 공장의 W/O 배포 — 출발 창고별 대기 요청(피처 003 · 사용자 결정 2026-12-09).
 *
 * 자재는 재고와 상관없이 소요 전량을 담는다 — 출발 생산 창고는 `chooseReleaseSources` 가 늘 정한다. 모자란 양은 생산 창고
 * 채우기(자동 보충)가 출고 예정으로 세어 채운다. 반제품·제품은 생산 창고 요청에 담지 않는다 — 재공에 없는 양(호출자가 이미 뺐다)
 * 가운데 제품창고에 있는 만큼만 그 창고 출발 요청으로 담고, 나머지는 재공에 생기길 기다린다.
 * 출고 작업일이 이미 오늘 이하면 같은 트랜잭션에서 배포한다 — 00:00 러너와 같은 함수다.
 */
export async function writeWaitingRequests(
  tx: Prisma.TransactionClient,
  input: { workOrderId: bigint; waiting: WaitingPlan; lines: MaterialIssueLine[]; appUserId: number | null },
  releaser: MaterialIssueReleaser,
): Promise<WaitingResult> {
  const { waiting, lines } = input;
  await assertSameCandidates(tx, waiting);
  const inProcessItems = new Set(
    (await tx.item.findMany({
      where: { item_id: { in: lines.map((l) => l.item_id) }, item_type_code: { in: IN_PROCESS_ITEM_TYPES } },
      select: { item_id: true },
    })).map((row) => row.item_id),
  );
  const materials = lines.filter((line) => !inProcessItems.has(line.item_id));
  const byWarehouse = new Map<bigint, Draft[]>();
  const add = (warehouseId: bigint, draft: Draft) => byWarehouse.set(warehouseId, [...(byWarehouse.get(warehouseId) ?? []), draft]);

  if (materials.length > 0) {
    const sources = await chooseReleaseSources(tx, {
      plantId: waiting.plantId,
      warehouseIds: waiting.warehouseIds,
      itemIds: materials.map((line) => line.item_id),
    });
    for (const line of materials) add(sources.chosen.get(line.item_id) as bigint, { ...line, shortage_qty: ZERO });
  }
  const products = lines.filter((line) => inProcessItems.has(line.item_id));
  const pending = new Map<bigint, Prisma.Decimal>();
  for (const line of products) pending.set(line.item_id, (pending.get(line.item_id) ?? ZERO).plus(line.requested_qty));
  if (products.length > 0 && waiting.productWarehouseIds.length > 0) {
    const choice = await chooseSources(tx, { warehouseIds: waiting.productWarehouseIds, itemIds: products.map((l) => l.item_id) });
    const freeLeft = new Map([...choice.chosen].map(([itemId, source]) => [itemId, source.freeQty]));
    for (const line of products) {
      const source = choice.chosen.get(line.item_id);
      const free = freeLeft.get(line.item_id) ?? ZERO;
      const requested = Prisma.Decimal.min(line.requested_qty, free);
      if (source === undefined || requested.lte(0)) continue;
      freeLeft.set(line.item_id, free.minus(requested));
      pending.set(line.item_id, (pending.get(line.item_id) as Prisma.Decimal).minus(requested));
      add(source.warehouseId, { ...line, requested_qty: requested, shortage_qty: ZERO });
    }
  }

  const materialIssueRequests: ReleasedRequest[] = [];
  const warehouses = [...byWarehouse.keys()].sort((a, b) => (a < b ? -1 : 1));
  for (const [index, warehouseId] of warehouses.entries()) {
    const header = await tx.material_issue_request.create({
      data: {
        issue_request_no: waiting.issueRequestNos[index],
        work_order_id: input.workOrderId,
        source_warehouse_id: warehouseId,
        destination_location_id: null,
        issue_work_date: new Date(`${waiting.issueWorkDate}T00:00:00.000Z`),
        status_code: WAITING,
        // 생산 창고 W/O 출고 — LOT 통째·지시서 한 번 완료(피처 021 R-1). 만들 때 적고 바꾸지 않는다.
        whole_lot: true,
        requested_by: input.appUserId,
        created_by: input.appUserId,
      },
      select: { material_issue_request_id: true, issue_request_no: true },
    });
    await tx.material_issue_request_line.createMany({
      data: (byWarehouse.get(warehouseId) ?? []).map((line, lineIndex) => ({
        ...line,
        line_no: lineIndex + 1,
        material_issue_request_id: header.material_issue_request_id,
        whole_lot: true,
      })),
    });
    await recordRequestAudit(tx, { requestId: header.material_issue_request_id, action: 'CREATED', actorId: input.appUserId });
    const released =
      waiting.releaseNow &&
      (await releaser.release(tx, header.material_issue_request_id, waiting.pickingOrderNos[index], input.appUserId));
    materialIssueRequests.push({
      materialIssueRequestId: Number(header.material_issue_request_id),
      issueRequestNo: header.issue_request_no,
      sourceWarehouseId: Number(warehouseId),
      statusCode: released ? 'REGISTERED' : WAITING,
      issueWorkDate: waiting.issueWorkDate,
    });
  }

  return {
    materialIssueRequests,
    materialReadiness: await materialReadiness(tx, {
      plantId: waiting.plantId,
      requestIds: materialIssueRequests.map((r) => BigInt(r.materialIssueRequestId)),
      uomOf: new Map(lines.map((line) => [line.item_id, line.uom_id])),
      pending,
      readyByDate: waiting.readyByDate,
      readyByPassed: waiting.readyByPassed,
    }),
  };
}

/**
 * D 는 트랜잭션 밖에서 읽었다 — 그 사이 생산창고가 바뀌었으면 옛 D 로 요청을 만들지 않는다.
 * 다시 배포하면 새 생산창고로 풀린다(저장 충돌과 같은 뜻이라 STALE_VERSION).
 */
async function assertSameCandidates(tx: Prisma.TransactionClient, waiting: WaitingPlan): Promise<void> {
  const now = await resolveCandidates(tx, waiting.plantId);
  const same =
    !('errors' in now) &&
    now.warehouseIds.join() === waiting.warehouseIds.join();
  if (same) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'screen', code: ERROR_CODE.STALE_VERSION, message: '배포하는 사이 생산창고가 바뀌었습니다. 다시 배포하세요.' },
  ]);
}
