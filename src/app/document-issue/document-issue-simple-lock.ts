import { Prisma } from "@prisma/client";

import { CART_PRINTABLE } from "../../core/material-issue/picking-cart";
import {
  DocumentIssueTargetFacts,
  PreparedDocumentIssueTarget,
} from "./document-issue-create-rules";
import { targetKey } from "./document-issue-target-lookup";

type Tx = Prisma.TransactionClient;
type FactsByTarget = Map<string, DocumentIssueTargetFacts>;

interface LotRow {
  lot_id: bigint;
  lot_type_code: string;
  status_code: string;
  /** 생산 LOT 라벨 자격이 「실적이 반영됐나」를 이 칸으로 본다(P-18). */
  lifecycle_status_code: string | null;
  completed_at: Date | null;
  source_type_code: string;
  source_id: bigint;
}

interface SerialRow {
  serial_number_id: bigint;
  lot_id: bigint;
}

interface IdRow {
  target_id: bigint;
}

/**
 * 단일 표에서 끝나는 발행 대상을 ID 오름차순으로 잠근다.
 * 출고 라인과 검사 결과는 교차 writer 잠금 순서가 달라 후속 C2 조각이 소유한다.
 */
export async function lockSimpleDocumentIssueTargets(
  tx: Tx,
  targets: PreparedDocumentIssueTarget[],
): Promise<FactsByTarget> {
  const facts: FactsByTarget = new Map();
  await lockLots(tx, idsOf(targets, "LOT"), facts);
  await lockSerials(tx, idsOf(targets, "SERIAL_NUMBER"), facts);
  await lockMolds(tx, idsOf(targets, "MOLD"), facts);
  await lockLocations(tx, idsOf(targets, "LOCATION"), facts);
  await lockEquipments(tx, idsOf(targets, "EQUIPMENT"), facts);
  await lockCarts(tx, idsOf(targets, "PICKING_CART"), facts);
  return facts;
}

async function lockLots(
  tx: Tx,
  ids: bigint[],
  facts: FactsByTarget,
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await tx.$queryRaw<LotRow[]>(Prisma.sql`
    SELECT lot_id,lot_type_code,status_code,lifecycle_status_code,completed_at,
           source_type_code,source_id
    FROM trace.lot
    WHERE lot_id IN (${joinedIds(ids)})
    ORDER BY lot_id FOR NO KEY UPDATE`);
  rows.forEach((row) =>
    facts.set(targetKey("LOT", row.lot_id), {
      targetTypeCode: "LOT",
      targetId: row.lot_id,
      lotTypeCode: row.lot_type_code,
      statusCode: row.status_code,
      lifecycleStatusCode: row.lifecycle_status_code,
      completedAt: row.completed_at,
      sourceTypeCode: row.source_type_code,
      sourceId: row.source_id,
    }),
  );
}

async function lockSerials(
  tx: Tx,
  ids: bigint[],
  facts: FactsByTarget,
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await tx.$queryRaw<SerialRow[]>(Prisma.sql`
    SELECT serial_number_id,lot_id
    FROM trace.serial_number
    WHERE serial_number_id IN (${joinedIds(ids)})
    ORDER BY serial_number_id FOR NO KEY UPDATE`);
  rows.forEach((row) =>
    facts.set(targetKey("SERIAL_NUMBER", row.serial_number_id), {
      targetTypeCode: "SERIAL_NUMBER",
      targetId: row.serial_number_id,
      lotId: row.lot_id,
    }),
  );
}

async function lockMolds(
  tx: Tx,
  ids: bigint[],
  facts: FactsByTarget,
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await tx.$queryRaw<IdRow[]>(Prisma.sql`
    SELECT mold_id AS target_id
    FROM mdm.mold
    WHERE mold_id IN (${joinedIds(ids)})
    ORDER BY mold_id FOR NO KEY UPDATE`);
  rows.forEach((row) =>
    facts.set(targetKey("MOLD", row.target_id), {
      targetTypeCode: "MOLD",
      targetId: row.target_id,
    }),
  );
}

async function lockLocations(
  tx: Tx,
  ids: bigint[],
  facts: FactsByTarget,
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await tx.$queryRaw<IdRow[]>(Prisma.sql`
    SELECT location_id AS target_id
    FROM mdm.location
    WHERE location_id IN (${joinedIds(ids)})
    ORDER BY location_id FOR NO KEY UPDATE`);
  rows.forEach((row) =>
    facts.set(targetKey("LOCATION", row.target_id), {
      targetTypeCode: "LOCATION",
      targetId: row.target_id,
    }),
  );
}

/** 설비 행을 잡아 같은 설비의 발행 차수가 한 줄로 서게 한다 — 금형·위치와 같다. */
async function lockEquipments(
  tx: Tx,
  ids: bigint[],
  facts: FactsByTarget,
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await tx.$queryRaw<IdRow[]>(Prisma.sql`
    SELECT equipment_id AS target_id
    FROM mdm.equipment
    WHERE equipment_id IN (${joinedIds(ids)})
    ORDER BY equipment_id FOR NO KEY UPDATE`);
  rows.forEach((row) =>
    facts.set(targetKey("EQUIPMENT", row.target_id), {
      targetTypeCode: "EQUIPMENT",
      targetId: row.target_id,
    }),
  );
}

/** 피킹 · 피킹 취소와 같은 행을 잠근다 — 찍는 동안 실린 자재가 바뀌면 라벨이 실물과 달라진다. 판정은 잠근 뒤에 읽는다. */
async function lockCarts(tx: Tx, ids: bigint[], facts: FactsByTarget): Promise<void> {
  if (ids.length === 0) return;
  await tx.$queryRaw(Prisma.sql`
    SELECT picking_cart_id FROM logistics.picking_cart WHERE picking_cart_id IN (${joinedIds(ids)}) ORDER BY picking_cart_id FOR UPDATE`);
  const rows = await tx.$queryRaw<(IdRow & { voided: boolean; printable: boolean })[]>(Prisma.sql`
    SELECT c.picking_cart_id AS target_id, c.voided_at IS NOT NULL AS voided, ${CART_PRINTABLE} AS printable
      FROM logistics.picking_cart c WHERE c.picking_cart_id IN (${joinedIds(ids)})`);
  rows.forEach((row) =>
    facts.set(targetKey("PICKING_CART", row.target_id), {
      targetTypeCode: "PICKING_CART",
      targetId: row.target_id,
      voided: row.voided,
      printable: row.printable,
    }),
  );
}

function idsOf(
  targets: PreparedDocumentIssueTarget[],
  type: PreparedDocumentIssueTarget["targetTypeCode"],
): bigint[] {
  return [
    ...new Set(
      targets
        .filter((target) => target.targetTypeCode === type)
        .map((target) => target.targetId),
    ),
  ].sort(bigintOrder);
}

function joinedIds(ids: bigint[]): Prisma.Sql {
  return Prisma.join(ids.map((id) => Prisma.sql`${id}::bigint`));
}

function bigintOrder(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
