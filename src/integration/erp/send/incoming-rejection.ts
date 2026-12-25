import { PrismaService } from '../../../prisma/prisma.service';

/**
 * 이 처분이 수입검사(IQC) 부적합의 것인가 — 입하 검사에서 불합격한 자재다(사용자 결정 2026-12-25).
 * 그 자재는 불량창고로 받아 구매입고가 나간 적이 없다. ERP 재고에 없으므로 그 재고의 이동(재등록) · 폐기를 ERP 로 보내지 않는다 —
 * 살아난 양은 입하 LOT 최종 마감의 구매입고가 일반 창고로 한 번에 넣는다(`inbound-lot-erp.ts`).
 * 선별로 떼어 낸 불량의 부적합도 같은 검사 요청을 물려받아 함께 잡힌다.
 */
export async function ofIncomingRejection(prisma: Pick<PrismaService, 'disposition_decision'>, dispositionDecisionId: bigint | null): Promise<boolean> {
  if (dispositionDecisionId === null) return false;
  const decision = await prisma.disposition_decision.findUnique({
    where: { disposition_decision_id: dispositionDecisionId },
    select: { nonconformance: { select: { inspection_request: { select: { inspection_type_code: true } } } } },
  });
  return decision?.nonconformance.inspection_request?.inspection_type_code === 'IQC';
}
