import { ConflictException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { IdempotencyContext, IdempotencyService } from '../../common/idempotency';
import { assertCodeValues } from '../../common/master';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { InventoryCountQueryService } from './inventory-count-query.service';
import { InventoryCountDetail } from './inventory-count-view';

export interface InventoryCountCreate {
  countTypeCode: string;
  warehouseId: number;
  plannedDate: string;
  blindCount?: boolean;
  /** 자재 / 제품 재고 관리의 범위(omf-all-around#375) — 그 품목 유형의 재고만 담는다. 비우면 창고 전체. */
  itemTypeCode?: string[];
}

interface SnapshotRow {
  location_id: bigint;
  item_id: bigint;
  lot_id: bigint | null;
  uom_id: bigint;
  system_qty: Prisma.Decimal;
}

const TYPE_GROUP = 'INVENTORY_COUNT_TYPE';
const NUMBER_RETRY = 3;

@Injectable()
export class InventoryCountCreateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queries: InventoryCountQueryService,
    private readonly numbering: NumberingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async create(
    input: InventoryCountCreate,
    context: IdempotencyContext & { appUserId: number },
  ): Promise<{ detail: InventoryCountDetail; versionNo: number }> {
    const replay = await this.idempotency.replayExisting<{
      detail: InventoryCountDetail;
      versionNo: number;
    }>(context);
    if (replay !== undefined) return replay.body;

    await assertCodeValues(this.prisma, [
      { field: 'countTypeCode', value: input.countTypeCode, groupCode: TYPE_GROUP },
    ]);
    const warehouse = await this.prisma.warehouse.findUnique({
      where: { warehouse_id: input.warehouseId },
      select: { warehouse_id: true, plant_id: true },
    });
    if (warehouse === null) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('warehouseId', ERROR_CODE.INVALID, '없는 창고입니다.'),
      ]);
    }

    for (let attempt = 0; attempt <= NUMBER_RETRY; attempt += 1) {
      // NumberingService는 자체 커넥션을 잡으므로 멱등 트랜잭션을 열기 전에 부른다.
      const inventoryCountNo = await this.numbering.next(
        'INVENTORY_COUNT',
        warehouse.plant_id,
        input.plannedDate,
      );
      try {
        const outcome = await this.idempotency.run(context, (tx) =>
          this.createWithin(
            tx,
            input,
            warehouse.warehouse_id,
            inventoryCountNo,
            context.appUserId,
          ),
        );
        return outcome.body;
      } catch (error) {
        if (!isDuplicateNo(error)) throw error;
      }
    }
    throw new ConflictException('user', '실사번호를 매기지 못했습니다. 다시 시도해 주세요.');
  }

  private async createWithin(
    tx: Prisma.TransactionClient,
    input: InventoryCountCreate,
    warehouseId: bigint,
    inventoryCountNo: string,
    appUserId: number,
  ): Promise<{ detail: InventoryCountDetail; versionNo: number }> {
    const scoped = input.itemTypeCode !== undefined && input.itemTypeCode.length > 0;
    await assertNoOpenCount(tx, warehouseId, scoped ? input.itemTypeCode : undefined);
    const snapshot = await snapshotOf(tx, warehouseId, scoped ? input.itemTypeCode : undefined);
    // 범위는 DB 에 적지 않고 담긴 품목으로 가린다(#375 결정 12-02) — 빈 실사는 어느 메뉴의 것인지 알 수 없어 만들지 않는다.
    if (scoped && snapshot.length === 0) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('warehouseId', ERROR_CODE.INVALID, '이 창고에는 담을 재고가 없습니다.'),
      ]);
    }
    const negative = snapshot.find((row) => row.system_qty.isNegative());
    if (negative !== undefined) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field(
          'warehouseId',
          ERROR_CODE.INVALID,
          '음수 장부가 있어 실사를 시작할 수 없습니다. 설계 질의 276의 회신이 필요합니다.',
        ),
      ]);
    }
    const countedAt = new Date();
    const created = await tx.inventory_count.create({
      data: {
        inventory_count_no: inventoryCountNo,
        count_type_code: input.countTypeCode,
        warehouse_id: warehouseId,
        planned_date: new Date(`${input.plannedDate}T00:00:00.000Z`),
        blind_count: input.blindCount ?? false,
        status_code: 'IN_PROGRESS',
        created_by: appUserId,
        updated_by: appUserId,
        inventory_count_line: {
          create: snapshot.map((row, index) => ({
            line_no: index + 1,
            location_id: row.location_id,
            item_id: row.item_id,
            lot_id: row.lot_id,
            system_qty: row.system_qty,
            counted_qty: 0,
            uom_id: row.uom_id,
            counted_at: countedAt,
            counted: false,
            created_by: appUserId,
          })),
        },
      },
      select: { inventory_count_id: true },
    });
    return this.queries.getWithin(tx, Number(created.inventory_count_id));
  }
}

/**
 * 한 창고에 진행 중인 실사는 하나다(omf-all-around#393). 범위(#375)는 DB 에 없어 기존 실사는 범위를 주고
 * 열었든 안 주고 열었든 «담긴 품목 유형»으로만 겹침을 가린다 — 자재 실사와 제품 실사는 같은 창고에서 함께
 * 열 수 있다. 범위를 주고 열면 그 유형 품목이 담긴 실사와 줄이 없는 실사만 겹친 것으로 보고, 범위 없이
 * 열면 진행 중인 실사 전부와 겹친다. ⚠ 한계: 범위 없이 연 실사에 그때 제품만 담겼다면 자재 범위 개시와
 * 겹치지 않는 것으로 판정되고, 그 뒤 현장 신규 줄로 자재가 들어오면 두 실사가 겹친다.
 * 운영에 이미 겹친 실사가 있을 수 있어 유일 색인 대신 창고별 advisory 잠금으로 동시 개시를 줄 세운다.
 */
async function assertNoOpenCount(
  tx: Prisma.TransactionClient,
  warehouseId: bigint,
  itemTypeCodes: string[] | undefined,
): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`inventory-count-open:${warehouseId}`}, 0))::text`;
  const open = await tx.inventory_count.findFirst({
    where: {
      warehouse_id: warehouseId,
      status_code: { in: ['PLANNED', 'IN_PROGRESS'] },
      ...(itemTypeCodes === undefined
        ? {}
        : {
            OR: [
              { inventory_count_line: { none: {} } },
              { inventory_count_line: { some: { item: { item_type_code: { in: itemTypeCodes } } } } },
            ],
          }),
    },
    orderBy: { inventory_count_id: 'asc' },
    select: { inventory_count_no: true },
  });
  if (open !== null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field(
        'warehouseId',
        ERROR_CODE.STATE_LOCKED,
        `진행 중인 실사가 있는 창고입니다. 그 실사를 마감한 뒤 여세요. (${open.inventory_count_no})`,
      ),
    ]);
  }
}

/**
 * 라인이 보존하는 네 축으로 실제 장부 on_hand를 합친다. 음수도 장부 사실이라 자르지 않는다(통보 276).
 * 이동 중(`IN_TRANSIT`)은 받기 전이라 그 위치에 없다 — 세면 실사가 부족으로 털어 버린다(사용자 결정 2026-12-21).
 */
export async function snapshotOf(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  warehouseId: bigint,
  itemTypeCodes?: string[],
): Promise<SnapshotRow[]> {
  if (itemTypeCodes !== undefined) {
    return tx.$queryRaw<SnapshotRow[]>`
      SELECT location_id, item_id, lot_id, uom_id, SUM(on_hand_qty) AS system_qty
        FROM inventory.inventory_balance
       WHERE warehouse_id = ${warehouseId} AND inventory_status_code <> 'IN_TRANSIT'
         AND item_id IN (SELECT item_id FROM mdm.item WHERE item_type_code = ANY(${itemTypeCodes}::text[]))
       GROUP BY location_id, item_id, lot_id, uom_id
      HAVING SUM(on_hand_qty) <> 0
       ORDER BY location_id ASC, item_id ASC, lot_id ASC NULLS FIRST, uom_id ASC`;
  }
  return tx.$queryRaw<SnapshotRow[]>`
    SELECT location_id, item_id, lot_id, uom_id, SUM(on_hand_qty) AS system_qty
      FROM inventory.inventory_balance
     WHERE warehouse_id = ${warehouseId} AND inventory_status_code <> 'IN_TRANSIT'
     GROUP BY location_id, item_id, lot_id, uom_id
    HAVING SUM(on_hand_qty) <> 0
     ORDER BY location_id ASC, item_id ASC, lot_id ASC NULLS FIRST, uom_id ASC`;
}

/** `uq` 위반이 실사번호 때문일 때만 새 번호를 뽑는다. */
function isDuplicateNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) && target.some((column) => String(column) === 'inventory_count_no');
}
