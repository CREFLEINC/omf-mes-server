/**
 * 세션 조립을 질의 한 번으로 바꾼 뒤에도 결과가 «한 칸도» 다르지 않은지 본다(성능 #1395 1-1).
 * 옛 조립(관계마다 따로 읽던 Prisma include)을 여기에만 남겨 같은 DB 에서 두 결과를 견준다.
 */
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { AuthModule } from '../src/auth/auth.module';
import { SessionService, issuedBeforePasswordChange } from '../src/auth/session.service';
import { Session } from '../src/auth/session.types';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

const TAG = 'E2E-SESSEQ';

describe('세션 조립 — 질의 한 번과 옛 조립이 같다 (실 DB)', () => {
  let prisma: PrismaService;
  let sessions: SessionService;
  const users: Record<'bare' | 'full' | 'inactive', bigint> = { bare: 0n, full: 0n, inactive: 0n };
  let passwordChangedAt: Date;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }), PrismaModule, AuthModule],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    sessions = moduleRef.get(SessionService);
    await cleanup();
    await seedFixtures();
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  async function seedFixtures(): Promise<void> {
    const entity = (suffix: string) =>
      prisma.legal_entity.create({
        data: { legal_entity_code: `${TAG}-${suffix}`, legal_entity_name: suffix, country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
      });
    const withUnits = await entity('LE1');
    const withoutUnits = await entity('LE2');
    const unit = (code: string) =>
      prisma.business_unit.create({
        data: { legal_entity_id: withUnits.legal_entity_id, business_unit_code: `${TAG}-${code}`, business_unit_name: code },
      });
    const unitA = await unit('BU1');
    const unitB = await unit('BU2');
    const plant = (code: string, businessUnitId: bigint | null) =>
      prisma.plant.create({
        data: {
          legal_entity_id: withUnits.legal_entity_id,
          business_unit_id: businessUnitId,
          plant_code: `${TAG}-${code}`,
          plant_name: code,
          timezone_code: 'Asia/Ho_Chi_Minh',
        },
      });
    const plantWithUnit = await plant('P1', unitA.business_unit_id);
    const plantWithoutUnit = await plant('P2', null);
    const department = await prisma.department.create({
      data: { department_code: `${TAG}-D1`, department_name: '부서' },
    });

    const role = async (code: string, isActive: boolean, permissions: string[]) => {
      const row = await prisma.role.create({
        data: { role_code: `${TAG}-${code}`, role_name: code, is_active: isActive },
      });
      await prisma.role_permission.createMany({
        data: permissions.map((permission_code) => ({ role_id: row.role_id, permission_code })),
      });
      return row.role_id;
    };
    const roleIds = [
      await role('R2', true, ['W-CO-03', 'W-CO-02']),
      await role('R1', true, ['W-CO-02', 'W-01-01']),
      await role('R3', false, ['W-CO-05']),
    ];

    const user = (suffix: string, extra: { department_id?: bigint; is_active?: boolean } = {}) =>
      prisma.app_user.create({ data: { login_id: `${TAG}-${suffix}`, user_name: `세션 ${suffix}`, ...extra } });
    users.bare = (await user('bare')).app_user_id;
    users.inactive = (await user('inactive', { is_active: false })).app_user_id;
    const full = await user('full', { department_id: department.department_id });
    users.full = full.app_user_id;

    passwordChangedAt = new Date('2026-12-01T00:00:00.700Z');
    await prisma.user_credential.create({
      data: { app_user_id: full.app_user_id, password_hash: 'x', must_change_password: true, password_changed_at: passwordChangedAt },
    });
    await prisma.user_data_scope.createMany({
      data: [
        { app_user_id: full.app_user_id, business_unit_id: unitB.business_unit_id },
        { app_user_id: full.app_user_id, business_unit_id: unitA.business_unit_id, plant_id: plantWithUnit.plant_id },
        { app_user_id: full.app_user_id, plant_id: plantWithUnit.plant_id },
        { app_user_id: full.app_user_id, plant_id: plantWithoutUnit.plant_id },
        { app_user_id: full.app_user_id, legal_entity_id: withUnits.legal_entity_id },
        { app_user_id: full.app_user_id, legal_entity_id: withoutUnits.legal_entity_id },
      ],
    });
    await prisma.user_role.createMany({
      data: roleIds.map((role_id) => ({ app_user_id: full.app_user_id, role_id })),
    });
    for (const no of ['W2', 'W1']) {
      await prisma.worker.create({
        data: {
          worker_no: `${TAG}-${no}`,
          worker_name: `작업자 ${no}`,
          business_unit_id: unitA.business_unit_id,
          plant_id: plantWithUnit.plant_id,
          app_user_id: full.app_user_id,
          status_code: 'EMPLOYED',
        },
      });
    }
  }

  async function cleanup(): Promise<void> {
    const tagged = { startsWith: TAG };
    const userIds = (await prisma.app_user.findMany({ where: { login_id: tagged }, select: { app_user_id: true } }))
      .map((row) => row.app_user_id);
    await prisma.worker.deleteMany({ where: { worker_no: tagged } });
    await prisma.user_data_scope.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_role.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_credential.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.app_user.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: tagged } } });
    await prisma.role.deleteMany({ where: { role_code: tagged } });
    await prisma.department.deleteMany({ where: { department_code: tagged } });
    await prisma.plant.deleteMany({ where: { plant_code: tagged } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: tagged } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: tagged } });
  }

  it('⭐ 범위·역할·작업자를 다 가진 계정의 세션이 옛 조립과 같다', async () => {
    const built = await sessions.build(Number(users.full), null);
    expect(built).toStrictEqual(await legacyBuild(prisma, Number(users.full), null));
    // 견줄 거리가 비어 「둘 다 빈 값이라 같다」가 되지 않게 내용을 못 박는다.
    expect(built).toMatchObject({
      mustChangePassword: true,
      roles: [`${TAG}-R1`, `${TAG}-R2`],
      permissions: ['W-01-01', 'W-CO-02', 'W-CO-03'],
      worker: { workerNo: `${TAG}-W2` },
    });
    expect(built?.scopes).toHaveLength(7);
  });

  it('범위·역할·자격·작업자가 없는 계정도 같다', async () => {
    const built = await sessions.build(Number(users.bare), null);
    expect(built).toStrictEqual(await legacyBuild(prisma, Number(users.bare), null));
    expect(built).toMatchObject({ scopes: [], roles: [], permissions: [], worker: null, mustChangePassword: false });
  });

  it('DB 의 모든 계정 · 직전 로그인 시각 · 발급 시각 조합에서 같다', async () => {
    const all = await prisma.app_user.findMany({ select: { app_user_id: true } });
    const changedSeconds = Math.floor(passwordChangedAt.getTime() / 1000);
    const cases: [Date | null, number | undefined][] = [
      [null, undefined],
      [new Date('2026-11-30T23:59:59.123Z'), undefined],
      [null, changedSeconds - 1],
      [null, changedSeconds],
    ];
    for (const { app_user_id } of all) {
      for (const [lastLoginAt, issuedAt] of cases) {
        const id = Number(app_user_id);
        expect(await sessions.build(id, lastLoginAt, issuedAt)).toStrictEqual(
          await legacyBuild(prisma, id, lastLoginAt, issuedAt),
        );
      }
    }
    // 비밀번호 변경 전 발급은 끊기고 같은 초는 산다 · 중지된 계정은 세션이 없다 — 갈래를 다 지났는지 확인한다.
    await expect(sessions.build(Number(users.full), null, changedSeconds - 1)).resolves.toBeNull();
    await expect(sessions.build(Number(users.full), null, changedSeconds)).resolves.not.toBeNull();
    await expect(sessions.build(Number(users.inactive), null)).resolves.toBeNull();
  });
});

/** 질의 한 번으로 바꾸기 전의 `SessionService.build` — 견주기 위해서만 남긴다. */
async function legacyBuild(
  prisma: PrismaService,
  appUserId: number,
  lastLoginAt: Date | null,
  issuedAtSeconds?: number,
): Promise<Session | null> {
  const user = await prisma.app_user.findFirst({
    where: { app_user_id: appUserId, is_active: true },
    include: {
      user_credential: { select: { must_change_password: true, password_changed_at: true } },
      user_data_scope: {
        include: {
          plant: { select: { business_unit_id: true } },
          legal_entity: { select: { business_unit: { select: { business_unit_id: true } } } },
        },
      },
      user_role: { include: { role: { include: { role_permission: true } } } },
      worker: {
        orderBy: { worker_id: 'asc' },
        take: 1,
        select: { worker_id: true, worker_no: true, worker_name: true },
      },
    },
  });
  if (!user) return null;
  if (
    issuedAtSeconds !== undefined &&
    user.user_credential &&
    issuedBeforePasswordChange(issuedAtSeconds, user.user_credential.password_changed_at)
  ) {
    return null;
  }
  const activeRoles = user.user_role.map((link) => link.role).filter((role) => role.is_active);
  return {
    userId: Number(user.app_user_id),
    loginId: user.login_id,
    userName: user.user_name,
    ...(user.department_id === null ? {} : { departmentId: Number(user.department_id) }),
    ...(lastLoginAt === null ? {} : { lastLoginAt: lastLoginAt.toISOString() }),
    scopes: user.user_data_scope.flatMap((scope) => {
      const businessUnitId = scope.business_unit_id ?? scope.plant?.business_unit_id ?? null;
      if (businessUnitId !== null) {
        return [
          {
            businessUnitId: Number(businessUnitId),
            ...(scope.plant_id === null ? {} : { plantId: Number(scope.plant_id) }),
          },
        ];
      }
      const units = scope.legal_entity?.business_unit ?? [];
      if (units.length === 0) return [{ businessUnitId: 0 }];
      return units.map((unit) => ({ businessUnitId: Number(unit.business_unit_id) }));
    }),
    mustChangePassword: user.user_credential?.must_change_password ?? false,
    worker:
      user.worker[0] === undefined
        ? null
        : {
            workerId: Number(user.worker[0].worker_id),
            workerNo: user.worker[0].worker_no,
            workerName: user.worker[0].worker_name,
          },
    roles: activeRoles.map((role) => role.role_code).sort(),
    permissions: [
      ...new Set(activeRoles.flatMap((role) => role.role_permission.map((grant) => grant.permission_code))),
    ].sort(),
  };
}
