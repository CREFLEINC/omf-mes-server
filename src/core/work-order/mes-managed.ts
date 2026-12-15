import { Prisma } from '@prisma/client';

/**
 * W/O 가 생기는 Routing 공정 — 「MES 관리」(`mes_managed`)를 끈 공정은 MES 가 통제하지 않아 W/O 를 만들지 않는다.
 * 조립을 고객 라우팅대로 여러 공정으로 나눠 적어도 단말은 하나라 실적은 한 번이다(사용자 2026-12-16).
 * 꺼진 공정의 C/T 는 기록용이다.
 */
export const MES_MANAGED_OPERATION = { mes_managed: true } as const satisfies Prisma.routing_operationWhereInput;
