import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { PUTAWAY_STAGING, type WriteTransaction, assertCodeValues, assertWorkerNoPresent } from '../../common/master';
import { InventoryPostingService } from '../../core/inventory-posting';
import { NumberingService } from '../../core/numbering';
import { RepickService } from '../material-issue-request/repick.service';
import { PrismaService } from '../../prisma/prisma.service';
import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { LogisticsWriteActor } from '../logistics-write-actor';
import {
  SHOPFLOOR_RECEIPT_INCLUDE,
  ShopfloorReceiptDetail,
  receiverWorkerNames,
  shopfloorReceiptView,
} from './shopfloor-receipt-view';
import { assertLinesAgainstRemaining, IssueRemaining, issueRemaining } from './issue-remaining';
import { postInTransitReceipt } from './receipt-in-transit';
import { PutawayDesignation, planLinePutaway } from './receipt-putaway-location';
import { ISSUE_POSTED, RECEIPT_REGISTERED } from './shopfloor-receipt.constants';

/** 계약 `ShopfloorReceiptLineCreate` — required 6 · 선택 `varianceReasonCode`(I-9.md §1-3). */
export interface ShopfloorReceiptCreateLine {
  goodsIssueLineId: number;
  itemId: number;
  lotId: number;
  issuedQty: number;
  receivedQty: number;
  uomId: number;
  varianceReasonCode?: string | null;
  /** 받으면서 바로 둘 위치 — 실으면 그 줄은 적치 대기를 거치지 않고 적치 지시도 없다(사용자 승인 2026-12-26). */
  putawayLocationId?: number | null;
  confirmUndesignated?: boolean;
}

/** 계약 `ShopfloorReceiptCreate` — required 6 · 선택 `workOrderId`(창고 보충 출고면 비운다 · 피처 004). */
export interface ShopfloorReceiptCreate {
  goodsIssueId: number;
  workOrderId?: number | null;
  destinationLocationId?: number | null;
  receivedAt: string;
  businessDate: string;
  occurredAt: string;
  lines: ShopfloorReceiptCreateLine[];
}

/** `CD-LOGISTICS-DOCUMENT-STATUS` 중 취소 계열 둘 — R-9 400 갈래표(I-9.md §3-2 ⓐ). */
const ISSUE_CANCELLED = new Set(['CANCEL_REQUESTED', 'CANCELLED']);
const PUTAWAY_PENDING = 'PENDING';

/** 웹 개별·일괄 수령이 「이미 수령」을 자기 응답(409 · 결과 값)으로 바꾸려고 고른다. 모바일 경로는 지금 그대로 400. */
export class AlreadyReceivedError extends Error {}

export interface ReceiveOptions {
  /** 더 받을 것이 없는 출고를 만나면 지금 400 대신 `AlreadyReceivedError` 를 던진다. */
  alreadyReceivedAsError?: boolean;
}

/**
 * 생산창고 입고 등록 — 이 슬라이스의 심장(I-9.md §3). 이동 중으로 보낸 출고의 수령만 원장을 지난다
 * (`postInTransitReceipt` · 사용자 결정 2026-12-20). 나머지는 기록만 한다(`plan.md` §0 #13) · ⛔ `transitions.ts` 무변경(§3-5 — 이 전표는 영원히 `REGISTERED`) ·
 * 차이는 `variance_qty`(GENERATED) + `variance_reason_code` 로
 * 기록만 하고 재고를 맞추는 것은 I-14 재고 조정의 몫이다.
 */
@Injectable()
export class ShopfloorReceiptService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly repicks: RepickService,
    private readonly posting: InventoryPostingService,
  ) {}

  async create(
    input: ShopfloorReceiptCreate,
    actorOrUser: LogisticsWriteActor | number,
    workerNo: string | undefined,
    transact?: WriteTransaction<ShopfloorReceiptDetail>,
  ): Promise<ShopfloorReceiptDetail> {
    const actor: LogisticsWriteActor = typeof actorOrUser === 'number' ? { appUserId: actorOrUser } : actorOrUser;
    assertWorkerNoPresent(workerNo);
    return this.receive(input, actor, {}, transact);
  }

  /**
   * 수령 한 건 — 모바일(`M-01-09`)·웹 개별·일괄(W-02-12 · 피처 004)이 같은 함수를 탄다. 사번 헤더는 단말 경로만 본다.
   */
  async receive(
    input: ShopfloorReceiptCreate, actor: LogisticsWriteActor, options: ReceiveOptions = {},
    transact: WriteTransaction<ShopfloorReceiptDetail> = (work, options) => this.prisma.$transaction(work, options),
  ): Promise<ShopfloorReceiptDetail> {
    const plantId = await this.assertCreatable(input, options);
    const designations = await planLinePutaway(this.prisma, input);
    const putawayNos = await this.putawayNumbers(input, plantId);
    // ⛔ 번호는 `$transaction` 을 «열기 전»에 뽑는다 — 안에서 부르면 한 요청이 커넥션을
    //    둘 쥐어 풀 고갈 시 `P2024` 로 죽는다(I-2 R-2 · `material-issue-request.service.ts:62`
    //    그대로). 결번은 허용한다. 기간 축은 클라이언트가 준 `businessDate` 그대로다(C-8).
    const no = await this.numbering.next('SHOPFLOOR_RECEIPT', plantId, input.businessDate);
    const detail = await transact((tx) => this.write(tx, input, no, actor, options, putawayNos, designations));
    // 창고 보충 수령(W/O 없음) — 생산 창고에 들어왔으면 덜 집은 배포 요청에 피킹 지시를 다시 낸다(W/O 배포 자재 부족 개편 ⑤).
    if (input.workOrderId == null && input.destinationLocationId != null) {
      await this.repicks.afterArrival({
        destinationLocationId: BigInt(input.destinationLocationId),
        itemIds: [...new Set(input.lines.filter((line) => line.receivedQty > 0).map((line) => BigInt(line.itemId)))],
        businessDate: input.businessDate,
        appUserId: actor.appUserId ?? null,
      });
    }
    return detail;
  }

  /**
   * 창고 보충 수령(W/O 없음)이 나뉜 생산 창고의 적치 대기로 들어오면 받은 줄마다 적치 지시를 만든다(피처 004 · R-8).
   * 번호는 트랜잭션 밖에서 받은 수량 > 0 인 줄 수만큼 — 쓰지 않으면 결번이다. 받으면서 위치를 정한 줄은 지시가 없다.
   */
  private async putawayNumbers(input: ShopfloorReceiptCreate, plantId: bigint): Promise<string[]> {
    if (input.workOrderId != null || input.destinationLocationId == null) return [];
    const location = await this.prisma.location.findUnique({ where: { location_id: input.destinationLocationId }, select: { system_role_code: true } });
    if (location?.system_role_code !== PUTAWAY_STAGING) return [];
    const count = input.lines.filter((line) => line.receivedQty > 0 && line.putawayLocationId == null).length;
    return count === 0 ? [] : this.numbering.nextMany('PUTAWAY_TASK', plantId, input.businessDate, count);
  }

  /** §3-8 잠금 → INSERT → createMany → 같은 tx 되읽기(§3-1 ⑥~⑩). */
  private async write(
    tx: Prisma.TransactionClient,
    input: ShopfloorReceiptCreate,
    shopfloorReceiptNo: string,
    actor: LogisticsWriteActor,
    options: ReceiveOptions,
    putawayNos: string[],
    designations: PutawayDesignation[],
  ): Promise<ShopfloorReceiptDetail> {
    // 나머지 수령이 겹치면 같은 물건을 두 번 받는다 — 출고 행을 잠그고 남은 양을 다시 센다(I-9 §3-8).
    const [locked] = await tx.$queryRaw<{ status_code: string; in_transit: boolean }[]>`
      SELECT status_code, in_transit FROM logistics.goods_issue WHERE goods_issue_id = ${input.goodsIssueId} FOR UPDATE
    `;
    if (locked === undefined) throw one(field('goodsIssueId', ERROR_CODE.INVALID, '없는 출고입니다.'));
    const issueErrors: ErrorItem[] = [];
    assertIssueStatus(locked.status_code, issueErrors);
    if (issueErrors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, issueErrors);
    const remaining = await issueRemaining(tx, input.goodsIssueId);
    assertReceivable(remaining, options);
    const lineErrors: ErrorItem[] = [];
    assertLinesAgainstRemaining(input.lines, remaining, lineErrors);
    if (lineErrors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, lineErrors);

    const header = await tx.shopfloor_receipt.create({
      data: {
        shopfloor_receipt_no: shopfloorReceiptNo,
        goods_issue_id: input.goodsIssueId,
        work_order_id: input.workOrderId ?? null,
        destination_location_id: input.destinationLocationId ?? null,
        received_at: new Date(input.receivedAt),
        // 계정 없는 단말은 같은 tx의 worker 감사 이벤트가 실제 행위자를 보존한다.
        received_by: actor.appUserId ?? null,
        status_code: RECEIPT_REGISTERED,
        created_by: actor.appUserId ?? null,
      },
    });
    // `variance_qty` 는 GENERATED STORED 다 — data 에 넣지 않는다(I-9.md §2-2).
    await tx.shopfloor_receipt_line.createMany({
      data: input.lines.map((line) => ({
        shopfloor_receipt_id: header.shopfloor_receipt_id,
        goods_issue_line_id: line.goodsIssueLineId,
        item_id: line.itemId,
        lot_id: line.lotId,
        issued_qty: line.issuedQty,
        received_qty: line.receivedQty,
        uom_id: line.uomId,
        variance_reason_code: line.varianceReasonCode ?? null,
        putaway_location_id: line.putawayLocationId ?? null,
        created_by: actor.appUserId ?? null,
      })),
    });
    if (designations.length > 0) await tx.location_item.createMany({ data: designations, skipDuplicates: true });

    if (locked.in_transit) {
      await postInTransitReceipt(tx, this.posting, {
        shopfloorReceiptId: header.shopfloor_receipt_id,
        shopfloorReceiptNo,
        destinationLocationId: input.destinationLocationId == null ? null : BigInt(input.destinationLocationId),
        businessDate: input.businessDate,
        occurredAt: new Date(input.occurredAt),
      }, actor.appUserId);
    }

    const putawayTaskIds = putawayNos.length === 0 || input.destinationLocationId == null
      ? []
      : await createPutawayTasks(tx, header.shopfloor_receipt_id, input.destinationLocationId, putawayNos, actor.appUserId);

    if (actor.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
      actor: actor.terminalAudit, targetTypeCode: 'SHOPFLOOR_RECEIPT',
      targetId: header.shopfloor_receipt_id, eventTypeCode: 'CREATE',
    });

    const row = await tx.shopfloor_receipt.findUniqueOrThrow({
      where: { shopfloor_receipt_id: header.shopfloor_receipt_id },
      include: SHOPFLOOR_RECEIPT_INCLUDE,
    });
    const view = shopfloorReceiptView(row, await receiverWorkerNames(tx, [row]));
    // 상세와 같은 모양(§4-3) — 바깥과 `shopfloorReceipt.lines` 둘 다 같은 배열을 싣는다. 만든 적치 지시는 확정 응답에만 싣는다.
    return { shopfloorReceipt: { ...view, putawayTaskIds: putawayTaskIds.map(Number) }, lines: view.lines };
  }

  /**
   * 트랜잭션 «밖»의 검증(§3-1 ①~④)이고 돌려주는 것은 **W/O 의 공장**이다 —
   * `work_order` 에 `plant_id` 가 없어 `production_plan.production_order.plant_id` 로
   * 푼다(`material-issue-request.service.ts:150-155` 그대로).
   * W/O 를 비우면(피처 004) 그 출고가 창고 보충 요청 피킹에서 나온 것이어야 하고, 공장은 출고의 출발 창고에서 푼다.
   */
  private async assertCreatable(input: ShopfloorReceiptCreate, options: ReceiveOptions): Promise<bigint> {
    const errors: ErrorItem[] = [];
    assertLineShape(input, errors);
    assertMoments(input, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    // FK 그물 — 축마다 한 번(§3-1 ②). item/lot/uom 은 출고 라인 대조로 갈음한다(별도 존재
    // 검사 불필요 · 브리프).
    const [issue, workOrder, locationCount] = await Promise.all([
      this.prisma.goods_issue.findUnique({
        where: { goods_issue_id: input.goodsIssueId },
        select: {
          status_code: true,
          source_document_type_code: true,
          source_document_id: true,
          destination_type_code: true,
          destination_id: true,
          warehouse: { select: { plant_id: true } },
        },
      }),
      input.workOrderId == null
        ? Promise.resolve(null)
        : this.prisma.work_order.findUnique({
            where: { work_order_id: input.workOrderId },
            select: { production_plan: { select: { production_order: { select: { plant_id: true } } } } },
          }),
      input.destinationLocationId == null
        ? Promise.resolve(null)
        : this.prisma.location.count({ where: { location_id: input.destinationLocationId } }),
    ]);

    if (issue === null) {
      // ⛔ 404 가 아니라 400 `INVALID` 다 — 계약이 이 경로에 404 를 선언하지 않았다(§1-1).
      errors.push(field('goodsIssueId', ERROR_CODE.INVALID, '없는 출고입니다.'));
    } else {
      // 없는 출고면 라인 검증은 건너뛴다 — 대조 대상이 없다(R-9 표).
      assertIssueStatus(issue.status_code, errors);
      const remaining = await issueRemaining(this.prisma, input.goodsIssueId);
      if (errors.length === 0) assertReceivable(remaining, options);
      assertLinesAgainstRemaining(input.lines, remaining, errors);
      const sourceRequest = await this.sourceMaterialRequest(issue);
      const replenishment = sourceRequest?.request_type_code === 'REPLENISHMENT';
      const workOrderIssue = sourceRequest?.request_type_code === 'WORK_ORDER';
      const locationless = workOrderIssue && sourceRequest.destination_location_id === null;
      if (workOrderIssue && sourceRequest.work_order_id !== BigInt(input.workOrderId ?? 0)) {
        errors.push(field('workOrderId', ERROR_CODE.INVALID, '출고 전표의 작업지시와 일치해야 합니다.'));
      }
      if (locationless && input.destinationLocationId != null) {
        errors.push(field('destinationLocationId', ERROR_CODE.INVALID, '작업지시 직접 출고에는 도착 위치가 없습니다.'));
      }
      if (!locationless && input.destinationLocationId == null) {
        errors.push(field('destinationLocationId', ERROR_CODE.REQUIRED, '도착 위치를 확인하세요.'));
      }
      if (replenishment && input.destinationLocationId != null &&
          issue.destination_type_code === 'LOCATION' && issue.destination_id !== BigInt(input.destinationLocationId)) {
        errors.push(field('destinationLocationId', ERROR_CODE.INVALID, '출고의 도착 위치가 아닙니다.'));
      }
      if (input.workOrderId == null && !replenishment) {
        errors.push(field('workOrderId', ERROR_CODE.INVALID, '창고 보충 출고가 아니면 W/O 를 보내야 합니다.'));
      }
    }
    if (input.workOrderId != null && workOrder === null) errors.push(field('workOrderId', ERROR_CODE.INVALID, '없는 MES W/O 입니다.'));
    // ⛔ `work_order.status_code` 를 안 본다 — 출고가 이미 전기돼 물건이 떠났다. 취소된
    //    W/O 라도 도착한 실물 기록을 거부하지 않는다(R-8).
    if (locationCount === 0) errors.push(field('destinationLocationId', ERROR_CODE.INVALID, '없는 위치입니다.'));
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    await assertCodeValues(
      this.prisma,
      input.lines.map((line, index) => ({
        field: `lines[${index}].varianceReasonCode`,
        value: line.varianceReasonCode,
        groupCode: 'VARIANCE_REASON',
      })),
    );

    if (input.workOrderId == null) return (issue as NonNullable<typeof issue>).warehouse.plant_id;
    const plantId = workOrder?.production_plan?.production_order.plant_id;
    // I-6 R-6 이 계획 없는 배포를 막았으나 그 전에 생긴 W/O 가 남아 있을 수 있다(문의 040).
    if (plantId == null) throw one(field('workOrderId', ERROR_CODE.INVALID, '공장을 풀 계획이 없습니다(문의 040).'));
    return plantId;
  }

  /** 출고 → 피킹 지시 → 자재 출고 요청. */
  private async sourceMaterialRequest(issue: { source_document_type_code: string; source_document_id: bigint }) {
    if (issue.source_document_type_code !== 'PICKING_ORDER') return null;
    const picking = await this.prisma.picking_order.findUnique({
      where: { picking_order_id: issue.source_document_id },
      select: { source_document_type_code: true, source_document_id: true },
    });
    if (picking?.source_document_type_code !== 'MATERIAL_ISSUE_REQUEST') return null;
    return this.prisma.material_issue_request.findUnique({
      where: { material_issue_request_id: picking.source_document_id },
      select: { request_type_code: true, destination_location_id: true, work_order_id: true },
    });
  }
}

/**
 * 받은 줄마다 적치 지시 하나 — 출발 = 적치 대기(도착 위치), 수량 = 받은 수량(차이는 재고 조정 몫), 둘 곳은 읽을 때
 * 보관 품목으로 계산한다(구매 입고 지시와 같다 — `receipt-posting.ts` `createPutawayTask`). 담당자는 두지 않는다.
 */
async function createPutawayTasks(
  tx: Prisma.TransactionClient,
  shopfloorReceiptId: bigint,
  destinationLocationId: number,
  putawayNos: string[],
  appUserId: number | undefined,
): Promise<bigint[]> {
  const lines = await tx.shopfloor_receipt_line.findMany({
    where: { shopfloor_receipt_id: shopfloorReceiptId, received_qty: { gt: 0 }, putaway_location_id: null },
    orderBy: { shopfloor_receipt_line_id: 'asc' },
  });
  const ids: bigint[] = [];
  for (const [index, line] of lines.entries()) {
    const task = await tx.putaway_task.create({
      data: {
        putaway_task_no: putawayNos[index],
        shopfloor_receipt_line_id: line.shopfloor_receipt_line_id,
        item_id: line.item_id,
        lot_id: line.lot_id,
        task_qty: line.received_qty,
        uom_id: line.uom_id,
        from_location_id: BigInt(destinationLocationId),
        status_code: PUTAWAY_PENDING,
        created_by: appUserId == null ? null : BigInt(appUserId),
      },
      select: { putaway_task_id: true },
    });
    ids.push(task.putaway_task_id);
  }
  return ids;
}

/**
 * ①의 몸통 형식 검증 — 라인 1행 이상(계약 `minItems` 부재 실측 · §1-3) · 본문 안 라인
 * 중복 · 수량 범위(물리 CHECK 앞당김 · §2-3) · 차이-사유 짝(§3-3 ⓖ).
 */
function assertLineShape(input: ShopfloorReceiptCreate, errors: ErrorItem[]): void {
  if (input.lines.length === 0) {
    errors.push(field('lines', ERROR_CODE.LINE_REQUIRED, '출고 라인 전건을 실어야 합니다.'));
    return;
  }
  const seen = new Set<number>();
  input.lines.forEach((line, index) => {
    const at = `lines[${index}]`;
    if (seen.has(line.goodsIssueLineId)) {
      errors.push(field(`${at}.goodsIssueLineId`, ERROR_CODE.INVALID, '같은 라인이 중복됩니다.'));
    }
    seen.add(line.goodsIssueLineId);

    if (line.issuedQty < 0) errors.push(field(`${at}.issuedQty`, ERROR_CODE.RANGE, '출고 수량은 0 이상이어야 합니다.'));
    if (line.receivedQty < 0) errors.push(field(`${at}.receivedQty`, ERROR_CODE.RANGE, '수령 수량은 0 이상이어야 합니다.'));
    if (line.receivedQty > line.issuedQty) {
      errors.push(field(`${at}.receivedQty`, ERROR_CODE.RANGE, '수령 수량이 출고 수량을 넘었습니다.'));
    }

    const variance = line.issuedQty - line.receivedQty;
    if (variance !== 0 && line.varianceReasonCode == null) {
      errors.push(field(`${at}.varianceReasonCode`, ERROR_CODE.REQUIRED, '차이가 있으면 사유가 필요합니다.'));
    } else if (variance === 0 && line.varianceReasonCode != null) {
      // 계약 미기재 갈래 — 알려둘 것 ⓟ(R-5): 화면은 차이 0 이면 애초에 안 보낸다(§5-6).
      errors.push(field(`${at}.varianceReasonCode`, ERROR_CODE.INVALID, '차이가 없으면 사유를 보낼 수 없습니다.'));
    }
  });
}

/** 형식만 본다 — 저장할 칸이 없다(C-8 · `material-issue-request.service.ts:184-198` 그대로). */
function assertMoments(input: ShopfloorReceiptCreate, errors: ErrorItem[]): void {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(input.businessDate) ||
    Number.isNaN(Date.parse(`${input.businessDate}T00:00:00Z`))
  ) {
    errors.push(field('businessDate', ERROR_CODE.INVALID, 'YYYY-MM-DD 형식의 실재하는 날짜여야 합니다.'));
  }
  for (const name of ['occurredAt', 'receivedAt'] as const) {
    if (Number.isNaN(Date.parse(input[name]))) errors.push(field(name, ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
  }
}

/** R-9 400 갈래표 — 출고 헤더(I-9.md §3-2 ⓐ). `POSTED` 비교는 이 도메인의 `ISSUE_POSTED` 상수. */
function assertIssueStatus(statusCode: string, errors: ErrorItem[]): void {
  if (statusCode === ISSUE_POSTED) return;
  if (ISSUE_CANCELLED.has(statusCode)) {
    errors.push(field('goodsIssueId', ERROR_CODE.STATE_LOCKED, '취소(요청)된 출고입니다.'));
    return;
  }
  errors.push(field('goodsIssueId', ERROR_CODE.STATE_LOCKED, '전기되지 않은 출고입니다.'));
}

/** 줄마다 남은 양이 하나도 없으면 더 받을 수 없다 — 다 받았거나 되돌림·분실로 처리했다. */
function assertReceivable(issue: IssueRemaining, options: ReceiveOptions): void {
  if (issue.lines.some((line) => line.remainingQty.greaterThan(0))) return;
  const message = issue.received ? '이미 수령한 출고입니다.' : '받을 수량이 남지 않은 출고입니다.';
  if (options.alreadyReceivedAsError === true) throw new AlreadyReceivedError(message);
  throw one(field('goodsIssueId', ERROR_CODE.STATE_LOCKED, message));
}
