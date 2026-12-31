import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { recordTerminalWorkerAudit, type TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { type WriteTransaction, optional, resolveWorkerId } from '../../common/master';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { MaterialIssueRepicker } from '../../core/material-issue/repick';
import { NumberingService } from '../../core/numbering';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { holdsReceivedLot } from '../work-order/close-adjustment/close-adjustment-transfer';
import { assertNotFinalized } from '../work-order/final-close-guard';
import { autoIssueNumbers, type AutoIssueNumbers } from './bag-auto-issue';
import { BagSource, assertBagHeld, repickAfterTakeover, takeOverBag } from './bag-takeover';
import { postInProcessInput } from './in-process-input';
import {
  INPUT_LOT_SELECT, INPUT_WORK_ORDER_SELECT, InputLot, MobileInput, NOT_ISSUED_LOT_MESSAGE, assertMobileStarted, assertMobileWarehouse, assertNotCancelled,
  inputLotError, judgeInputItem, judgeInputSource,
} from './input-judgment';
import { MaterialConsumptionView, materialConsumptionView } from './material-consumption-view';
import { CONSUMPTION_STATUS, CONSUMPTION_TYPE_DEFAULT } from './material-consumption.constants';
import { assertRegrindInputRoom } from './regrind-input';
import { assertWipRemainingWithin } from './wip-input';

/** 투입 사이 작업 시작이 취소됐다(omf-all-around#484). */
const SESSION_GONE_MESSAGE = '작업 시작이 취소된 W/O 입니다. 작업지시 목록에서 다시 시작하세요.';

/** 투입 길(피처 018 FR-009c) — POP 경로는 스캔·목록만 받는다. 관리자 확인은 `POST …/wip-inputs` 만 쓴다. */
export const POP_INPUT_PATHS = ['SCAN', 'LIST'] as const;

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
  /** PDA 가 보낸 투입이면 그 PDA 의 조건 — 작업 중인 W/O · 지정 창고의 봉지(사용자 결정 2026-12-26). */
  mobile?: MobileInput;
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
  /** 이 W/O 로 출고되지 않은 봉지면 가져올 곳 — 투입을 적은 뒤 가져온다(`bag-takeover.ts`). */
  takeover: BagSource | null;
  /** 투입 시각의 공장 현지 날짜 — 자동 출고 · 반납 원장의 영업일. */
  businessDate: string;
  lot: InputLot;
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
    private readonly documentState: DocumentStateService,
    private readonly repicker: MaterialIssueRepicker,
  ) {}

  async create(
    body: MaterialConsumptionCreate, context: MaterialConsumptionContext,
    transact: WriteTransaction<MaterialConsumptionView> = (work, options) => this.prisma.$transaction(work, options),
  ): Promise<MaterialConsumptionView> {
    // ① 헤더 부재가 먼저다 — 본문을 다 통과해도 귀속 주체가 없으면 저장할 수 없다.
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    const errors: ErrorItem[] = [];
    assertShape(body, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    const resolved = await this.resolve(body, workerId, context.mobile);
    // ⛔ 채번은 `$transaction` 을 «열기 전»이다 — 안에서 부르면 커넥션을 둘 쥐고 풀이 마르면
    //    `P2024` 로 죽는다(I-2 R-2 · `production-result.service.ts:77-82`). 결번은 허용한다.
    // ⚠ 기간 키가 `occurredAt` 의 UTC 날짜다(I-7 `:81` 과 같은 처리) — 이 표는 `business_date` 를
    //    안 실어 C-8 미해당이고, 서버가 「오늘」로 다시 잡으면 재전송이 하루 뒤 번호를 받는다.
    const period = resolved.occurredAt.toISOString().slice(0, 10);
    const consumptionNo = await this.numbering.next(NUMBERING_DOCUMENT, resolved.plantId, period);
    const issueNumbers = resolved.takeover === null || resolved.takeover.warehouseId === null
      ? null : await autoIssueNumbers(this.numbering, resolved.plantId, resolved.businessDate);
    const view = await transact((tx) => this.write(tx, body, context, resolved, consumptionNo, issueNumbers));
    if (resolved.takeover !== null) await repickAfterTakeover({ prisma: this.prisma, numbering: this.numbering, repicker: this.repicker }, BigInt(body.lotId), resolved.takeover, context.appUserId);
    return view;
  }

  /** 최종 마감 판정 → (반제품이면 LOT 잠금·남은 수량) → ⑧ INSERT → (재공 투입이면 재공 차감) → ⑨ 같은 tx 되읽기(§3-1). */
  private async write(
    tx: Prisma.TransactionClient,
    body: MaterialConsumptionCreate,
    context: MaterialConsumptionContext,
    resolved: Resolved,
    consumptionNo: string,
    issueNumbers: AutoIssueNumbers | null,
  ): Promise<MaterialConsumptionView> {
    // 최종 마감된 W/O 는 투입·투입 정정(러닝체인지)을 받지 않는다(피처 017 FR-012). W/O 를 FOR SHARE 로 읽어 최종 마감과 줄을 세운다.
    await assertNotFinalized(tx, BigInt(body.workOrderId), 'INPUT');
    // 판정은 트랜잭션 밖에서 읽었다 — 위 잠금이 편성 수정(W/O FOR UPDATE)과 줄을 세우므로 취소가 먼저 끝났으면 여기서 거절한다.
    assertNotCancelled((await tx.work_order.findUniqueOrThrow({ where: { work_order_id: BigInt(body.workOrderId) }, select: { status_code: true } })).status_code);
    // 판정 뒤 작업 시작이 취소됐으면 PDA 투입은 여기서 거절한다 — 같은 잠금으로 줄을 선다.
    if (context.mobile !== undefined) await assertMobileStarted(tx, BigInt(body.workOrderId));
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
    // 가진 봉지도 잠그고 다시 본다 — 판정 뒤 다른 W/O 의 스캔이 바꿔 갔거나 반납됐으면 다시 스캔하게 한다.
    if (resolved.lot.lot_type_code === 'MATERIAL' && resolved.takeover === null) {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${BigInt(body.lotId)} FOR SHARE`;
      await assertBagHeld(tx, BigInt(body.workOrderId), resolved.lot, new Prisma.Decimal(body.inputQty));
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
        // 단말이 보낸 투입은 그 단말을 남긴다 — PDA 로 넣었는지 POP 으로 넣었는지 가른다(사용자 결정 2026-12-26). 관리웹 투입은 비운다.
        ...optional('terminal_id', context.terminalAudit?.terminalId),
        status_code: CONSUMPTION_STATUS,
        // 헤더 값 «그대로» — 멱등 기록이 만료된 뒤의 재전송을 이 UNIQUE 가 둘째 그물로 막는다(§3-12).
        idempotency_key: context.idempotencyKey,
        ...optional('remarks', body.remarks),
        input_path_code: body.inputPathCode ?? 'SCAN',
        created_by: context.appUserId,
      },
      select: { material_consumption_id: true },
    });
    if (resolved.takeover !== null) {
      await takeOverBag(tx, { posting: this.posting, documentState: this.documentState }, {
        workOrderId: BigInt(body.workOrderId), bag: resolved.lot, consumptionId: created.material_consumption_id,
        workerId: resolved.workerId, appUserId: context.appUserId, terminal: context.terminalAudit !== undefined,
        plantId: resolved.plantId, numbers: issueNumbers, businessDate: resolved.businessDate, occurredAt: resolved.occurredAt,
      });
    }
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
  private async resolve(body: MaterialConsumptionCreate, workerId: bigint, mobile: MobileInput | undefined): Promise<Resolved> {
    const errors: ErrorItem[] = [];
    const { workOrder, lot } = await this.assertReferences(body, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    if (mobile !== undefined) {
      assertNotCancelled(workOrder.status_code);
      await assertMobileStarted(this.prisma, workOrder.work_order_id);
    }
    const { wip, plan, component } = await judgeInputItem(this.prisma, workOrder, lot);
    const occurredAt = new Date(body.occurredAt);
    const businessDate = localDate(occurredAt, plan.production_order.plant.timezone_code);
    if (component?.virginItemId !== undefined) {
      await assertRegrindInputRoom(this.prisma, body, workOrder, component.virginItemId, businessDate);
    }
    const { receivedByTransfer, inProcess, takeover } = await judgeInputSource(this.prisma, BigInt(body.workOrderId), lot, new Prisma.Decimal(body.inputQty));
    if (mobile !== undefined) assertMobileWarehouse(takeover, mobile);
    return {
      workerId,
      bomComponentId: component?.bomComponentId ?? null,
      wip,
      inProcessBusinessDate: inProcess ? businessDate : null,
      receivedByTransfer,
      takeover,
      businessDate,
      lot,
      // 계약 ⌜서버가 이 W/O 의 공정으로 채운다⌝ — `routing_operation` 1홉이다(§3-6 ⓒ).
      actualUseProcessId: workOrder.routing_operation.process_id,
      shopfloorReceiptLineId: await this.receiptLineOf(body),
      plantId: plan.production_order.plant_id,
      occurredAt,
    };
  }

  /**
   * ③ 축마다 한 번. 없는 참조는 **400 `INVALID`** 다 — 계약이 이 경로에 404 를 선언하지
   * 않았다(§1-1). `P2003` 으로 흘리면 어느 칸인지 못 짚는다.
   * W/O 상태는 여기서 안 본다 — 취소만 막고 그것은 `judgeInputItem` 이 본다(사용자 결정 2026-12-16).
   */
  private async assertReferences(body: MaterialConsumptionCreate, errors: ErrorItem[]) {
    const [workOrder, lot, itemCount, uomCount, enteredUomCount, session, replaced] = await Promise.all([
      this.prisma.work_order.findUnique({
        where: { work_order_id: BigInt(body.workOrderId) },
        select: INPUT_WORK_ORDER_SELECT,
      }),
      this.prisma.lot.findUnique({
        where: { lot_id: BigInt(body.lotId) },
        select: INPUT_LOT_SELECT,
      }),
      this.prisma.item.count({ where: { item_id: BigInt(body.itemId) } }),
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
    const lotError = inputLotError(lot, BigInt(body.itemId));
    if (lotError !== null) errors.push(lotError);
    // 남은 수량·투입 합은 단위를 보지 않고 LOT 단위로 센다 — 다른 단위를 받으면 틀린 양이 빠진다. 환산하지 않고 거절한다(사용자 결정 2026-12-20).
    else if (uomCount > 0 && lot?.uom_id !== BigInt(body.uomId)) errors.push(field('uomId', ERROR_CODE.INVALID, 'LOT 의 단위로 투입하세요.'));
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
        shopfloor_receipt: { work_order_id: BigInt(body.workOrderId), status_code: { not: 'CANCELLED' } },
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
