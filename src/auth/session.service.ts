import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { Session } from './session.types';

/**
 * 세션 토큰이 마지막 비밀번호 변경보다 먼저 발급됐는가 — 그렇다면 그 세션은 끊는다.
 *
 * 관리웹 세션은 서명 쿠키뿐이라 서버에 끊을 표가 없다. 그래서 «언제 발급됐나»(`iat`)를
 * 자격의 `password_changed_at` 과 견준다. 관리자 초기화(`:reset-password`)와 본인 변경
 * (`me:change-password`)이 둘 다 이 시각을 올리므로 두 경로에서 다른 기기의 로그인이 풀린다.
 * 바꾼 요청을 보낸 세션만은 `SessionResolver.reissue` 가 새 쿠키를 줘서 살린다.
 *
 * ⚠ `iat` 는 초 단위다. 변경 시각도 초로 내려 견준다 — 밀리초로 견주면 변경과 같은 초에
 * 새로 받은 쿠키(재발급·재로그인)가 「변경 전 발급」으로 거부된다. 그 대가로 변경과 같은 초에
 * 먼저 발급된 쿠키 하나는 살아남는다(최대 1초 창).
 */
export function issuedBeforePasswordChange(issuedAtSeconds: number, passwordChangedAt: Date): boolean {
  return issuedAtSeconds < Math.floor(passwordChangedAt.getTime() / 1000);
}

@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 「지금 나는 누구이고 어디까지 보는가」를 계약 `Session` 으로 모은다.
   *
   * ⛔ 권한은 **활성 역할**의 합집합만 푼다. 계약이 그렇게 정했다 — 「중지된 역할은 권한
   * «판정»에서 제외된다 — 부여 기록은 지우지 않는다」(`:deactivate`). 부여 기록으로만
   * 세면 중지한 역할의 권한이 그대로 살아 있게 된다.
   *
   * 화면은 이 배열로 액션을 활성·비활성한다 — 403 을 받아 보고 아는 것이 아니라
   * «누르기 전에» 판정한다(계약 `Session.permissions`).
   */
  async build(
    appUserId: number,
    lastLoginAt: Date | null,
    issuedAtSeconds?: number,
  ): Promise<Session | null> {
    const [user] = await this.prisma.$queryRaw<SessionRow[]>(sessionQuery(appUserId));
    if (!user) return null;
    if (
      issuedAtSeconds !== undefined &&
      user.password_changed_at !== null &&
      issuedBeforePasswordChange(issuedAtSeconds, user.password_changed_at)
    ) {
      return null;
    }

    return {
      userId: Number(user.app_user_id),
      loginId: user.login_id,
      userName: user.user_name,
      ...(user.department_id === null ? {} : { departmentId: Number(user.department_id) }),
      ...(lastLoginAt === null ? {} : { lastLoginAt: lastLoginAt.toISOString() }),
      // ⚠ 빈 목록은 「제한 없음」이다 — 공장만 지정한 줄을 버리면 그 계정이 모든 공장을 보게 된다.
      scopes: user.scopes.flatMap((scope) => {
        const businessUnitId = scope.businessUnitId ?? scope.plantBusinessUnitId;
        if (businessUnitId !== null) {
          return [
            {
              businessUnitId: Number(businessUnitId),
              ...(scope.plantId === null ? {} : { plantId: Number(scope.plantId) }),
            },
          ];
        }
        // 풀 사업부가 없는 줄도 「제한 없음」으로 읽히면 안 된다 — 없는 사업부(0)로 아무 공장도 덮지 않게 둔다.
        if (scope.legalEntityUnitIds.length === 0) return [{ businessUnitId: 0 }];
        return scope.legalEntityUnitIds.map((unitId) => ({ businessUnitId: Number(unitId) }));
      }),
      // 자격이 없는 계정은 로그인 자체가 안 된다 — 여기 닿는 길은 관리자가 자격을 지운
      // 뒤 세션만 남은 자리뿐이라 「바꿔야 한다」로 몰지 않는다.
      mustChangePassword: user.must_change_password ?? false,
      worker:
        user.worker_id === null
          ? null
          : {
              workerId: Number(user.worker_id),
              workerNo: user.worker_no as string,
              workerName: user.worker_name as string,
            },
      // 정렬은 여기서 한다 — DB 정렬(콜레이션)과 JS 정렬이 달라 순서가 바뀔 수 있다.
      roles: [...user.roles].sort(),
      permissions: [...new Set(user.permissions)].sort(),
    };
  }
}

/**
 * 세션 한 벌을 한 번에 읽은 줄. JSON 안의 id 는 정밀도를 잃지 않게 글자로 싣는다.
 * 글자 칸은 `::text` 로 푼다 — 도메인 형(`code_t` 등)은 Prisma 가 날 질의 결과로 읽지 못한다.
 */
export interface SessionRow {
  app_user_id: bigint;
  login_id: string;
  user_name: string;
  department_id: bigint | null;
  /** 자격 행이 없으면 둘 다 `null` 이다. */
  must_change_password: boolean | null;
  password_changed_at: Date | null;
  scopes: {
    businessUnitId: string | null;
    plantId: string | null;
    plantBusinessUnitId: string | null;
    legalEntityUnitIds: string[];
  }[];
  /** 활성 역할의 코드 — 배정 한 줄에 하나. */
  roles: string[];
  /** 활성 역할의 권한 — 역할끼리 겹치면 겹친 채로 온다. */
  permissions: string[];
  worker_id: bigint | null;
  worker_no: string | null;
  worker_name: string | null;
}

/**
 * 요청마다 도는 자리라 관계마다 따로 읽던 열 번 남짓을 질의 하나로 묶었다(성능 #1395 1-1).
 *
 * ⛔ is_active 가 계정 사용 여부를 정한다. status_code 는 «인사» 상태라 판정에 쓰지
 * 않는다 — 휴직인데 계정은 살려 두는 경우가 실재한다(계약 AppUser.statusCode).
 * 공장만 · 법인만 지정한 범위도 싣는다 — 사업부는 그 공장의 것, 법인이면 그 법인의 사업부 전부(omf-all-around#336).
 * 한 계정 = 한 작업자(P-38) — 그래도 순서를 못 박아 둘 이상일 때 답이 흔들리지 않게 한다.
 */
function sessionQuery(appUserId: number): Prisma.Sql {
  return Prisma.sql`
    SELECT u.app_user_id, u.login_id::text AS login_id, u.user_name::text AS user_name, u.department_id,
           c.must_change_password, c.password_changed_at,
           COALESCE((
             SELECT json_agg(json_build_object(
                      'businessUnitId', s.business_unit_id::text,
                      'plantId', s.plant_id::text,
                      'plantBusinessUnitId', p.business_unit_id::text,
                      'legalEntityUnitIds', COALESCE((
                        SELECT json_agg(b.business_unit_id::text ORDER BY b.business_unit_id)
                          FROM mdm.business_unit b
                         WHERE b.legal_entity_id = s.legal_entity_id), '[]'::json)
                    ) ORDER BY s.user_data_scope_id)
               FROM app.user_data_scope s
               LEFT JOIN mdm.plant p ON p.plant_id = s.plant_id
              WHERE s.app_user_id = u.app_user_id), '[]'::json) AS scopes,
           ARRAY(SELECT r.role_code::text
                   FROM app.user_role ur
                   JOIN app.role r ON r.role_id = ur.role_id
                  WHERE ur.app_user_id = u.app_user_id AND r.is_active) AS roles,
           ARRAY(SELECT rp.permission_code::text
                   FROM app.user_role ur
                   JOIN app.role r ON r.role_id = ur.role_id
                   JOIN app.role_permission rp ON rp.role_id = r.role_id
                  WHERE ur.app_user_id = u.app_user_id AND r.is_active) AS permissions,
           w.worker_id, w.worker_no::text AS worker_no, w.worker_name::text AS worker_name
      FROM app.app_user u
      LEFT JOIN app.user_credential c ON c.app_user_id = u.app_user_id
      LEFT JOIN LATERAL (
             SELECT worker_id, worker_no, worker_name
               FROM mdm.worker
              WHERE app_user_id = u.app_user_id
              ORDER BY worker_id
              LIMIT 1) w ON true
     WHERE u.app_user_id = ${BigInt(appUserId)} AND u.is_active`;
}
