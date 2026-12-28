import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { assertCodeValues, type WriteTransaction } from '../../common/master';
import { loadStockUomTable, toStockUom } from '../../core/bom';
import { fitToPackage, requestUnits, settleFitToAllocation, shortageByLine, type PackageFit } from '../../core/material-issue/package-rounding';
import { usesProductionWarehouses } from '../../core/material-issue/source-warehouse';
import { NumberingService } from '../../core/numbering';
import { PickingHandoverNotifier, PickingPlan, planPicking, writePicking } from '../../core/picking';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import {
  MaterialIssueRequestDetail,
  materialIssueRequestLineView,
  materialIssueRequestView,
} from './material-issue-request-view';
import { ISSUE_REQUEST_REGISTERED } from './material-issue-request.constants';
import { PlannedCreateResult, PlannedManualRequestCreator } from './manual-request-planned';

/** 계약 `MaterialIssueRequestCreateLine` — required 3. `bomComponentId` 가 비면 BOM 밖 품목이다. */
export interface MaterialIssueRequestCreateLine {
  bomComponentId?: number | null;
  itemId: number;
  requestedQty: number;
  uomId: number;
}

/** 계약 `MaterialIssueRequestCreate` — required 5 · 선택 3. */
export interface MaterialIssueRequestCreate {
  workOrderId: number;
  /** 생산 창고를 쓰는 공장에서만 비울 수 있다 — 라인의 생산 현장(피처 003). */
  destinationLocationId?: number | null;
  /** 이하 셋은 생산 창고를 쓰는 공장만(피처 003 · FR-011·017 · US2-12). */
  sourceWarehouseId?: number | null;
  acceptPlannedOverride?: boolean;
  requiredAt?: string | null;
  reasonCode?: string | null;
  remarks?: string | null;
  lines: MaterialIssueRequestCreateLine[];
  businessDate: string;
  occurredAt: string;
}

/**
 * 새 요청을 막는 W/O 상태 — 8값(`transitions.ts:150-161`) 중 둘이다.
 * ⛔ `COMPLETED` 는 **연다** — 마감 전이라 정정 출고가 선다. 거부하면 업무를 없앤다(R-13).
 */
const STATE_LOCKED = new Set(['CANCELLED', 'CLOSED']);

/**
 * 추가 자재 출고 요청 발행(`W-02-10` §5-6). 자동 발행(`work-order-release.service.ts`)과
 * 공유하는 것은 상태 상수와 피킹 지시 생성 코어(`core/picking` · P-12)다 — 라인의 출처가 달라
 * 도메인 간 호출은 0 이다(§4-2). ⛔ 예약은 걸지 않는다(045 ⓑ 결정) · ⛔ 중복 요청·BOM 밖
 * 품목을 막지 않는다(`W-02-10` §8 #4 · §5-3).
 */
@Injectable()
export class MaterialIssueRequestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly pickingNotices: PickingHandoverNotifier,
    // 생산 창고 공장의 경로(피처 003). 모듈은 늘 넣는다 — 비어 있으면 이 기능 전 경로만 탄다.
    private readonly planned?: PlannedManualRequestCreator,
  ) {}

  /** 응답의 `requests` 는 만든 요청 전부다 — 지금 방식 공장은 한 장이다(피처 003 · 계약 `MaterialIssueRequestCreated`). */
  async create(
    requested: MaterialIssueRequestCreate,
    appUserId: number,
    transact: WriteTransaction<PlannedCreateResult>,
  ): Promise<PlannedCreateResult> {
    const { plantId, responsibleWorkerId } = await this.assertCreatable(requested);
    const inStock = await this.inStockUom(requested, plantId);
    // 생산 창고를 쓰는 공장은 생산 창고 → 생산 현장 요청이다(FR-011). 아니면 이 기능 전 경로 그대로(FR-009a).
    if (this.planned !== undefined && (await usesProductionWarehouses(this.prisma, plantId))) {
      return this.planned.create(inStock, appUserId, plantId, transact);
    }
    const { input: fittedInput, fits: fitted } = await this.fittedToPackage(inStock, plantId);
    if (fittedInput.destinationLocationId == null) {
      throw one(field('destinationLocationId', ERROR_CODE.REQUIRED, '도착 위치를 골라야 합니다.'));
    }
    // ⛔ 번호는 `$transaction` 을 «열기 전»에 뽑는다 — 안에서 부르면 한 요청이 커넥션을 둘 쥐어
    //    풀 고갈 시 `P2024` 로 죽는다(I-2 R-2 · `release-plan.ts:78-86`). 결번은 허용한다.
    //    기간 축은 클라이언트가 준 `businessDate` 그대로다(공유계약 C-8 · CLAUDE.md).
    const no = await this.numbering.next('MATERIAL_ISSUE_REQUEST', plantId, fittedInput.businessDate);
    const picking = await planPicking(this.prisma, this.numbering, {
      plantId,
      demands: fittedInput.lines.map((line, index) => ({
        lineNo: index + 1,
        itemId: BigInt(line.itemId),
        uomId: BigInt(line.uomId),
        qty: new Prisma.Decimal(line.requestedQty),
      })),
      periodDate: fittedInput.businessDate,
      assignedWorkerId: responsibleWorkerId,
    });
    const short = shortageByLine(picking.shortages);
    const fits = fitted.map((fit, index) => settleFitToAllocation(fit, short.get(index + 1) ?? new Prisma.Decimal(0)));
    const input = {
      ...fittedInput,
      lines: fittedInput.lines.map((line, index) => ({ ...line, requestedQty: fits[index].requestedQty.toNumber() })),
    };
    return transact(async (tx) => {
      const detail = await this.write(tx, input, fits, no, picking, appUserId);
      return { ...detail, requests: [detail.materialIssueRequest] };
    });
  }

  /**
   * 줄을 재고 단위로 바꾼다 — 가용 비교·피킹 배정이 재고 단위로만 센다. 배포와 같은 함수(`core/bom` `toStockUom`)라
   * 「BOM 소요량 불러오기」가 낸 수량과 어긋나지 않는다. 환산이 없는 단위는 받지 않는다(받으면 피킹이 비어 결품이 된다).
   */
  private async inStockUom(input: MaterialIssueRequestCreate, plantId: bigint): Promise<MaterialIssueRequestCreate> {
    const plant = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const table = await loadStockUomTable(this.prisma, input.lines.map((line) => BigInt(line.itemId)), localDate(new Date(), plant.timezone_code));
    const errors: ErrorItem[] = [];
    const lines = input.lines.map((line, index) => {
      const conversion = toStockUom(table, BigInt(line.itemId), BigInt(line.uomId), new Prisma.Decimal(line.requestedQty));
      if (conversion.stockQty === null) {
        const stock = table.uoms.get(conversion.stockUomId)?.code ?? '';
        errors.push(field(`lines[${index}].uomId`, ERROR_CODE.INVALID, `재고 단위(${stock})로 환산할 수 없습니다. 품목 환산을 등록하거나 재고 단위로 요청하세요.`));
        return line;
      }
      return { ...line, uomId: Number(conversion.stockUomId), requestedQty: conversion.stockQty.toNumber() };
    });
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    return { ...input, lines };
  }

  /**
   * 요청 수량을 품목 소포장 배수로 맞춘다 — 피킹 배정 «전»이라 계획·출고 수량이 맞춘 요청과 같아진다.
   * 생산 창고 공장의 요청(통째 출고)은 이 앞에서 갈라져 맞추지 않는다.
   */
  private async fittedToPackage(
    input: MaterialIssueRequestCreate,
    plantId: bigint,
  ): Promise<{ input: MaterialIssueRequestCreate; fits: PackageFit[] }> {
    const plant = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const units = await requestUnits(this.prisma, input.lines.map((line) => BigInt(line.itemId)), localDate(new Date(), plant.timezone_code));
    const fits = input.lines.map((line) =>
      fitToPackage(new Prisma.Decimal(line.requestedQty), BigInt(line.uomId), units.get(BigInt(line.itemId))),
    );
    return {
      input: { ...input, lines: input.lines.map((line, index) => ({ ...line, requestedQty: fits[index].requestedQty.toNumber() })) },
      fits,
    };
  }

  /** 헤더 → 라인 → 같은 트랜잭션에서 되읽기(§4-1 ②③④ · 상세 매퍼는 PR ② 것 그대로다). */
  private async write(
    tx: Prisma.TransactionClient,
    input: MaterialIssueRequestCreate,
    fits: readonly PackageFit[],
    issueRequestNo: string,
    picking: PickingPlan,
    appUserId: number,
  ): Promise<MaterialIssueRequestDetail> {
    const header = await tx.material_issue_request.create({
      data: {
        issue_request_no: issueRequestNo,
        work_order_id: input.workOrderId,
        destination_location_id: input.destinationLocationId as number,
        required_at: input.requiredAt == null ? null : new Date(input.requiredAt),
        status_code: ISSUE_REQUEST_REGISTERED,
        // 주체는 세션 계정이다 — 자동 발행(`work-order-release.service.ts:111`)과 같은 축이라야
        // 같은 표에 주체가 반쪽만 남지 않는다(R-12).
        requested_by: appUserId,
        reason_code: input.reasonCode ?? null,
        remarks: input.remarks ?? null,
        created_by: appUserId,
      },
    });
    // ⛔ `businessDate`·`occurredAt` 을 «안 담는다» — 담을 칸이 없고 이 전표는 원장을 안 지난다.
    await tx.material_issue_request_line.createMany({
      data: input.lines.map((line, index) => ({
        material_issue_request_id: header.material_issue_request_id,
        // 서버가 부여한다 — 본문 순서 그대로 1..M 이다.
        line_no: index + 1,
        bom_component_id: line.bomComponentId ?? null,
        item_id: line.itemId,
        requested_qty: line.requestedQty,
        required_qty: fits[index].requiredQty,
        package_qty: fits[index].packageQty,
        cart_load_qty: fits[index].cartLoadQty,
        // 발행은 0 으로 만든다 — 올리는 것은 출고 전기다(P-16 · 046 해소).
        uom_id: line.uomId,
        created_by: appUserId,
      })),
    });
    const lines = await tx.material_issue_request_line.findMany({
      where: { material_issue_request_id: header.material_issue_request_id },
      orderBy: { line_no: 'asc' },
    });
    const pickings = await writePicking(
      tx,
      picking,
      {
        materialIssueRequestId: header.material_issue_request_id,
        issueRequestNo,
        // 기출고를 되짚는 축 — `createMany` 가 id 를 안 줘 되읽은 것을 쓴다(P-16).
        requestLineIds: new Map(
          lines.map((line) => [line.line_no, line.material_issue_request_line_id]),
        ),
      },
      appUserId,
    );
    await this.pickingNotices.notify(tx, pickings, {
      workOrderId: header.work_order_id,
      issueRequest: { id: header.material_issue_request_id, no: header.issue_request_no },
    });
    return {
      materialIssueRequest: materialIssueRequestView(header),
      lines: lines.map((line) => materialIssueRequestLineView(line)),
    };
  }

  /**
   * 트랜잭션 «밖»의 검증(§4-4)이고 돌려주는 것은 **W/O 의 공장**이다 — `work_order` 에
   * `plant_id` 가 없어 `production_plan.production_order.plant_id` 로 푼다(I-6 R-7 의 단일 축).
   * ⛔ 없는 id 를 넘기면 FK 위반이 500 으로 샌다 — 밖의 읽기라 FK 가 최종 방어다
   *    (`goods-issue-rules.ts:10-12` 와 같은 규약).
   */
  private async assertCreatable(
    input: MaterialIssueRequestCreate,
  ): Promise<{ plantId: bigint; responsibleWorkerId: bigint | null }> {
    const errors: ErrorItem[] = [];
    // 계약이 `minItems: 1` 을 걸었으나 서비스가 스스로 선다(가드 밖에서 부르는 자리가 생겨도).
    if (input.lines.length === 0) errors.push(field('lines', ERROR_CODE.LINE_REQUIRED, '요청 라인이 1건 이상이어야 합니다.'));
    for (const [index, line] of input.lines.entries()) {
      // 물리 CHECK 를 앞당긴다 — CHECK 위반은 공용 그물에 안 걸려 500 으로 샌다.
      if (!(line.requestedQty > 0)) errors.push(field(`lines[${index}].requestedQty`, ERROR_CODE.RANGE, '요청 수량은 0 보다 커야 합니다.'));
    }
    assertMoments(input, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    // FK 그물 — 축마다 한 번씩 `IN` 으로 모아 읽는다(라인 수와 무관하게 왕복 5회다).
    const ids = (of: (l: MaterialIssueRequestCreateLine) => number | null | undefined): number[] =>
      [...new Set(input.lines.map(of).filter((id): id is number => id != null))];
    const [workOrder, locations, items, uoms, components] = await Promise.all([
      this.prisma.work_order.findUnique({
        where: { work_order_id: input.workOrderId },
        select: {
          status_code: true,
          responsible_worker_id: true,
          production_plan: { select: { production_order: { select: { plant_id: true } } } },
        },
      }),
      input.destinationLocationId == null ? Promise.resolve(1) : this.prisma.location.count({ where: { location_id: input.destinationLocationId, is_active: true } }),
      this.prisma.item.findMany({ where: { item_id: { in: ids((l) => l.itemId) } }, select: { item_id: true } }),
      this.prisma.uom.findMany({ where: { uom_id: { in: ids((l) => l.uomId) } }, select: { uom_id: true } }),
      this.prisma.bom_component.findMany({
        where: { bom_component_id: { in: ids((l) => l.bomComponentId) } },
        select: { bom_component_id: true },
      }),
    ]);

    // ⛔ 404 가 아니라 400 `INVALID` 다 — 계약이 이 경로에 404 를 선언하지 않았다(R-16 ⓒ).
    if (workOrder === null) {
      errors.push(field('workOrderId', ERROR_CODE.INVALID, '없는 MES W/O 입니다.'));
    } else if (STATE_LOCKED.has(workOrder.status_code)) {
      // 취소·마감된 W/O 에 새 요청을 막는다. 이미 발행된 요청은 건드리지 않는다 — 038 이
      // 답하면 뒤쪽을 연다(I-8.md §4-5).
      errors.push(field('workOrderId', ERROR_CODE.STATE_LOCKED, '취소·마감된 MES W/O 입니다.'));
    }
    if (locations === 0) errors.push(field('destinationLocationId', ERROR_CODE.INVALID, '없거나 사용 중지된 위치입니다.'));
    const itemIds = new Set(items.map((row) => Number(row.item_id)));
    const uomIds = new Set(uoms.map((row) => Number(row.uom_id)));
    const componentIds = new Set(components.map((row) => Number(row.bom_component_id)));
    for (const [index, line] of input.lines.entries()) {
      const at = `lines[${index}]`;
      if (!itemIds.has(line.itemId)) errors.push(field(`${at}.itemId`, ERROR_CODE.INVALID, '없는 품목입니다.'));
      if (!uomIds.has(line.uomId)) errors.push(field(`${at}.uomId`, ERROR_CODE.INVALID, '없는 단위입니다.'));
      if (line.bomComponentId != null && !componentIds.has(line.bomComponentId)) {
        errors.push(field(`${at}.bomComponentId`, ERROR_CODE.INVALID, '없는 BOM 구성입니다.'));
      }
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    // ⛔ `reasonCode` 를 필수로 만들지 않는다 — 계약이 nullable 이고 `W-02-10` §6 이 「사유
    //    미선택은 화면이 막는다 — DB 는 안 막는다」로 적었다. 값이 오면 목록을 본다(§4-4).
    await assertCodeValues(this.prisma, [
      { field: 'reasonCode', value: input.reasonCode, groupCode: 'MATERIAL_ISSUE_REQUEST_REASON' },
    ]);
    const plantId = workOrder?.production_plan?.production_order.plant_id;
    // I-6 R-6 이 계획 없는 배포를 막았으나 그 전에 생긴 W/O 가 남아 있을 수 있다.
    if (plantId == null) throw one(field('workOrderId', ERROR_CODE.INVALID, '공장을 풀 계획이 없습니다(문의 040).'));
    return { plantId, responsibleWorkerId: workOrder?.responsible_worker_id ?? null };
  }
}

/**
 * 시각의 «형식»만 본다. ⛔ 정규식만으로는 `2026-13-39` 가 통과한다 — 저장은 안 되지만 채번의
 * 기간 축으로 들어가 `MIR-20261339-0001` 이 전표 번호에 영구히 남는다
 * (`goods-issue-rules.ts:105-125` 글자 그대로). 셋 중 `requiredAt` 만 담을 칸이 있다. */
function assertMoments(input: MaterialIssueRequestCreate, errors: ErrorItem[]): void {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(input.businessDate) ||
    Number.isNaN(Date.parse(`${input.businessDate}T00:00:00Z`))
  ) {
    errors.push(field('businessDate', ERROR_CODE.INVALID, 'YYYY-MM-DD 형식의 실재하는 날짜여야 합니다.'));
  }
  for (const name of ['occurredAt', 'requiredAt'] as const) {
    const value = input[name];
    if (value != null && Number.isNaN(Date.parse(value))) errors.push(field(name, ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
  }
}
