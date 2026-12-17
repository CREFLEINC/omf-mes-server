import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { elementRank, sortedLimits } from '../xrf-material/xrf-material.service';

/**
 * XRF 항목 — 부위 하나(사용자 결정 2026-12-17). 값 칸 셋(수치·텍스트·불리언)을 쓰지 않고, 재는 원소와 한도는 항목의
 * 재질에서 정해진다. 그래서 단위 · 목표 · 상하한 · 허용 불량 수가 뜻이 없고 측정은 한 번이다.
 */
export const XRF_DATA_TYPE = 'XRF';

interface XrfItemFields {
  inspectionItemSpecId?: number;
  dataTypeCode: string;
  xrfMaterialId?: number | null;
  uomId?: number | null;
  targetValue?: number | null;
  lowerLimit?: number | null;
  upperLimit?: number | null;
  acceptanceNumber?: number | null;
  measurementCount: number;
}

const NOT_FOR_XRF = ['uomId', 'targetValue', 'lowerLimit', 'upperLimit', 'acceptanceNumber'] as const;

/**
 * XRF 항목의 모양과 재질을 본다. ⛔ 사용 안 함인 재질은 새로 고를 수 없다 — 이미 그 재질로 저장된 항목을 그대로 다시
 * 보내는 것은 된다(작성중 버전을 다시 저장할 때 막히지 않게).
 */
export async function assertXrfItems(
  prisma: Pick<Prisma.TransactionClient, 'xrf_material' | 'inspection_item_spec'>,
  items: readonly XrfItemFields[],
): Promise<void> {
  const errors: ErrorItem[] = [];
  items.forEach((item, index) => {
    const field = (name: string) => `items[${index}].${name}`;
    if (item.dataTypeCode !== XRF_DATA_TYPE) {
      if (item.xrfMaterialId != null) errors.push(invalid(field('xrfMaterialId'), 'XRF 항목만 재질을 고릅니다.'));
      return;
    }
    if (item.xrfMaterialId == null) {
      errors.push({ scope: 'field', field: field('xrfMaterialId'), code: ERROR_CODE.REQUIRED, message: 'XRF 항목은 재질을 고르세요.' });
    }
    for (const name of NOT_FOR_XRF) {
      if (item[name] != null) errors.push(invalid(field(name), 'XRF 항목은 이 칸을 비웁니다 — 원소와 한도는 재질에서 정해집니다.'));
    }
    if (item.measurementCount !== 1) errors.push(invalid(field('measurementCount'), 'XRF 항목은 한 번 잽니다.'));
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

  const chosen = items.filter((item) => item.dataTypeCode === XRF_DATA_TYPE && item.xrfMaterialId != null);
  if (chosen.length === 0) return;
  const [active, saved] = await Promise.all([
    prisma.xrf_material.findMany({
      where: { xrf_material_id: { in: chosen.map((item) => item.xrfMaterialId as number) }, is_active: true },
      select: { xrf_material_id: true },
    }),
    prisma.inspection_item_spec.findMany({
      where: { inspection_item_spec_id: { in: chosen.flatMap((item) => item.inspectionItemSpecId ?? []) } },
      select: { inspection_item_spec_id: true, xrf_material_id: true },
    }),
  ]);
  const usable = new Set(active.map((row) => Number(row.xrf_material_id)));
  const kept = new Map(saved.map((row) => [Number(row.inspection_item_spec_id), row.xrf_material_id === null ? null : Number(row.xrf_material_id)]));
  items.forEach((item, index) => {
    if (item.dataTypeCode !== XRF_DATA_TYPE || item.xrfMaterialId == null || usable.has(item.xrfMaterialId)) return;
    if (item.inspectionItemSpecId !== undefined && kept.get(item.inspectionItemSpecId) === item.xrfMaterialId) return;
    errors.push(invalid(`items[${index}].xrfMaterialId`, '없거나 사용 안 함인 XRF 재질입니다.'));
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/** 저장할 재질 칸 — XRF 가 아니면 비운다(자료형을 바꾼 항목에 옛 재질이 남지 않게). */
export function xrfMaterialColumn(item: Pick<XrfItemFields, 'dataTypeCode' | 'xrfMaterialId'>): { xrf_material_id: number | null } {
  return { xrf_material_id: item.dataTypeCode === XRF_DATA_TYPE ? (item.xrfMaterialId ?? null) : null };
}

export interface XrfItemView {
  xrfMaterialId: number | null;
  xrfMaterialCode: string | null;
  xrfMaterialName: string | null;
  xrfLimits: { elementCode: string; upperLimitPpm: number }[] | null;
}

/** 응답의 재질 칸 넷 — 한도는 «지금» 값이고, 원소는 공통코드 표시 순서다. */
export async function xrfItemViews(
  prisma: Pick<Prisma.TransactionClient, 'xrf_material' | 'code_value'>,
  materialIds: readonly (number | null)[],
): Promise<Map<number, XrfItemView>> {
  const ids = [...new Set(materialIds.filter((id): id is number => id !== null))];
  if (ids.length === 0) return new Map();
  const [materials, rank] = await Promise.all([
    prisma.xrf_material.findMany({ where: { xrf_material_id: { in: ids } }, include: { xrf_material_limit: true } }),
    elementRank(prisma),
  ]);
  return new Map(
    materials.map((material) => [
      Number(material.xrf_material_id),
      {
        xrfMaterialId: Number(material.xrf_material_id),
        xrfMaterialCode: material.material_code,
        xrfMaterialName: material.material_name,
        xrfLimits: sortedLimits(material.xrf_material_limit, rank),
      },
    ]),
  );
}

export const NO_XRF: XrfItemView = { xrfMaterialId: null, xrfMaterialCode: null, xrfMaterialName: null, xrfLimits: null };

function invalid(field: string, message: string): ErrorItem {
  return { scope: 'field', field, code: ERROR_CODE.INVALID, message };
}
