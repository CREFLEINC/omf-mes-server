import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { recordTerminalWorkerAudit, type TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { optional, resolveWorkerId } from '../../common/master';
import { BOM_COMPONENT_SELECT } from '../../core/bom';
import { InventoryPostingService } from '../../core/inventory-posting';
import { CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { PRODUCTION_LOT_TYPE, WIP_LOT_TYPE } from '../../core/lot';
import { workOrderIssueLines } from '../../core/material-issue/work-order-issues';
import { NumberingService } from '../../core/numbering';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { holdsReceivedLot } from '../work-order/close-adjustment/close-adjustment-transfer';
import { assertNotFinalized } from '../work-order/final-close-guard';
import { isTrackingSystemWorkOrder } from '../work-order/tracking-work-order';
import { NO_IN_PROCESS_STOCK_MESSAGE, hasInProcessStock, postInProcessInput } from './in-process-input';
import { MaterialConsumptionView, materialConsumptionView } from './material-consumption-view';
import { CONSUMPTION_STATUS, CONSUMPTION_TYPE_DEFAULT, LOT_NORMAL } from './material-consumption.constants';
import { assertRegrindInputRoom, regrindComponentOf } from './regrind-input';
import { assertWipInput, assertWipRemainingWithin } from './wip-input';

/** 투입 사이 작업 시작이 취소됐다(omf-all-around#484). */
const SESSION_GONE_MESSAGE = '작업 시작이 취소된 W/O 입니다. 작업지시 목록에서 다시 시작하세요.';

/** 「자재 투입 스캔」을 끈 공정의 자재 LOT 투입 거절 문구(피처 017 FR-028 · 018 FR-014·015 · contracts §1). 반제품 투입은 받는다. */
export const INPUT_SCAN_OFF_MESSAGE = '이 공정은 자재 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다';
/** 018 배포 전 W/O(반제품 대조 대상 아님)의 「자재 투입 스캔」 끔 공정은 반제품도 받지 않는다 — 옛 자동 연결로 잇는다(K-2). */
export const LEGACY_WIP_SCAN_OFF_MESSAGE = '배포 전 작업지시라 반제품은 최종 마감 때 앞 공정에서 자동으로 잇습니다';
/** 투입 길(피처 018 FR-009c) — POP 경로는 스캔·목록만 받는다. 관리자 확인은 `POST …/wip-inputs` 만 쓴다. */
export const POP_INPUT_PATHS = ['SCAN', 'LIST'] as const;
/** 그 W/O 로 출고되지도 넘겨받지도 않은 자재 LOT 투입 거절 문구(피처 020 FR-021 · contracts §5). POP 이 서버 문구를 그대로 보인다. */
export const NOT_ISSUED_LOT_MESSAGE = '투입할 수 없는 자재입니다 — 이 작업지시로 출고된 자재 LOT 이 아닙니다.';

/** 채번 문서 유형 — 규칙 미등재라 `DEFAULT_PREFIX` 의 `MC` 로 자동 등재된다(§3-11). */
const NUMBERING_DOCUMENT = 'MATERIAL_CONSUMPTION';

/** 계약 `MaterialConsumptionCreate` — required 6 · 선택 11(I-10 §1-3). */
export interface MaterialConsumptionCreate {
  workOrderId: number;
  itemId: number;
  lotId: number;
  inputQty: number;
  uomId: number;
  occurredAt: string;
  workSessionId?: number;
  consumptionTypeCode?: string;
  changeReasonCode?: string;
  replacedConsumptionId?: number;
  enteredQty?: number;
  enteredUomId?: number;
  lateEntryReasonCode?: string;
  remarks?: string;
  /** 투입 길 — 없으면 SCAN(피처 018). */
  inputPathCode?: string;
  /**
   * ⭐ 계약이 ⌜화면은 이 값을 보내지 않는다 — 서버가 채운다⌝ 라 적은 셋. 와도 **무시하고
   * 서버 값으로 덮는다** — 400 을 내지 않는다(거부는 계약 문장 밖이고, 되돌릴 때 완화가 싸다).
   */
  shopfloorReceiptLineId?: number;
  bomComponentId?: number;
  actualUseProcessId?: number;
}

/** 본문 밖에서 오는 것. If-Match 는 **받되 무시한다** — 신규 생성이라 대조할 버전이 없다(§3-12). */
export interface MaterialConsumptionContext {
  workerNo: string | undefined;
  idempotencyKey: string;
  appUserId: number | undefined;
  terminalAudit?: Omit<TerminalWorkerAuditActor, 'workerId'>;
}

/** 트랜잭션 «밖»에서 다 푼 값 — 안에서는 INSERT 와 되읽기만 한다. */
interface Resolved {
  workerId: bigint;
  /** 반제품 투입은 BOM 줄이 없다(피처 016) — 비운다. */
  bomComponentId: bigint | null;
  /** 반제품 LOT 투입인가 — 그렇다면 트랜잭션 안에서 남은 수량을 다시 센다. */
  wip: boolean;
  /** 재공에 있는 생산 LOT 을 출고 없이 투입하는가 — 그렇다면 트랜잭션 안에서 재공 재고를 뺀다. 그 영업일(투입 시각의 공장 현지 날짜). */
  inProcessBusinessDate: string | null;
  /** 출고가 아니라 받은 넘김으로 가진 자재 LOT 인가 — 그렇다면 트랜잭션 안에서 LOT 을 잡고 넘김이 살아 있는지 다시 본다. */
  receivedByTransfer: boolean;
  actualUseProcessId: bigint | null;
  shopfloorReceiptLineId: bigint | null;
  plantId: bigint;
  occurredAt: Date;
}

/**
 * 자재 투입 등록 — I-10 의 심장(§3). ⛔ 배분(`material_usage_allocation`)을 만들지 않으며 ⛔ `lot_lifecycle_history`·ETag 가
 * 없다(§3-13). 잠금은 반제품 LOT 투입의 남은 수량 재계산(피처 016)과 재공 투입의 재공 잔액 둘이다.
 * 원장은 재공에 있는 생산 LOT 을 출고 없이 투입할 때만 지난다(`in-process-input.ts`) — 그 밖의 투입은 원장을 지나지 않는다.
 * 계보(`trace.lot_relation`)는 최종 마감이 만든다(피처 017 FR-004 — 투입·실적 때 만들지 않는다).
 * ⛔ 다른 전표의 service 를 부르지 않는다 — `resolveWorker` 는 **복제**한다(§3-7).
 */
@Injectable()
export class MaterialConsumptionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly posting: InventoryPostingService,
  ) {}

  async create(body: MaterialConsumptionCreate, context: MaterialConsumptionContext): Promise<MaterialConsumptionView> {
    // ① 헤더 부재가 먼저다 — 본문을 다 통과해도 귀속 주체가 없으면 저장할 수 없다.
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    const errors: ErrorItem[] = [];
    assertShape(body, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    const resolved = await this.resolve(body, workerId);
    // ⛔ 채번은 `$transaction` 을 «열기 전»이다 — 안에서 부르면 커넥션을 둘 쥐고 풀이 마르면
    //    `P2024` 로 죽는다(I-2 R-2 · `production-result.service.ts:77-82`). 결번은 허용한다.
    // ⚠ 기간 키가 `occurredAt` 의 UTC 날짜다(I-7 `:81` 과 같은 처리) — 이 표는 `business_date` 를
    //    안 실어 C-8 미해당이고, 서버가 「오늘」로 다시 잡으면 재전송이 하루 뒤 번호를 받는다.
    const period = resolved.occurredAt.toISOString().slice(0, 10);
    const consumptionNo = await this.numbering.next(NUMBERING_DOCUMENT, resolved.plantId, period);
    return this.prisma.$transaction((tx) => this.write(tx, body, context, resolved, consumptionNo));
  }

  /** 최종 마감 판정 → (반제품이면 LOT 잠금·남은 수량) → ⑧ INSERT → (재공 투입이면 재공 차감) → ⑨ 같은 tx 되읽기(§3-1). */
  private async write(
    tx: Prisma.TransactionClient,
    body: MaterialConsumptionCreate,
    context: MaterialConsumptionContext,
    resolved: Resolved,
    consumptionNo: string,
  ): Promise<MaterialConsumptionView> {
    // 최종 마감된 W/O 는 투입·투입 정정(러닝체인지)을 받지 않는다(피처 017 FR-012). W/O 를 FOR SHARE 로 읽어 최종 마감과 줄을 세운다.
    await assertNotFinalized(tx, BigInt(body.workOrderId), 'INPUT');
    // 위 잠금이 작업 시작 취소(W/O FOR UPDATE)와 줄을 세운다 — 취소가 먼저 끝났으면 세션이 없어 FK 500 대신 여기서 거절한다(omf-all-around#484).
    if (body.workSessionId !== undefined
      && (await tx.work_session.count({ where: { work_session_id: BigInt(body.workSessionId) } })) === 0) {
      throw one(field('workSessionId', ERROR_CODE.STATE_LOCKED, SESSION_GONE_MESSAGE));
    }
    if (resolved.wip) await assertWipRemainingWithin(tx, BigInt(body.lotId), body.inputQty);
    // 넘김 취소는 받은 W/O 가 그 LOT 을 투입하기 전에만 된다 — 같은 LOT 자물쇠로 줄을 서서 취소가 먼저면 여기서 거절한다.
    if (resolved.receivedByTransfer && !(await holdsReceivedLot(tx, BigInt(body.workOrderId), BigInt(body.lotId), true))) {
      throw one(field('lotId', ERROR_CODE.INVALID, NOT_ISSUED_LOT_MESSAGE));
    }
    const created = await tx.material_consumption.create({
      data: {
        consumption_no: consumptionNo,
        work_order_id: BigInt(body.workOrderId),
        ...ref('work_session_id', body.workSessionId),
        // ⭐ 본문 값이 아니라 서버가 푼 값이다 — 계약이 세 칸을 ⌜화면은 보내지 않는다⌝ 로 적었다.
        ...optional('shopfloor_receipt_line_id', resolved.shopfloorReceiptLineId ?? undefined),
        bom_component_id: resolved.bomComponentId,
        item_id: BigInt(body.itemId),
        lot_id: BigInt(body.lotId),
        // 값 목록이 0행이라 대조를 걸지 않는다 — 걸면 보낸 값이 전건 400 이 된다(§3-6 ⓐ).
        consumption_type_code: body.consumptionTypeCode ?? CONSUMPTION_TYPE_DEFAULT,
        ...ref('replaced_consumption_id', body.replacedConsumptionId),
        ...optional('change_reason_code', body.changeReasonCode),
        ...optional('actual_use_process_id', resolved.actualUseProcessId ?? undefined),
        input_qty: body.inputQty,
        // `actual_consumed_qty` 는 DEFAULT 0 — 올리는 오퍼레이션이 계약에 0건이다(§3-6 ⓓ).
        uom_id: BigInt(body.uomId),
        // 받은 그대로다 — 환산도 대조도 하지 않는다(§3-8 · 계약이 `inputQty` 를 required 로 받는다).
        ...optional('entered_qty', body.enteredQty),
        ...ref('entered_uom_id', body.enteredUomId),
        occurred_at: resolved.occurredAt,
        // `recorded_at` 은 DB 기본값(`clock_timestamp()`) — 서버 수신 시각이다.
        ...optional('late_entry_reason_code', body.lateEntryReasonCode),
        // 귀속(`worker_id`)은 헤더가, 주체(`created_by`)는 세션이 준다 — 두 칸이 다르다.
        worker_id: resolved.workerId,
        // ⛔ `terminal_id` 를 넣지 않는다 — 단말 토큰 «검증» 축이 0건이라 풀 값이 없다(문의 054).
        status_code: CONSUMPTION_STATUS,
        // 헤더 값 «그대로» — 멱등 기록이 만료된 뒤의 재전송을 이 UNIQUE 가 둘째 그물로 막는다(§3-12).
        idempotency_key: context.idempotencyKey,
        ...optional('remarks', body.remarks),
        input_path_code: body.inputPathCode ?? 'SCAN',
        created_by: context.appUserId,
      },
      select: { material_consumption_id: true },
    });
    if (resolved.inProcessBusinessDate !== null) {
      await postInProcessInput(tx, this.posting, {
        materialConsumptionId: created.material_consumption_id, consumptionNo, plantId: resolved.plantId, itemId: BigInt(body.itemId),
        lotId: BigInt(body.lotId), qty: new Prisma.Decimal(body.inputQty), uomId: BigInt(body.uomId), occurredAt: resolved.occurredAt,
        businessDate: resolved.inProcessBusinessDate, appUserId: context.appUserId,
      });
    }
    // ⛔ 계보를 만들지 않는다 — 최종 마감이 투입 스캔 순서로 한 번에 잇는다(피처 017 FR-004). 실적보다 늦은 투입도 경고 없이 받는다(FR-002).
    if (context.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
      actor: { ...context.terminalAudit, workerId: resolved.workerId },
      targetTypeCode: 'MATERIAL_CONSUMPTION', targetId: created.material_consumption_id,
      eventTypeCode: 'CREATED',
    });
    const row = await tx.material_consumption.findUniqueOrThrow({
      where: { material_consumption_id: created.material_consumption_id },
    });
    return materialConsumptionView(row);
  }

  /** ③ FK 그물 → ④ 오투입 판정 → ⑤ 수령 라인 귀속 → ⑥ 공장(§3-1). 전부 트랜잭션 «밖»이다. */
  private async resolve(body: MaterialConsumptionCreate, workerId: bigint): Promise<Resolved> {
    const errors: ErrorItem[] = [];
    const { workOrder, lot } = await this.assertReferences(body, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    // ⓒ 긴급 W/O 는 오늘 발행되지 않는다 — I-6·문의 040. 계약 ⌜못 찾으면 거절⌝ 에 「길이 없음」도 든다.
    // 계획만 보면 된다 — `bom_id`·`production_order.plant_id` 가 둘 다 NOT NULL 이라 갈래가 하나다.
    // 반제품은 BOM 이 아니라 같은 품목·바로 앞 공정으로 받는다(피처 016 R-3). 나머지(작업자·상태·멱등·계보)는 자재와 같다.
    const wip = lot.lot_type_code === WIP_LOT_TYPE;
    // 「자재 투입 스캔」 끔 공정은 자재 LOT 을 받지 않는다 — 최종 마감이 W/O 출고로 매칭한다(017 FR-028 · 018 FR-015). 백플러시는 이 길을 타지 않는다.
    // 반제품은 반제품 대조 대상 W/O 면 늘 받는다(018 FR-004). 배포 전·연동 W/O 는 지금처럼 막고 옛 자동 연결로 잇는다(K-2).
    if (!workOrder.routing_operation.material_input_managed) {
      if (!wip) throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, INPUT_SCAN_OFF_MESSAGE));
      if (!workOrder.wip_reconcile || await isTrackingSystemWorkOrder(this.prisma, BigInt(body.workOrderId))) {
        throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, LEGACY_WIP_SCAN_OFF_MESSAGE));
      }
    }
    const plan = workOrder.production_plan;
    if (plan === null) throw one(field('itemId', ERROR_CODE.INVALID, '자재 명세를 풀 계획이 없습니다(문의 040).'));
    if (wip) await assertWipInput(this.prisma, workOrder, lot);
    const component = wip ? null : await this.componentOf(plan.bom_id, body.itemId);
    const occurredAt = new Date(body.occurredAt);
    if (component?.virginItemId !== undefined) {
      await assertRegrindInputRoom(this.prisma, body, workOrder, component.virginItemId, localDate(occurredAt, plan.production_order.plant.timezone_code));
    }
    // 자재 LOT 은 이 W/O 귀속 출고에 있어야 한다 — 수량은 견주지 않는다(양은 최종 마감 대조가 본다 · 피처 020 FR-021·I-9).
    // 출고 취소와의 경합은 드물어 트랜잭션 안에서 다시 보지 않는다(R-6).
    // 추적 시스템 연동 W/O 는 검사하지 않는다 — 출고 요청 경로가 없고 자재는 백플러시로 나간다(FR-022c).
    // 자재 투입 스캔 끔 공정의 자재 LOT 은 위에서 이미 STATE_LOCKED 로 막혀 여기까지 오지 않는다.
    const noIssue = !wip && !(await isTrackingSystemWorkOrder(this.prisma, BigInt(body.workOrderId)))
      && (await workOrderIssueLines(this.prisma, BigInt(body.workOrderId), { lotIds: [BigInt(body.lotId)] })).length === 0;
    // 넘겨받은 LOT 도 받는다(사용자 결정 2026-12-10) — 출고도 받은 넘김도 없을 때만 거절한다.
    const receivedByTransfer = noIssue && (await holdsReceivedLot(this.prisma, BigInt(body.workOrderId), BigInt(body.lotId)));
    const unissued = noIssue && !receivedByTransfer;
    // 출고되지 않은 LOT 이라도 재공에 있는 생산 LOT 은 받는다 — 창고에 넣기 전이라 출고할 것이 없다(사용자 결정 2026-12-08).
    // 이 W/O 로 출고된 LOT 은 지금처럼 출고분으로 본다(재공을 빼지 않는다).
    const inProcess = unissued && lot.lot_type_code === PRODUCTION_LOT_TYPE && (await hasInProcessStock(this.prisma, BigInt(body.lotId)));
    if (unissued && !inProcess) {
      throw one(field('lotId', ERROR_CODE.INVALID, lot.lot_type_code === PRODUCTION_LOT_TYPE ? NO_IN_PROCESS_STOCK_MESSAGE : NOT_ISSUED_LOT_MESSAGE));
    }
    // 재공 수량은 LOT 단위로 센다 — 다른 단위의 투입 수량을 그대로 빼면 틀린 양이 빠진다.
    if (inProcess && lot.uom_id !== BigInt(body.uomId)) {
      throw one(field('uomId', ERROR_CODE.INVALID, '재공에서 바로 투입하는 LOT 은 그 LOT 의 단위로 투입합니다.'));
    }
    return {
      workerId,
      bomComponentId: component?.bomComponentId ?? null,
      wip,
      inProcessBusinessDate: inProcess ? localDate(occurredAt, plan.production_order.plant.timezone_code) : null,
      receivedByTransfer,
      // 계약 ⌜서버가 이 W/O 의 공정으로 채운다⌝ — `routing_operation` 1홉이다(§3-6 ⓒ).
      actualUseProcessId: workOrder.routing_operation.process_id,
      shopfloorReceiptLineId: await this.receiptLineOf(body),
      plantId: plan.production_order.plant_id,
      occurredAt,
    };
  }

  /**
   * 자재 투입의 BOM 줄 — 오투입 판정이다. BOM 에 없는 품목이면 그 품목을 재생재로 둔 신재의 줄로 받는다(`virginItemId` 는 그때만).
   */
  private async componentOf(bomId: bigint, itemId: number): Promise<{ bomComponentId: bigint; virginItemId?: bigint }> {
    // 같은 품목이 두 줄이면 `sequence_no` 첫 줄 — 품목 유일 제약이 없다(`uq_bom_component` 는 순번 축).
    const component = await this.prisma.bom_component.findFirst({
      where: { bom_id: bomId, component_item_id: BigInt(itemId) },
      orderBy: { sequence_no: 'asc' },
      select: BOM_COMPONENT_SELECT,
    });
    if (component !== null) return { bomComponentId: component.bom_component_id };
    // ⭐ 오투입 판정은 이것과 출고 귀속(피처 020 FR-021) 둘이다 — 교차 투입은 기록만 한다(§3-3).
    // ⛔ `component.uom_id` 와 `uomId` 를 대조하지 않는다 — 계약이 두 칸의 관계를 안 적었다(I-10 R-7).
    const regrind = await regrindComponentOf(this.prisma, bomId, BigInt(itemId));
    if (regrind === null) throw one(field('itemId', ERROR_CODE.INVALID, '자재 명세에 없는 품목입니다.'));
    return regrind;
  }

  /**
   * ③ 축마다 한 번. 없는 참조는 **400 `INVALID`** 다 — 계약이 이 경로에 404 를 선언하지
   * 않았다(§1-1). `P2003` 으로 흘리면 어느 칸인지 못 짚는다.
   * ⛔ `work_order.status_code` 를 안 본다 — 어느 상태에서 투입을 받는지 계약·화면이 침묵한다(§3-2 ⓐ).
   */
  private async assertReferences(body: MaterialConsumptionCreate, errors: ErrorItem[]) {
    const [workOrder, lot, itemCount, uomCount, enteredUomCount, session, replaced] = await Promise.all([
      this.prisma.work_order.findUnique({
        where: { work_order_id: BigInt(body.workOrderId) },
        select: {
          item_id: true,
          wip_reconcile: true,
          order_qty: true,
          work_order_type_code: true,
          routing_operation_id: true,
          production_plan: { select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } } },
          routing_operation: { select: { process_id: true, routing_id: true, operation_seq: true, material_input_managed: true } },
        },
      }),
      this.prisma.lot.findUnique({
        where: { lot_id: BigInt(body.lotId) },
        select: { item_id: true, status_code: true, lot_type_code: true, source_type_code: true, source_id: true, uom_id: true },
      }),
      this.prisma.item.count({ where: { item_id: BigInt(body.itemId) } }),
      // ⛔ `uom` 은 **존재만** 본다(I-10 R-7).
      this.prisma.uom.count({ where: { uom_id: BigInt(body.uomId) } }),
      // 안 온 선택 FK 는 조회를 건너뛰고 「통과」로 센다.
      body.enteredUomId === undefined ? 1 : this.prisma.uom.count({ where: { uom_id: BigInt(body.enteredUomId) } }),
      body.workSessionId === undefined
        ? undefined
        : this.prisma.work_session.findUnique({
            where: { work_session_id: BigInt(body.workSessionId) },
            select: { work_order_id: true },
          }),
      body.replacedConsumptionId === undefined
        ? undefined
        : this.prisma.material_consumption.findUnique({
            where: { material_consumption_id: BigInt(body.replacedConsumptionId) },
            select: { work_order_id: true },
          }),
    ]);

    if (workOrder === null) errors.push(field('workOrderId', ERROR_CODE.INVALID, '없는 MES W/O 입니다.'));
    if (itemCount === 0) errors.push(field('itemId', ERROR_CODE.INVALID, '없는 품목입니다.'));
    if (uomCount === 0) errors.push(field('uomId', ERROR_CODE.INVALID, '없는 단위입니다.'));
    if (enteredUomCount === 0) errors.push(field('enteredUomId', ERROR_CODE.INVALID, '없는 단위입니다.'));
    if (lot === null) {
      errors.push(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    } else if (lot.item_id !== BigInt(body.itemId)) {
      // LOT 과 품목이 갈리면 계보의 출발점이 거짓이 된다(§3-4 ⓓ).
      errors.push(field('lotId', ERROR_CODE.INVALID, '품목이 다른 LOT 입니다.'));
    } else if (lot.status_code !== LOT_NORMAL) {
      // `P-02-03` §5-2 ⌜`NORMAL` → 투입 가능 · 나머지 셋은 ⛔ 차단⌝.
      errors.push(field('lotId', ERROR_CODE.INVALID, '투입할 수 없는 상태의 LOT 입니다.'));
    }
    // 세션은 존재 + **그 W/O 소속**까지 본다 — 읽는 김에 한 줄이고 나중에 푸는 쪽이 완화다(§3-2 ⓑ).
    assertBelongs('workSessionId', session, body.workOrderId, errors, '없는 작업 세션입니다.');
    // 러닝체인지는 같은 W/O 안에서 일어난다 — `P-02-11` R42(§3-14). 체인 중복은 안 본다.
    assertBelongs('replacedConsumptionId', replaced, body.workOrderId, errors, '없는 투입입니다.');
    return { workOrder: workOrder as NonNullable<typeof workOrder>, lot: lot as NonNullable<typeof lot> };
  }

  /**
   * ⑤ 귀속 — 이 W/O 의 수령 라인 중 같은 (품목, LOT) 의 **최신 PK** 한 줄. 없으면 NULL 이고
   * 그래도 투입은 선다(#362 뒤 현장 수령 줄이 늘 있지는 않다 — 출고 귀속은 위 `resolve` 가 따로 본다).
   * ⛔ `received_qty` 상한을 검사하지 않는다 — 수령 라인에 소진량 칸이 없어 누계를 못 센다(§3-5).
   * 출고 귀속은 생산이 core 공용 조회(`core/material-issue/work-order-issues.ts`)로만 읽는다(피처 020 — I-8 §9-4 를 대신한다).
   */
  private async receiptLineOf(body: MaterialConsumptionCreate): Promise<bigint | null> {
    const line = await this.prisma.shopfloor_receipt_line.findFirst({
      where: {
        shopfloor_receipt: { work_order_id: BigInt(body.workOrderId) },
        item_id: BigInt(body.itemId),
        lot_id: BigInt(body.lotId),
      },
      orderBy: { shopfloor_receipt_line_id: 'desc' },
      select: { shopfloor_receipt_line_id: true },
    });
    return line?.shopfloor_receipt_line_id ?? null;
  }

}

/**
 * ② 형식 — 400 을 모아 던진다. `occurredAt` 의 형식은 계약 검증 가드(`format: date-time`)가 본다.
 * 짝 검사는 물리 CHECK(`ck_material_consumption_entered`)를 앞당긴 것이다 — 위반이 공용 그물에
 * 안 걸려 500 으로 샌다(I-3 A3 선례).
 */
function assertShape(body: MaterialConsumptionCreate, errors: ErrorItem[]): void {
  if (!(body.inputQty > 0)) errors.push(field('inputQty', ERROR_CODE.RANGE, '투입 수량은 0 보다 커야 합니다.'));
  const entered = [body.enteredQty, body.enteredUomId].filter((value) => value !== undefined).length;
  if (entered === 1) errors.push(field('enteredQty', ERROR_CODE.PAIR, '입력 수량과 입력 단위는 함께 옵니다.'));
  // `app.qty_t` 의 `CHECK (VALUE >= 0)` 앞당김 — 계약에 `minimum` 이 없어 음수가 그대로 온다.
  // ADMIN_CONFIRM 은 관리웹 반제품 투입 확인 오퍼레이션만 쓴다(피처 018 K-1) — POP 경로는 스캔·목록뿐이다.
  if (body.inputPathCode !== undefined && !(POP_INPUT_PATHS as readonly string[]).includes(body.inputPathCode)) {
    errors.push(field('inputPathCode', ERROR_CODE.INVALID, '투입 길은 SCAN·LIST 만 받습니다.'));
  }
  if (body.enteredQty !== undefined && !(body.enteredQty >= 0)) {
    errors.push(field('enteredQty', ERROR_CODE.RANGE, '입력 수량은 0 보다 작을 수 없습니다.'));
  }
  // `app.code_t` 도메인 CHECK 가 빈 문자열을 거부하는데 공용 그물이 CHECK 위반을 안 잡아 500 으로 샌다 — 앞당김.
  const codes: [string, string | undefined][] = [
    ['consumptionTypeCode', body.consumptionTypeCode],
    ['changeReasonCode', body.changeReasonCode],
    ['lateEntryReasonCode', body.lateEntryReasonCode],
  ];
  for (const [name, value] of codes) {
    if (value !== undefined && value.trim() === '') {
      errors.push(field(name, ERROR_CODE.REQUIRED, '빈 값을 보낼 수 없습니다.'));
    }
  }
  // 취소 기록은 취소 오퍼레이션만 만든다(#479) — 등록으로 만들면 집계에서 빠지는 투입이 생긴다.
  if (body.consumptionTypeCode === CONSUMPTION_TYPE_CANCEL) {
    errors.push(field('consumptionTypeCode', ERROR_CODE.INVALID, '투입 취소는 취소 기능으로 하세요.'));
  }
}

/** 존재 + 「그 W/O 소속인가」를 한 자리에서 본다 — 두 선택 FK 가 같은 모양이다. */
function assertBelongs(
  name: string,
  row: { work_order_id: bigint } | null | undefined,
  workOrderId: number,
  errors: ErrorItem[],
  missing: string,
): void {
  if (row === undefined) return;
  if (row === null) errors.push(field(name, ERROR_CODE.INVALID, missing));
  else if (row.work_order_id !== BigInt(workOrderId)) {
    errors.push(field(name, ERROR_CODE.INVALID, '다른 MES W/O 의 것입니다.'));
  }
}

/** 선택 FK — 본문의 `int64` 를 옮기되 없으면 칸 자체를 안 넣는다. */
function ref(column: string, value: number | undefined): Record<string, unknown> {
  return optional(column, value === undefined ? undefined : BigInt(value));
}
