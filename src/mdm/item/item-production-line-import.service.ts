import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { demoteDefault, rethrowDuplicate } from './item-production-line.service';

/** 계약 `ItemProductionLineImportLineInput` — 칸은 모두 비울 수 있다. 빈 필수 칸은 줄 오류, 빈 선택 칸은 「고치지 않음」이다. */
export interface LinkImportLineInput {
  lineCode?: string | null;
  itemCode?: string | null;
  isDefault?: boolean | null;
  priorityNo?: number | null;
  isActive?: boolean | null;
  remarks?: string | null;
}

export interface LinkImportInput {
  plantId: number;
  lines: LinkImportLineInput[];
}

/** 계약 `ItemProductionLineImportLine`. */
export interface LinkImportLineView {
  index: number;
  itemId: number | null;
  itemName: string | null;
  productionLineId: number | null;
  action: 'CREATE' | 'UPDATE' | null;
  itemProductionLineId: number | null;
  errors: ErrorItem[];
}

export interface LinkImportView {
  lineCount: number;
  errorLineCount: number;
  lines: LinkImportLineView[];
}

interface Write {
  itemId: bigint;
  lineId: bigint;
  input: LinkImportLineInput;
}

interface CheckedLine {
  view: LinkImportLineView;
  /** 오류 없는 줄만. */
  write: Write | null;
}

type Db = Prisma.TransactionClient;

/**
 * 고객이 준 「라인별 생산 품목」 엑셀을 넣는다(클라이언트 요청 item-production-line-link · 사용자 결정 2026-12-21).
 * 엑셀은 화면이 읽고 줄을 코드로 보낸다 — ERP W/O 엑셀 업로드(`production-order-import`)와 같은 모양이다.
 * 이미 있는 연결(공장·품목·라인)은 고친다.
 */
@Injectable()
export class ItemProductionLineImportService {
  constructor(private readonly prisma: PrismaService) {}

  async validate(input: LinkImportInput): Promise<LinkImportView> {
    return viewOf((await check(this.prisma, input)).map((line) => line.view));
  }

  /** 오류 없는 줄만 파일 순서대로 넣거나 고친다 — 같은 품목의 기본은 뒤 줄이 앞 기본을 내린다(등록·수정 API 와 같다). */
  async create(input: LinkImportInput, actor: number, tx: Db): Promise<LinkImportView> {
    const plantId = BigInt(input.plantId);
    const lines: LinkImportLineView[] = [];
    for (const { view, write } of await check(tx, input)) {
      if (write === null) {
        lines.push(view);
        continue;
      }
      const id = await upsert(tx, plantId, write, BigInt(actor)).catch(rethrowDuplicate);
      lines.push({ ...view, itemProductionLineId: Number(id) });
    }
    return viewOf(lines);
  }
}

async function check(db: Db, input: LinkImportInput): Promise<CheckedLine[]> {
  const plantId = BigInt(input.plantId);
  const codes = (pick: (line: LinkImportLineInput) => string | null | undefined): string[] =>
    [...new Set(input.lines.map((line) => textOf(pick(line))).filter((code): code is string => code !== null))];
  const [lines, items] = await Promise.all([
    db.production_line.findMany({
      where: { plant_id: plantId, line_code: { in: codes((line) => line.lineCode) } },
      select: { production_line_id: true, line_code: true },
    }),
    db.item.findMany({
      where: { item_code: { in: codes((line) => line.itemCode) } },
      select: { item_id: true, item_code: true, item_name: true, is_active: true },
    }),
  ]);
  const existing = await db.item_production_line.findMany({
    where: { plant_id: plantId, item_id: { in: items.map((item) => item.item_id) }, production_line_id: { in: lines.map((line) => line.production_line_id) } },
    select: { item_id: true, production_line_id: true },
  });
  const lineOf = new Map(lines.map((line) => [line.line_code, line.production_line_id]));
  const itemOf = new Map(items.map((item) => [item.item_code, item]));
  const taken = new Set(existing.map((link) => `${link.item_id}:${link.production_line_id}`));
  const seenPairs = new Set<string>();
  const seenDefaults = new Set<bigint>();

  return input.lines.map((line, index) => {
    const errors: ErrorItem[] = [];
    const lineCode = textOf(line.lineCode);
    const itemCode = textOf(line.itemCode);
    const lineId = lineCode === null ? undefined : lineOf.get(lineCode);
    const item = itemCode === null ? undefined : itemOf.get(itemCode);
    if (lineCode === null) errors.push(field('lineCode', ERROR_CODE.REQUIRED, '생산라인 코드가 비었습니다.'));
    else if (lineId === undefined) errors.push(field('lineCode', ERROR_CODE.INVALID, '이 공장에 없는 생산라인 코드입니다.'));
    if (itemCode === null) errors.push(field('itemCode', ERROR_CODE.REQUIRED, '품목 코드가 비었습니다.'));
    else if (item?.is_active !== true) errors.push(field('itemCode', ERROR_CODE.INVALID, 'MES 에 없거나 사용 중지된 품목입니다.'));
    if (line.priorityNo != null && !(Number.isInteger(line.priorityNo) && line.priorityNo >= 0)) {
      errors.push(field('priorityNo', ERROR_CODE.RANGE, '우선순위는 0 이상의 정수입니다.'));
    }
    const pair = item === undefined || lineId === undefined ? null : `${item.item_id}:${lineId}`;
    if (pair !== null && seenPairs.has(pair)) {
      errors.push(field('lineCode', ERROR_CODE.UNIQUE_VIOLATION, '파일 안에 같은 품목·생산라인이 두 번 있습니다.'));
    }
    // 빈 칸은 「고치지 않음」이라 파일 안에서는 기본으로 적은 줄만 센다. 이미 있는 기본은 등록 때 내린다.
    const marksDefault = line.isDefault === true && line.isActive !== false;
    if (marksDefault && item !== undefined && seenDefaults.has(item.item_id)) {
      errors.push(field('isDefault', ERROR_CODE.INVALID, '파일 안에 이 품목의 기본 라인이 이미 있습니다.'));
    }

    const ok = errors.length === 0 && pair !== null && item !== undefined && lineId !== undefined;
    if (ok) {
      seenPairs.add(pair);
      if (marksDefault) seenDefaults.add(item.item_id);
    }
    const view: LinkImportLineView = {
      index,
      itemId: item === undefined ? null : Number(item.item_id),
      itemName: item?.item_name ?? null,
      productionLineId: lineId === undefined ? null : Number(lineId),
      action: ok ? (taken.has(pair) ? 'UPDATE' : 'CREATE') : null,
      itemProductionLineId: null,
      errors,
    };
    return { view, write: ok ? { itemId: item.item_id, lineId, input: line } : null };
  });
}

async function upsert(tx: Db, plantId: bigint, { itemId, lineId, input }: Write, actor: bigint): Promise<bigint> {
  const current = await tx.item_production_line.findUnique({
    where: { plant_id_item_id_production_line_id: { plant_id: plantId, item_id: itemId, production_line_id: lineId } },
  });
  const becomesDefault = (input.isDefault ?? current?.is_default ?? false) && (input.isActive ?? current?.is_active ?? true);
  if (becomesDefault) await demoteDefault(tx, plantId, itemId, current?.item_production_line_id ?? null);
  const data = {
    ...(input.isDefault == null ? {} : { is_default: input.isDefault }),
    ...(input.priorityNo == null ? {} : { priority_no: input.priorityNo }),
    ...(input.isActive == null ? {} : { is_active: input.isActive }),
    ...(textOf(input.remarks) === null ? {} : { remarks: textOf(input.remarks) }),
    updated_by: actor,
  };
  if (current !== null) {
    await tx.item_production_line.update({
      where: { item_production_line_id: current.item_production_line_id },
      data: { ...data, version_no: { increment: 1 } },
    });
    return current.item_production_line_id;
  }
  const created = await tx.item_production_line.create({
    data: { plant_id: plantId, item_id: itemId, production_line_id: lineId, ...data, created_by: actor },
    select: { item_production_line_id: true },
  });
  return created.item_production_line_id;
}

function viewOf(lines: LinkImportLineView[]): LinkImportView {
  return { lineCount: lines.length, errorLineCount: lines.filter((line) => line.errors.length > 0).length, lines };
}

function textOf(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}
