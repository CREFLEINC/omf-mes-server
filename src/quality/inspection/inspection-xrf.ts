import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { elementRank } from '../xrf-material/xrf-material.service';

/**
 * XRF 항목(부위)의 원소 값 — 저장 · 판정 · 확정(사용자 결정 2026-12-17). 한도는 항목 재질의 «지금» 값이고,
 * 판정은 서버가 낸다: 함량 ≤ 한도 · ND 는 합격, 함량 > 한도는 불합격, 둘 다 없으면 미입력.
 */
const XRF = 'XRF';
const ACCEPTED = 'ACCEPTED';
const REJECTED = 'REJECTED';
const ATTACHMENT_TARGET = 'INSPECTION_RESULT';

export interface XrfReadingInput {
  sampleName?: string;
  curveName?: string;
  attachmentId?: number;
  elements: { elementCode: string; contentPpm?: number; notDetected?: boolean }[];
}

interface MeasurementLike {
  inspectionItemSpecId: number;
  sampleNo: number;
  numericValue?: number;
  textValue?: string;
  booleanValue?: boolean;
  judgmentCode: string;
  xrf?: XrfReadingInput;
}

interface XrfSpec {
  itemName: string;
  /** 원소 → 한도(ppm). 원소 순서(공통코드 표시 순서)로 넣었다. */
  limits: Map<string, number>;
}

export interface PreparedXrf {
  reading: { sample_name: string | null; curve_name: string | null; attachment_id: bigint | null };
  values: { element_code: string; content_ppm: number | null; not_detected: boolean; limit_ppm: number; judgment_code: string | null }[];
  /** 측정값 판정 — 미입력이 남고 불합격이 없으면 `null`(보낸 값을 둔다). */
  judgmentCode: string | null;
}

type Db = Pick<Prisma.TransactionClient, 'inspection_item_spec' | 'code_value' | 'attachment'>;

/**
 * 측정값 중 XRF 의 모양을 보고 원소 판정을 낸다 — 인덱스 → 준비된 값. `resultId` 를 주면 첨부가 그 결과의 것인지도 본다
 * (처음 저장은 결과가 막 생겨 붙은 첨부가 없다 — 그래서 PUT 으로 붙인다).
 */
export async function prepareXrf(
  db: Db,
  measurements: readonly MeasurementLike[] | undefined,
  resultId?: bigint,
): Promise<Map<number, PreparedXrf>> {
  const prepared = new Map<number, PreparedXrf>();
  if (measurements === undefined || measurements.length === 0) return prepared;
  const specs = await xrfSpecsOf(db, measurements.map((m) => BigInt(m.inspectionItemSpecId)));
  const errors: ErrorItem[] = [];
  measurements.forEach((measurement, index) => {
    const spec = specs.get(String(measurement.inspectionItemSpecId));
    const at = `measurements[${index}]`;
    if (spec === undefined) {
      if (measurement.xrf !== undefined) errors.push(field(`${at}.xrf`, ERROR_CODE.INVALID, 'XRF 항목에만 원소 값을 넣습니다.'));
      return;
    }
    if (measurement.xrf === undefined) {
      errors.push(field(`${at}.xrf`, ERROR_CODE.REQUIRED, `「${spec.itemName}」은 XRF 항목이라 원소 값을 넣습니다.`));
      return;
    }
    if (measurement.sampleNo !== 1) errors.push(field(`${at}.sampleNo`, ERROR_CODE.INVALID, 'XRF 항목은 한 번 잽니다.'));
    if ([measurement.numericValue, measurement.textValue, measurement.booleanValue].some((v) => v !== undefined)) {
      errors.push(field(at, ERROR_CODE.INVALID, 'XRF 항목은 숫자 · 문자 · 불리언 칸을 비웁니다.'));
    }
    const values = judgedValues(measurement.xrf, spec, `${at}.xrf`, errors);
    const reading = measurement.xrf;
    prepared.set(index, {
      reading: {
        sample_name: reading.sampleName ?? null,
        curve_name: reading.curveName ?? null,
        attachment_id: reading.attachmentId === undefined ? null : BigInt(reading.attachmentId),
      },
      values,
      judgmentCode: measurementJudgment(values, spec),
    });
  });
  if (resultId !== undefined) await assertAttachments(db, measurements, resultId, errors);
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return prepared;
}

/** 판정 변경 사유 규칙이 보는 측정값 — XRF 는 서버 판정으로 바꿔 끼운다(보낸 판정은 쓰지 않는다). */
export async function withXrfJudgments<T extends MeasurementLike>(db: Db, measurements: readonly T[] | undefined): Promise<T[]> {
  const prepared = await prepareXrf(db, measurements);
  return (measurements ?? []).map((m, index) => ({ ...m, judgmentCode: prepared.get(index)?.judgmentCode ?? m.judgmentCode }));
}

/** 판정한 측정값 중 XRF 불합격이 있는가 — 검사 유형 · 합격판정개수와 상관없이 합격 확정에 사유를 요구한다. */
export async function hasRejectedXrf(
  db: Pick<Prisma.TransactionClient, 'inspection_item_spec'>,
  measurements: readonly { inspectionItemSpecId: number | bigint; judgmentCode: string }[],
): Promise<boolean> {
  const rejected = measurements.filter((m) => m.judgmentCode === REJECTED).map((m) => BigInt(m.inspectionItemSpecId));
  if (rejected.length === 0) return false;
  return (await db.inspection_item_spec.count({ where: { inspection_item_spec_id: { in: rejected }, data_type_code: XRF } })) > 0;
}

/**
 * 불합격 원소가 있는 부위를 합격으로 판정하면 사유가 필요하다 — 검사 유형 · 합격판정개수와 상관없다. 기록할 사유를 돌려준다.
 */
export async function assertXrfJudgmentChange(
  db: Pick<Prisma.TransactionClient, 'inspection_item_spec'>,
  judgment: string,
  measured: readonly { inspectionItemSpecId: number | bigint; judgmentCode: string }[],
  reason: string | undefined,
): Promise<string | undefined> {
  if (judgment !== ACCEPTED || !(await hasRejectedXrf(db, measured))) return undefined;
  const trimmed = reason?.trim() ?? '';
  if (trimmed !== '') return trimmed;
  throw one(field('judgmentChangeReason', ERROR_CODE.REQUIRED, 'XRF 원소가 한도를 넘은 부위가 있습니다. 합격으로 확정하려면 변경 사유가 필요합니다.'));
}

/**
 * 확정 — 결과의 XRF 측정을 재질의 지금 한도로 다시 적고 다시 판정한다. 원소가 다 차지 않았거나 재질에서 빠진 원소가 있으면 400.
 * 여러 번 불러도 같다(한도가 같으면 같은 값을 다시 쓴다).
 */
export async function restampXrfWithin(tx: Prisma.TransactionClient, resultId: bigint): Promise<void> {
  const rows = await tx.inspection_measurement.findMany({
    where: { inspection_result_id: resultId, inspection_item_spec: { data_type_code: XRF } },
    select: { inspection_measurement_id: true, inspection_item_spec_id: true, judgment_code: true, inspection_xrf_value: true },
  });
  if (rows.length === 0) return;
  const specs = await xrfSpecsOf(tx, rows.map((row) => row.inspection_item_spec_id));
  const errors: ErrorItem[] = [];
  for (const row of rows) {
    const spec = specs.get(String(row.inspection_item_spec_id));
    if (spec === undefined) continue;
    const stored = new Map(row.inspection_xrf_value.map((value) => [value.element_code, value]));
    const missing = [...spec.limits.keys()].filter((code) => {
      const value = stored.get(code);
      return value === undefined || (value.content_ppm === null && !value.not_detected);
    });
    const dropped = [...stored.keys()].filter((code) => !spec.limits.has(code));
    if (missing.length > 0) errors.push(screen(`「${spec.itemName}」의 XRF 원소 값을 모두 넣어야 확정합니다: ${missing.join(', ')}`));
    if (dropped.length > 0) errors.push(screen(`「${spec.itemName}」의 재질 한도에서 빠진 원소가 있습니다 — 그 원소를 빼고 다시 저장하세요: ${dropped.join(', ')}`));
    if (missing.length > 0 || dropped.length > 0) continue;
    const judged = [...stored.values()].map((value) => {
      const limit = spec.limits.get(value.element_code) as number;
      const content = value.content_ppm === null ? null : Number(value.content_ppm);
      return { id: value.inspection_xrf_value_id, limit, judgment: elementJudgment(content, value.not_detected, limit) };
    });
    for (const value of judged) {
      await tx.inspection_xrf_value.update({
        where: { inspection_xrf_value_id: value.id },
        data: { limit_ppm: value.limit, judgment_code: value.judgment },
      });
    }
    const judgment = judged.some((value) => value.judgment === REJECTED) ? REJECTED : ACCEPTED;
    if (judgment !== row.judgment_code) {
      await tx.inspection_measurement.update({ where: { inspection_measurement_id: row.inspection_measurement_id }, data: { judgment_code: judgment } });
    }
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

async function xrfSpecsOf(db: Pick<Prisma.TransactionClient, 'inspection_item_spec' | 'code_value'>, specIds: bigint[]): Promise<Map<string, XrfSpec>> {
  const rows = await db.inspection_item_spec.findMany({
    where: { inspection_item_spec_id: { in: [...new Set(specIds)] }, data_type_code: XRF },
    select: {
      inspection_item_spec_id: true,
      inspection_item_name: true,
      xrf_material: { select: { xrf_material_limit: { select: { element_code: true, upper_limit_ppm: true } } } },
    },
  });
  if (rows.length === 0) return new Map();
  const rank = await elementRank(db);
  const order = (code: string) => rank.get(code) ?? Number.MAX_SAFE_INTEGER;
  return new Map(
    rows.map((row) => {
      const limits = [...(row.xrf_material?.xrf_material_limit ?? [])].sort(
        (a, b) => order(a.element_code) - order(b.element_code) || a.element_code.localeCompare(b.element_code),
      );
      return [
        String(row.inspection_item_spec_id),
        { itemName: row.inspection_item_name, limits: new Map(limits.map((l) => [l.element_code, Number(l.upper_limit_ppm)])) },
      ];
    }),
  );
}

/** 보낸 원소를 재질 원소 순서로 판정한다 — 저장 순서가 곧 조회 순서다. */
function judgedValues(input: XrfReadingInput, spec: XrfSpec, at: string, errors: ErrorItem[]): PreparedXrf['values'] {
  const seen = new Set<string>();
  const accepted: { index: number; value: PreparedXrf['values'][number] }[] = [];
  input.elements.forEach((element, index) => {
    const path = `${at}.elements[${index}]`;
    const limit = spec.limits.get(element.elementCode);
    if (limit === undefined) {
      errors.push(field(`${path}.elementCode`, ERROR_CODE.INVALID, `이 재질은 ${element.elementCode} 를 재지 않습니다.`));
      return;
    }
    if (seen.has(element.elementCode)) {
      errors.push(field(`${path}.elementCode`, ERROR_CODE.INVALID, `${element.elementCode} 가 두 번 있습니다.`));
      return;
    }
    seen.add(element.elementCode);
    const notDetected = element.notDetected === true;
    if (notDetected && element.contentPpm !== undefined) {
      errors.push(field(`${path}.contentPpm`, ERROR_CODE.INVALID, '함량과 ND 는 둘 중 하나만 넣습니다.'));
      return;
    }
    const content = element.contentPpm ?? null;
    accepted.push({
      index,
      value: { element_code: element.elementCode, content_ppm: content, not_detected: notDetected, limit_ppm: limit, judgment_code: elementJudgment(content, notDetected, limit) },
    });
  });
  const order = [...spec.limits.keys()];
  return accepted.sort((a, b) => order.indexOf(a.value.element_code) - order.indexOf(b.value.element_code)).map((a) => a.value);
}

function elementJudgment(content: number | null, notDetected: boolean, limit: number): string | null {
  if (notDetected) return ACCEPTED;
  if (content === null) return null;
  return content <= limit ? ACCEPTED : REJECTED;
}

function measurementJudgment(values: PreparedXrf['values'], spec: XrfSpec): string | null {
  if (values.some((value) => value.judgment_code === REJECTED)) return REJECTED;
  const judged = values.filter((value) => value.judgment_code !== null).length;
  return judged === spec.limits.size ? ACCEPTED : null;
}

async function assertAttachments(db: Db, measurements: readonly MeasurementLike[], resultId: bigint, errors: ErrorItem[]): Promise<void> {
  const wanted = measurements.flatMap((m, index) => (m.xrf?.attachmentId === undefined ? [] : [{ index, id: BigInt(m.xrf.attachmentId) }]));
  if (wanted.length === 0) return;
  const owned = await db.attachment.findMany({
    where: { attachment_id: { in: wanted.map((w) => w.id) }, target_type_code: ATTACHMENT_TARGET, target_id: resultId },
    select: { attachment_id: true },
  });
  const ok = new Set(owned.map((row) => String(row.attachment_id)));
  for (const w of wanted) {
    if (!ok.has(String(w.id))) errors.push(field(`measurements[${w.index}].xrf.attachmentId`, ERROR_CODE.INVALID, '이 검사 결과에 올린 첨부만 붙입니다.'));
  }
}

function screen(message: string): ErrorItem {
  return { scope: 'screen', code: ERROR_CODE.REQUIRED, message };
}
