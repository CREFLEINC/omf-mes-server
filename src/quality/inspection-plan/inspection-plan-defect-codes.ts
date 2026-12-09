import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';

/** 계약 `InspectionPlanDefectCode`. */
export interface PlanDefectCodeView {
  defectCodeId: number;
  defectCode: string;
  defectName: string;
  nameKo?: string;
  nameVi?: string;
  parentDefectCodeId: number;
  parentDefectCode: string;
  parentDefectName: string;
  parentNameKo?: string;
  parentNameVi?: string;
  isActive: boolean;
}

/**
 * 기준에 붙일 불량코드를 검사한다 — 있는 상세 코드여야 하고 같은 코드를 두 번 싣지 않는다.
 * ⛔ 사용 여부는 보지 않는다 — 이미 붙은 코드가 나중에 꺼져도 기준 저장이 막히지 않게.
 */
export async function assertPlanDefectCodes(prisma: PrismaService, ids: readonly number[] | undefined): Promise<void> {
  if (ids === undefined || ids.length === 0) return;
  const codes = await prisma.defect_code.findMany({
    where: { defect_code_id: { in: [...ids] } },
    select: { defect_code_id: true, parent_defect_code_id: true },
  });
  const isDetail = new Map(codes.map((code) => [Number(code.defect_code_id), code.parent_defect_code_id !== null]));
  const seen = new Set<number>();
  const errors: ErrorItem[] = [];
  for (const [index, id] of ids.entries()) {
    const message = seen.has(id)
      ? '같은 불량코드를 두 번 실을 수 없습니다.'
      : !isDetail.has(id)
        ? '없는 불량코드입니다.'
        : isDetail.get(id)
          ? null
          : '대분류는 붙일 수 없습니다 — 상세 코드만 붙입니다.';
    seen.add(id);
    if (message !== null) errors.push({ scope: 'field', field: `defectCodeIds[${index}]`, code: ERROR_CODE.INVALID, message });
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/** 목록을 통째로 바꾼다 — 기준 저장과 같은 트랜잭션이다. */
export async function replacePlanDefectCodes(
  tx: Prisma.TransactionClient,
  inspectionPlanId: bigint | number,
  ids: readonly number[],
  appUserId: number | undefined,
): Promise<void> {
  await tx.inspection_plan_defect_code.deleteMany({ where: { inspection_plan_id: inspectionPlanId } });
  if (ids.length === 0) return;
  await tx.inspection_plan_defect_code.createMany({
    data: ids.map((id) => ({ inspection_plan_id: inspectionPlanId, defect_code_id: id, created_by: appUserId ?? null })),
  });
}

/**
 * 대분류 코드, 상세 코드 순. 사용 중지 코드도 싣는다 — 관리 화면이 보고 뗄 수 있어야 한다.
 * 붙인 뒤 대분류로 바뀐 코드(상위를 뗀 상세)는 내리지 않는다 — 고를 수 있는 것은 상세뿐이다.
 */
export async function readPlanDefectCodes(
  db: Pick<Prisma.TransactionClient, 'inspection_plan_defect_code'>,
  inspectionPlanId: bigint | number,
): Promise<PlanDefectCodeView[]> {
  const names = { defect_code_id: true, defect_code: true, defect_name: true, name_ko: true, name_vi: true } as const;
  const rows = await db.inspection_plan_defect_code.findMany({
    where: { inspection_plan_id: inspectionPlanId, defect_code: { parent_defect_code_id: { not: null } } },
    select: { defect_code: { select: { ...names, is_active: true, parent_defect_code: { select: names } } } },
    orderBy: [{ defect_code: { parent_defect_code: { defect_code: 'asc' } } }, { defect_code: { defect_code: 'asc' } }],
  });
  return rows.flatMap(({ defect_code: code }) => {
    const parent = code.parent_defect_code;
    if (parent === null) return [];
    return [{
      defectCodeId: Number(code.defect_code_id),
      defectCode: code.defect_code,
      defectName: code.defect_name,
      ...(code.name_ko === null ? {} : { nameKo: code.name_ko }),
      ...(code.name_vi === null ? {} : { nameVi: code.name_vi }),
      parentDefectCodeId: Number(parent.defect_code_id),
      parentDefectCode: parent.defect_code,
      parentDefectName: parent.defect_name,
      ...(parent.name_ko === null ? {} : { parentNameKo: parent.name_ko }),
      ...(parent.name_vi === null ? {} : { parentNameVi: parent.name_vi }),
      isActive: code.is_active,
    }];
  });
}
