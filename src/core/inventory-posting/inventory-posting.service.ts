import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { OutboxService } from '../outbox';
import { BalanceLockKey, lockBalancesInOrder } from './balance-lock';
import { MovedLine, moveBalances } from './balance-moves';
import { assertOpenLocations, reopenLocations } from './closed-location';
import { enqueueStockSend, movedToErp } from './erp-stock-send';
import { assertLeafDestinations } from './leaf-location';
import { assertAllowedItems } from './location-item';
import { movesTogether, postTogether, receivesOnlyOnce } from './posting-many';
import {
  PostingEndpoint,
  PostingInput,
  PostingLine,
  PostingResult,
  ReverseInput,
  ReverseResult,
} from './posting.types';
import {
  ConsumeMove,
  PickMove,
  ReserveMove,
  consumeBalances,
  pickBalances,
  reserveBalances,
} from './reservation-qty';
import {
  REVERSAL_NO_SUFFIX,
  assertReversible,
  findReversal,
  insertReversalHeader,
  reversedLine,
} from './reversal';

/** 잔량 행이 서려면 조직 축 셋이 필요한데, 창고가 그것을 안다. */
interface OrgAxis {
  legalEntityId: bigint;
  businessUnitId: bigint;
  plantId: bigint;
}

/** 전기 한 건 동안 읽어 둔 창고별 조직 축. 전기마다 새로 만든다 — 전기 사이에 넘겨 쓰지 않는다. */
type OrgAxisByWarehouse = Map<number, OrgAxis>;

/**
 * 재고를 바꾸는 **유일한 길**.
 *
 * ⛔ 도메인 서비스가 `inventory_balance` 를 직접 UPDATE 하지 않는다 — 결정 08 의
 * 「잔량 직접 덮어쓰기 금지」가 그 뜻이고, 원장 트리거가 UPDATE·DELETE 를 막는다
 * (정정은 역트랜잭션이다).
 *
 * ⛔ 유형 → 무엇을 움직인다 표를 두지 않는다. `TRANSACTION_TYPE` 값 목록이 아직
 * 미확정이라(`omf-mes#213`) 그 표를 지금 만들면 정해지지 않은 정책을 지어내는 것이 된다.
 * 대신 **라인의 `from`/`to` 가 이동을 말한다** — 유형 목록 없이도 완전하다.
 *
 * ⛔ `reserved_qty`·`picked_qty` 는 «원장 라인»이 건드리지 않는다 — 원장 라인에 그 칸이 없고
 * 예약은 `inventory.inventory_reservation` 이 정본이다. 대신 `reserve()`·`pick()`·`consume()` 이
 * 그 두 칸의 유일한 통로다(`reservation-qty.ts`).
 *
 * ⭐ 「어느 잔액 행에 거는가」는 04 제품 피킹이 답을 줬다 — (품목·LOT)로 잠가 **정확히 한 행**일 때만
 * 그 행에 건다(I-22 §6-3 · `lockBalancesByItemLot`). 01 자재 출고요청은 여전히 그 근거가 없어
 * `reserve()` 를 부르지 않는다(I-8.md §5 · 문의 045).
 */
@Injectable()
export class InventoryPostingService {
  constructor(private readonly outbox: OutboxService) {}

  /** 호출자가 연 트랜잭션 «안»에서 돈다 — 한 오퍼레이션이 한 트랜잭션이다. */
  async post(tx: Prisma.TransactionClient, input: PostingInput): Promise<PostingResult> {
    const existing = await tx.inventory_transaction.findFirst({
      where: {
        idempotency_key: input.idempotencyKey,
        business_date: new Date(input.businessDate),
      },
      select: { inventory_transaction_id: true },
    });
    // 재전송을 흡수한다. UNIQUE (idempotency_key, business_date) 가 정본이고 이 조회는
    // 그것을 앞당겨 보는 것뿐이다 — 경합은 아래 INSERT 가 유일 위반으로 받는다.
    if (existing) {
      return {
        inventoryTransactionId: existing.inventory_transaction_id,
        businessDate: input.businessDate,
        alreadyPosted: true,
      };
    }

    await assertLeafDestinations(tx, input.lines);
    await assertAllowedItems(tx, input.lines);

    // 첫 `moveBalances()` «앞»에 라인 전건의 from·to 잔액 행을 id 오름차순으로 한 번에 잠근다 —
    // `:cancel`(id 오름차순)과 `POST /goods-receipts`(라인 순서)가 같은 두 행을 반대 순서로
    // 잡는 교착 창을 닫는다(I-4 R-1 ①② · I-5 R-5). 잠글 뿐 판정하지 않는다.
    const org: OrgAxisByWarehouse = new Map();
    await lockBalancesInOrder(tx, await this.balanceKeys(tx, input.lines, org));

    const header = await tx.inventory_transaction.create({
      data: {
        business_date: new Date(input.businessDate),
        transaction_no: input.transactionNo,
        transaction_type_code: input.transactionTypeCode,
        plant_id: input.plantId,
        occurred_at: input.occurredAt,
        source_document_type_code: input.sourceDocumentTypeCode,
        source_document_id: input.sourceDocumentId,
        status_code: input.statusCode,
        idempotency_key: input.idempotencyKey,
        ...(input.createdBy === undefined ? {} : { created_by: input.createdBy }),
      },
      select: { inventory_transaction_id: true },
    });
    const moved = await moveBalances(tx, input.occurredAt, input.lines, (id) => org.get(id) as OrgAxis);
    await this.writeLines(tx, header.inventory_transaction_id, input, input.lines, moved, (index) => index + 1);
    await assertOpenLocations(tx, input.lines);
    await enqueueStockSend(tx, this.outbox, {
      id: header.inventory_transaction_id,
      businessDate: input.businessDate,
      typeCode: input.transactionTypeCode,
      sourceDocumentTypeCode: input.sourceDocumentTypeCode,
      sourceDocumentId: input.sourceDocumentId,
      lines: input.lines.map((line) => ({ fromWarehouseId: line.from?.warehouseId, toWarehouseId: line.to?.warehouseId })),
      ...(input.erpMove === undefined ? {} : { erpMove: input.erpMove }),
    });

    return {
      inventoryTransactionId: header.inventory_transaction_id,
      businessDate: input.businessDate,
      alreadyPosted: false,
    };
  }

  /**
   * 여러 건을 같은 트랜잭션에서 — 결과는 건마다 `post()` 한 것과 같다. 받기만 하고 겹치지 않는 건들과 시각이 같은 건들은
   * 문장 몇 개로 묶고(`posting-many.ts`), 아니면 한 건씩 돈다.
   */
  async postMany(tx: Prisma.TransactionClient, inputs: PostingInput[]): Promise<PostingResult[]> {
    if (inputs.length > 1 && (receivesOnlyOnce(inputs) || movesTogether(inputs))) return postTogether(tx, this.outbox, inputs);
    const results: PostingResult[] = [];
    for (const input of inputs) results.push(await this.post(tx, input));
    return results;
  }

  /**
   * 전기된 원장을 되돌린다 — 원 라인의 `from`/`to` 를 **맞바꾼** 새 트랜잭션을 만든다.
   * 부호를 뒤집지 않는 이유는 라인의 `qty > 0` CHECK 다(I-5.md §3-2).
   *
   * 역트랜잭션의 영업일은 원 트랜잭션의 것이다 — `:cancel` 이 `businessDate` 를 안 받는다
   * (계약 실측). 서버가 수신 시각으로 다시 잡지 않는다(C-8 · CLAUDE.md). 04 `ShipmentCancel`
   * 은 같은 행위에 `businessDate` 를 required 로 실었다 — I-5.md §3-4 · 문의 032.
   *
   * ⛔ 되짚기 칸(`goods_receipt_line.inventory_transaction_line_id` 등)은 건드리지 않는다 —
   * 「이 문서 라인이 어느 원장 줄로 들어갔나」는 취소해도 사실이다(B-3 이력 불변).
   */
  async reverse(tx: Prisma.TransactionClient, input: ReverseInput): Promise<ReverseResult> {
    const businessDate = new Date(input.businessDate);
    // 키가 `REVERSAL:` 이 아니어도 「이미 되돌렸다」가 사실이다 — I-14 가 `post()` 로 낸
    // 역분개도 같은 짝 칸을 채운다(I-5 R-3).
    const already = await findReversal(tx, input.inventoryTransactionId, businessDate);
    if (already !== null) return already;

    const original = await tx.inventory_transaction.findUniqueOrThrow({
      where: {
        inventory_transaction_id_business_date: {
          inventory_transaction_id: input.inventoryTransactionId,
          business_date: businessDate,
        },
      },
      include: { inventory_transaction_line: { orderBy: { line_no: 'asc' } } },
    });
    const rows = original.inventory_transaction_line;
    const lines = rows.map(reversedLine);
    const transactionNo = `${original.transaction_no}${REVERSAL_NO_SUFFIX}`;

    const org: OrgAxisByWarehouse = new Map();
    const locked = await lockBalancesInOrder(tx, await this.balanceKeys(tx, lines, org));

    // 잠금 뒤 되읽기가 경합의 그물이다 — INSERT 의 P2002 를 잡아 되읽는 길은 abort 된 tx 안이라
    // 25P02 로 막힌다(리뷰 #217). 두 `reverse()` 가 같은 잔액 행을 잡으므로 뒤 트랜잭션은 앞이
    // 커밋한 뒤에야 잠금을 얻고, READ COMMITTED 재조회가 앞이 만든 역행을 본다.
    // ⛔ `assertReversible` «앞»이라야 한다 — 앞 트랜잭션이 이미 되돌려 `to` 쪽 잔액이 줄어 있어,
    // 뒤에 두면 하한 검사가 먼저 400 NEGATIVE_BALANCE 를 던져 흡수에 못 닿는다.
    const won = await findReversal(tx, input.inventoryTransactionId, businessDate);
    if (won !== null) return won;

    assertReversible(lines, locked);

    const header = await insertReversalHeader(tx, input, original, transactionNo);

    const moved = await moveBalances(tx, input.occurredAt, lines, (id) => org.get(id) as OrgAxis);
    // 원 `line_no` 를 그대로 쓴다 — 헤더가 달라 `uq_inventory_transaction_line` 을 안 깨고
    // 원 라인과 1:1 로 읽힌다.
    await this.writeLines(tx, header.inventory_transaction_id, input, lines, moved, (index) => rows[index].line_no);
    await reopenLocations(tx, lines);
    await enqueueStockSend(tx, this.outbox, {
      id: header.inventory_transaction_id,
      businessDate: input.businessDate,
      typeCode: original.transaction_type_code,
      sourceDocumentTypeCode: original.source_document_type_code,
      sourceDocumentId: original.source_document_id,
      lines: rows.map((row) => ({ fromWarehouseId: row.from_warehouse_id, toWarehouseId: row.to_warehouse_id })),
      erpMove: await movedToErp(tx, BigInt(input.inventoryTransactionId)),
    });

    return {
      inventoryTransactionId: header.inventory_transaction_id,
      transactionNo,
      businessDate: input.businessDate,
      alreadyReversed: false,
    };
  }

  /**
   * 예약 걸기 — 잔액의 `reserved` 를 올리고 예약 행을 만든다. 만든 예약 id 를 순서대로 돌려준다.
   * ⭐ 04 제품 피킹은 이것을 `pick(…, inventoryReservationId)` 로 **곧바로 이어** 같은 트랜잭션에서
   * 푼다(I-22 §6-2 ⓒ안) — 순변화는 `picked += Δ` 하나이고 `reserved` 는 0 이다.
   */
  async reserve(tx: Prisma.TransactionClient, moves: ReserveMove[]): Promise<bigint[]> {
    return reserveBalances(tx, moves);
  }

  /**
   * 피킹 — 잔액의 `reserved`/`picked` 와 예약의 `consumed_qty` 를 옮긴다. `post()` 와 같은 규약으로
   * 호출자가 연 트랜잭션 «안»에서, 호출자가 이미 잠근 행 위에서 돈다(§3-4).
   */
  async pick(tx: Prisma.TransactionClient, moves: PickMove[]): Promise<void> {
    await pickBalances(tx, moves);
  }

  /** 소진 — 출고가 `on_hand` 를 내리기 «전»에 그만큼의 `picked_qty` 를 내린다. */
  async consume(tx: Prisma.TransactionClient, moves: ConsumeMove[]): Promise<void> {
    await consumeBalances(tx, moves);
  }

  /**
   * 줄 전부를 한 번에 적는다. ⛔ 잔량을 먼저 옮기고(`moveBalances`) 그 결과를 적는다 — `from`/`to_qty_after_transaction` 은
   * 「이 전기 «뒤»의 잔량」이라 순서가 뜻을 정한다.
   */
  private async writeLines(
    tx: Prisma.TransactionClient,
    headerId: bigint,
    input: { businessDate: string; createdBy?: number },
    lines: readonly PostingLine[],
    moved: readonly MovedLine[],
    lineNoOf: (index: number) => number,
  ): Promise<void> {
    await tx.inventory_transaction_line.createMany({
      data: lines.map((line, index) => ({
        inventory_transaction_id: headerId,
        business_date: new Date(input.businessDate),
        line_no: lineNoOf(index),
        item_id: line.itemId,
        ...(line.lotId === undefined ? {} : { lot_id: line.lotId }),
        qty: line.qty,
        uom_id: line.uomId,
        ...this.endpointColumns('from', line.from),
        ...this.endpointColumns('to', line.to),
        ownership_type_code: line.ownershipTypeCode,
        ...(line.ownerPartnerId === undefined ? {} : { owner_partner_id: line.ownerPartnerId }),
        ...(moved[index].from === null ? {} : { from_qty_after_transaction: moved[index].from }),
        ...(moved[index].to === null ? {} : { to_qty_after_transaction: moved[index].to }),
        ...(input.createdBy === undefined ? {} : { created_by: input.createdBy }),
      })),
    });
  }

  /** 라인 전건의 from·to 를 한 문장에 담을 7칸 키로 편다 — 조직 3축은 창고가 안다. */
  private async balanceKeys(
    tx: Prisma.TransactionClient,
    lines: PostingLine[],
    org: OrgAxisByWarehouse,
  ): Promise<BalanceLockKey[]> {
    const keys: BalanceLockKey[] = [];
    for (const line of lines) {
      for (const endpoint of [line.from, line.to]) {
        if (endpoint === undefined) continue;
        keys.push({
          ...(await this.orgAxis(tx, endpoint.warehouseId, org)),
          warehouseId: BigInt(endpoint.warehouseId),
          locationId: BigInt(endpoint.locationId),
          itemId: BigInt(line.itemId),
          lotKey: BigInt(line.lotId ?? 0),
        });
      }
    }
    return keys;
  }

  private endpointColumns(
    side: 'from' | 'to',
    endpoint: PostingEndpoint | undefined,
  ): Record<string, unknown> {
    if (!endpoint) return {};
    return {
      [`${side}_warehouse_id`]: endpoint.warehouseId,
      [`${side}_location_id`]: endpoint.locationId,
      [`${side}_quality_status_code`]: endpoint.qualityStatusCode,
      [`${side}_inventory_status_code`]: endpoint.inventoryStatusCode,
    };
  }

  /**
   * 창고의 조직 3축. 한 전기 안에서는 창고마다 한 번만 읽는다 — 줄마다 다시 읽으면 소포장 500조각 출고가
   * 이 조회만 수천 번 해 트랜잭션 제한 시간에 가까워진다.
   */
  private async orgAxis(tx: Prisma.TransactionClient, warehouseId: number, known: OrgAxisByWarehouse): Promise<OrgAxis> {
    const seen = known.get(warehouseId);
    if (seen !== undefined) return seen;
    const warehouse = await tx.warehouse.findUniqueOrThrow({
      where: { warehouse_id: warehouseId },
      select: { business_unit_id: true, plant_id: true, plant: { select: { legal_entity_id: true } } },
    });
    const axis = {
      legalEntityId: warehouse.plant.legal_entity_id,
      businessUnitId: warehouse.business_unit_id,
      plantId: warehouse.plant_id,
    };
    known.set(warehouseId, axis);
    return axis;
  }
}
