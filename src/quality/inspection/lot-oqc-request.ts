import { PrismaService } from '../../prisma/prisma.service';
import { lotOqcState } from './lot-oqc-facts';
import type { LotOqcBlockedCode } from './lot-oqc-rules';
import { OQC } from './oqc-lot-result';

type Row = { inspection_request_id: bigint; inspection_type_code: string; target_type_code: string; lot_id: bigint | null };

const isLotOqc = (row: Row): boolean => row.inspection_type_code === OQC && row.target_type_code === 'LOT' && row.lot_id !== null;

/** 생산 LOT OQC 의뢰의 마지막 확정 판정(omf-all-around#528) — 판정이 의뢰가 아니라 결과에만 있어 목록이 따로 읽는다. */
export async function lotOqcListJudgments(prisma: PrismaService, rows: readonly Row[]): Promise<{ lotOqcJudgmentCode?: string }[]> {
  const ids = rows.filter(isLotOqc).map((row) => row.inspection_request_id);
  if (ids.length === 0) return rows.map(() => ({}));
  const results = await prisma.inspection_result.findMany({
    where: { inspection_request_id: { in: ids }, status_code: 'CONFIRMED', overall_judgment_code: { not: null } },
    orderBy: { inspection_round: 'asc' }, select: { inspection_request_id: true, overall_judgment_code: true },
  });
  const last = new Map(results.map((result) => [result.inspection_request_id, result.overall_judgment_code as string]));
  return rows.map((row) => {
    const code = last.get(row.inspection_request_id);
    return code === undefined ? {} : { lotOqcJudgmentCode: code };
  });
}

/** 상세 — 목록의 판정에 지금 판정할 수 없는 이유를 더한다. 판정 저장과 같은 규칙이라 화면이 입력 전에 막는다. */
export async function lotOqcRequestDetail(
  prisma: PrismaService, row: Row, now = new Date(),
): Promise<{ lotOqcJudgmentCode?: string; lotOqcBlockedCode?: LotOqcBlockedCode }> {
  if (!isLotOqc(row) || row.lot_id === null) return {};
  const [[judgment], lot] = await Promise.all([
    lotOqcListJudgments(prisma, [row]), prisma.lot.findUniqueOrThrow({ where: { lot_id: row.lot_id }, select: { plant_id: true } }),
  ]);
  const state = await lotOqcState(prisma, lot.plant_id, { lot_id: row.lot_id }, now);
  return { ...judgment, ...(state === null || state.blocked === null ? {} : { lotOqcBlockedCode: state.blocked }) };
}
