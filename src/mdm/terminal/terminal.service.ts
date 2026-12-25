import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';

import { AuthCache } from '../../auth/auth-cache';
import { TOKEN_TYPE } from '../../auth/session-resolver.service';
import type { TerminalContext } from '../../auth/terminal-context';
import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { OTHER_PLANT_PROCESS, otherPlantProcessIds } from '../process/process-plant';
import { oaPlantIds } from '../../core/inspection-sheet';
import { accessibleScreenCodes } from './terminal-accessible-screens';
import {
  TerminalWarehouseInput,
  TerminalWarehouseView,
  WITH_WAREHOUSES,
  assertAssignableWarehouses,
  assignedToWarehouse,
  assignedWarehouses,
  saveExtraWarehouses,
  warehouseAssignment,
} from './terminal-warehouses';
import {
  ReferenceQuery,
  assertCodeValues,
  optional,
  referencePage,
  referenceWhere,
} from '../../common/master';

const INSPECTION_SHEET_SCREEN = 'P-02-15';
const WAREHOUSE_SCREENS: readonly string[] = ['P-01-02', 'P-01-03', 'P-06-02', 'P-06-05'];

/** 계약 `Terminal` 과 동형. 설비 코드·명을 함께 실어 왕복 한 번을 없앤다(계약). */
interface TerminalView {
  terminalId: number;
  terminalCode: string;
  plantId: number;
  /** ⛔ 비면 «칸을 뺀다». 계약이 「비어 있을 수 있다」로 적고도 타입을 nullable 로 두지
   * 않았다(`type: integer`) — null 을 실으면 응답이 계약을 어긴다. 되돌림 문서에 적었다. */
  locationId?: number;
  /** 단말의 기본 창고(omf-all-around#190 · 장부 P-136). 비면 공장 전체 작업을 본다. */
  warehouseId: number | null;
  warehouseName: string | null;
  /** 지정 창고 전부(사용자 결정 2026-12-25) — 기본 창고가 맨 앞. */
  warehouses: TerminalWarehouseView[];
  equipmentId: number | null;
  equipmentCode: string | null;
  equipmentName: string | null;
  equipmentNameVi: string | null;
  terminalTypeCode: string;
  statusCode: string;
  isActive: boolean;
  /** 어디서든 사용 가능한 단말(omf-all-around#402) — 모든 공정에서 모든 기능. */
  isAnyProcess: boolean;
  tokenIssuedAt?: string;
  tokenVersion: number;
  registrationStatusCode: RegistrationStatusCode;
  registrationConfirmedAt: string | null;
  versionNo: number;
}

/** 계약 `TerminalProcess` — 「인증이 아니라 기능 구성」이다(P-CO-01 §5-1). */
interface TerminalProcessView {
  processId: number;
  processName: string;
  processNameVi: string | null;
  canStartWork: boolean;
  canCompleteWork: boolean;
  canInputMaterial: boolean;
  canInputResult: boolean;
  canInputInspection: boolean;
  canPrintLabel: boolean;
  canCancelInput: boolean;
  canReturnMaterial: boolean;
  canCloseWorkOrder: boolean;
}

export interface TerminalProcessInput {
  processId: number;
  canStartWork?: boolean;
  canCompleteWork?: boolean;
  canInputMaterial?: boolean;
  canInputResult?: boolean;
  canInputInspection?: boolean;
  canPrintLabel?: boolean;
  canCancelInput?: boolean;
  canReturnMaterial?: boolean;
  canCloseWorkOrder?: boolean;
}

export interface TerminalCreate extends TerminalWarehouseInput {
  terminalCode: string;
  plantId: number;
  locationId?: number | null;
  equipmentId?: number | null;
  terminalTypeCode: string;
  statusCode: string;
  isAnyProcess?: boolean;
}

export interface TerminalUpdate extends TerminalWarehouseInput {
  plantId: number;
  locationId?: number | null;
  equipmentId?: number | null;
  terminalTypeCode: string;
  statusCode: string;
  /** 생략하면 지금 값을 둔다. */
  isAnyProcess?: boolean;
}

export interface TerminalQuery extends ReferenceQuery {
  plantId?: number;
  terminalTypeCode?: string;
  /** 사용 여부 라벨(omf-all-around#333) — 주면 그 값만. */
  isActive?: boolean;
  /** 설치 설비(omf-all-around#333) — 주면 그 설비에 붙은 단말만. */
  equipmentId?: number;
  /** 창고(omf-all-around#333) — 주면 그 창고가 지정된 단말만(기본 창고가 아니어도). */
  warehouseId?: number;
  /** 등록 여부(omf-all-around#333) — `view()` 의 등록 판정과 같은 기준. */
  registrationStatusCode?: RegistrationStatusCode;
}

type RegistrationStatusCode = 'REGISTERED' | 'UNREGISTERED' | 'NOT_APPLICABLE';

/** 추적 시스템은 서버끼리 붙는 연동이라 등록 확인을 보내지 않는다 — 확인은 POP·MOBILE 만 받는다. */
const NO_REGISTRATION_TYPE = 'TRACKING_SYSTEM';

export interface RegistrationToken {
  terminalId: number;
  token: string;
  issuedAt: string;
  expiresAt: string;
}

export interface RegistrationConfirmation {
  terminalId: number;
  tokenVersion: number;
  registrationStatusCode: 'REGISTERED';
  registrationConfirmedAt: string;
}

type TerminalRow = Prisma.terminalGetPayload<{
  include: typeof WITH_EQUIPMENT;
}>;

const WITH_EQUIPMENT = {
  equipment: { select: { equipment_code: true, equipment_name: true, name_vi: true } },
  ...WITH_WAREHOUSES,
} as const;

/** 「만료 1년」(계약 `TerminalRegistrationToken.expiresAt`). */
const TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60;

@Injectable()
export class TerminalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly authCache: AuthCache,
  ) {}

  async list(query: TerminalQuery): Promise<PagedResponse<TerminalView>> {
    const page = referencePage(query);
    const where = referenceWhere(query, { code: 'terminal_code', name: 'terminal_code' }, {
      ...optional('plant_id', query.plantId),
      ...optional('terminal_type_code', query.terminalTypeCode),
      ...optional('equipment_id', query.equipmentId),
    });
    const conditions: Prisma.terminalWhereInput[] = query.warehouseId === undefined ? [] : [assignedToWarehouse(query.warehouseId)];
    // 사용 여부 라벨(omf-all-around#333) — 주면 그 값만. `includeInactive` 의 기본(쓰는 것만)보다 앞선다.
    if (query.isActive !== undefined) where.is_active = query.isActive;
    // 등록 여부(omf-all-around#333) — 지금 세대 토큰으로 확인된 것만 등록이다(`view()` 와 같은 판정).
    const sameGeneration = () => ({ equals: this.prisma.terminal.fields.token_version });
    const confirmable = { terminal_type_code: { not: NO_REGISTRATION_TYPE } };
    if (query.registrationStatusCode === 'REGISTERED') {
      conditions.push(
        confirmable,
        { registration_confirmed_at: { not: null } },
        { registered_token_version: sameGeneration() },
      );
    } else if (query.registrationStatusCode === 'UNREGISTERED') {
      conditions.push(confirmable, {
        OR: [
          { registration_confirmed_at: null },
          { registered_token_version: null },
          { registered_token_version: { not: sameGeneration() } },
        ],
      });
    } else if (query.registrationStatusCode === 'NOT_APPLICABLE') {
      conditions.push({ terminal_type_code: NO_REGISTRATION_TYPE });
    }
    if (conditions.length > 0) where.AND = conditions;
    const [rows, total] = await Promise.all([
      this.prisma.terminal.findMany({
        where,
        include: WITH_EQUIPMENT,
        orderBy: { terminal_code: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.terminal.count({ where }),
    ]);
    return pagedResponse(rows.map(view), total, page);
  }

  async get(terminalId: number): Promise<{ terminal: TerminalView; versionNo: number }> {
    const row = await this.prisma.terminal.findUnique({
      where: { terminal_id: terminalId },
      include: WITH_EQUIPMENT,
    });
    if (!row) throw new NotFoundException('없는 단말입니다.');
    return { terminal: view(row), versionNo: row.version_no };
  }

  async create(input: TerminalCreate): Promise<TerminalView> {
    await this.assertCodes(input);
    const assignment = warehouseAssignment(input, []);
    await assertAssignableWarehouses(this.prisma, input.plantId, input);
    assertAnyProcess(input.terminalTypeCode, input.isAnyProcess);
    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.terminal.create({
        data: {
          terminal_code: input.terminalCode,
          plant_id: input.plantId,
          terminal_type_code: input.terminalTypeCode,
          status_code: input.statusCode,
          is_any_process: input.isAnyProcess === true,
          ...optional('location_id', input.locationId),
          ...optional('warehouse_id', assignment?.defaultId),
          terminal_extra_warehouse: { create: assignment?.extraIds.map((id) => ({ warehouse_id: id })) },
          ...optional('equipment_id', input.equipmentId),
        },
        include: WITH_EQUIPMENT,
      });
      if (row.is_any_process) await assignAllProcesses(tx, row.terminal_id);
      return row;
    });
    return view(created);
  }

  /** ⛔ `terminalCode` 는 본문에 자리가 없다 — 「설치 후에는 바꾸지 않는다. 키다」(계약). */
  async update(
    terminalId: number,
    version: number,
    input: TerminalUpdate,
  ): Promise<{ terminal: TerminalView; versionNo: number }> {
    await this.assertCodes(input);
    const current = await this.prisma.terminal.findUnique({ where: { terminal_id: terminalId }, include: WITH_WAREHOUSES });
    const assignment = warehouseAssignment(input, current === null ? [] : assignedWarehouses(current).map((warehouse) => warehouse.warehouseId));
    await assertAssignableWarehouses(this.prisma, input.plantId, input);
    // 생략하면 지금 값을 둔다. 유형을 POP 밖으로 바꾸면 함께 끈다 — 공정 구성은 POP 만 뜻이 있다.
    const anyProcess = input.isAnyProcess ?? ((current?.is_any_process ?? false) && input.terminalTypeCode === POP_TYPE);
    assertAnyProcess(input.terminalTypeCode, anyProcess);
    // 고른 공정은 단말 공장의 것이어야 한다(사용자 결정 2026-12-16) — 「어디서든」은 아래에서 새 공장 공정으로 다시 채운다.
    if (!anyProcess) await this.assertProcessesInPlant(terminalId, input.plantId);
    // 유형이 바뀌면 옛 토큰을 끊는다 — 토큰에 유형이 없고 요청마다 행의 유형으로 판정하므로, 두면 옛 기기가 새 유형의 권한을 얻는다.
    //   읽은 뒤 바뀐 유형은 아래 version_no 조건이 0행으로 막는다.
    const typeChanged = current !== null && current.terminal_type_code !== input.terminalTypeCode;
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.terminal.updateMany({
        // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
        where: { terminal_id: terminalId, version_no: version },
        data: {
          plant_id: input.plantId,
          terminal_type_code: input.terminalTypeCode,
          status_code: input.statusCode,
          is_any_process: anyProcess,
          ...optional('location_id', input.locationId),
          ...optional('warehouse_id', assignment?.defaultId),
          ...optional('equipment_id', input.equipmentId),
          ...(typeChanged ? { token_version: { increment: 1 } } : {}),
          version_no: { increment: 1 },
        },
      });
      if (result.count > 0 && assignment !== undefined) await saveExtraWarehouses(tx, terminalId, assignment.extraIds);
      // 켤 때마다 다시 채운다 — 이미 켜져 있었어도 빠진 줄이 없게(멱등).
      if (result.count > 0 && anyProcess) await assignAllProcesses(tx, BigInt(terminalId));
      return result;
    });
    this.authCache.forgetTerminal(terminalId);
    await this.assertExists(terminalId, updated.count);
    return this.get(terminalId);
  }

  /** 사용 중지한 단말을 다시 켠다(omf-all-around#333) — 되돌리는 경로가 이 하나다. */
  async activate(
    terminalId: number,
    version: number,
  ): Promise<{ terminal: TerminalView; versionNo: number }> {
    const updated = await this.prisma.terminal.updateMany({
      where: { terminal_id: terminalId, version_no: version },
      data: { is_active: true, version_no: { increment: 1 } },
    });
    await this.assertExists(terminalId, updated.count);
    return this.get(terminalId);
  }

  /** 「지우지 않고 끈다 — 그 단말이 남긴 기록이 참조로 남아 있다」(계약). */
  async deactivate(
    terminalId: number,
    version: number,
  ): Promise<{ terminal: TerminalView; versionNo: number }> {
    const updated = await this.prisma.terminal.updateMany({
      where: { terminal_id: terminalId, version_no: version },
      data: { is_active: false, version_no: { increment: 1 } },
    });
    this.authCache.forgetTerminal(terminalId);
    await this.assertExists(terminalId, updated.count);
    return this.get(terminalId);
  }

  /**
   * 기기에 넣을 등록 토큰을 낸다.
   *
   * ⭐ 관리웹이 받아 **QR 로 그려** 보이고 기기가 읽는다. FR-007 등록 완료 확인은
   * 이 토큰을 Bearer 로 제시한 기기만 호출한다(P-7); 토큰 없이 열리는 경로는 없다.
   *
   * ⛔ 발급마다 `token_version` 을 올린다. 이전 기기의 토큰은 클레임 `tv` 가 어긋나
   * 거부된다 — 「재발급하면 이전 기기 전부가 끊긴다」(공유계약 F-4). 화면이 그 사실을
   * 미리 안내한다.
   */
  async issueToken(terminalId: number): Promise<RegistrationToken> {
    const issuedAt = new Date();
    const updated = await this.prisma.terminal.updateMany({
      where: { terminal_id: terminalId },
      data: { token_version: { increment: 1 }, token_issued_at: issuedAt,
        version_no: { increment: 1 } },
    });
    // 옛 기기의 토큰을 이 자리에서 바로 끊는다 — 기억에 남은 옛 세대가 30초 더 통하지 않게.
    this.authCache.forgetTerminal(terminalId);
    if (updated.count === 0) throw new NotFoundException('없는 단말입니다.');

    const row = await this.prisma.terminal.findUniqueOrThrow({
      where: { terminal_id: terminalId },
      select: { token_version: true, terminal_code: true, plant_id: true },
    });
    const token = await this.jwt.signAsync(
      // ⛔ 종류를 담는다. 세션 쿠키와 «같은 비밀키»로 서명하므로, 종류가 없으면 이 토큰을
      // 쿠키로 들이밀었을 때 sub(단말 번호)가 같은 번호의 사용자로 풀린다.
      { sub: terminalId, typ: TOKEN_TYPE.TERMINAL, tv: row.token_version,
        terminalCode: row.terminal_code, plantId: Number(row.plant_id) },
      { expiresIn: TOKEN_TTL_SECONDS },
    );

    return {
      terminalId,
      token,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + TOKEN_TTL_SECONDS * 1000).toISOString(),
    };
  }

  /** Mark only the authenticated POP or MOBILE token generation as registered. */
  async confirmRegistration(
    terminalId: number,
    terminal: TerminalContext,
  ): Promise<RegistrationConfirmation> {
    if (terminal.terminalId !== BigInt(terminalId)
      || !['MOBILE', 'POP'].includes(terminal.terminalTypeCode)
      || terminal.tokenVersion === undefined) throw registrationDenied();

    // The token can be reissued between the auth guard and this write. The
    // guarded UPDATE closes that race; retries preserve the original timestamp.
    const rows = await this.prisma.$queryRaw<{
      terminal_id: bigint; token_version: number; registration_confirmed_at: Date;
    }[]>(Prisma.sql`
      UPDATE mdm.terminal
      SET registered_token_version = token_version,
          registration_confirmed_at = CASE
            WHEN registered_token_version = token_version
              AND registration_confirmed_at IS NOT NULL THEN registration_confirmed_at
            ELSE clock_timestamp()
          END,
          version_no = version_no + CASE
            WHEN registered_token_version = token_version
              AND registration_confirmed_at IS NOT NULL THEN 0
            ELSE 1
          END
      WHERE terminal_id = ${terminal.terminalId}
        AND terminal_code = ${terminal.terminalCode}
        AND plant_id = ${terminal.plantId}
        AND terminal_type_code = ${terminal.terminalTypeCode}
        AND token_version = ${terminal.tokenVersion}
        AND token_issued_at IS NOT NULL
        AND is_active = true
      RETURNING terminal_id, token_version, registration_confirmed_at
    `);
    const row = rows[0];
    if (!row) throw registrationDenied();
    return {
      terminalId: Number(row.terminal_id),
      tokenVersion: row.token_version,
      registrationStatusCode: 'REGISTERED',
      registrationConfirmedAt: row.registration_confirmed_at.toISOString(),
    };
  }

  // ── 공정 구성 ───────────────────────────────────────────────────────────

  async listProcesses(
    terminalId: number,
  ): Promise<{ items: TerminalProcessView[]; versionNo: number }> {
    const { versionNo } = await this.get(terminalId);
    return { items: await this.readProcesses(terminalId), versionNo };
  }

  /**
   * 「단말 하나의 공정 구성을 통째로 바꾼다 — 화면의 저장이 단말 단위 한 트랜잭션이다.
   * 빠진 공정은 지워진다」(계약).
   *
   * 잠금 축은 단말의 `version_no` 다 — `terminal_process` 에 자기 버전이 없다.
   */
  async replaceProcesses(
    terminalId: number,
    version: number,
    items: TerminalProcessInput[],
    appUserId?: number,
  ): Promise<{ items: TerminalProcessView[]; versionNo: number }> {
    assertProcesses(items);
    const target = await this.prisma.terminal.findUnique({
      where: { terminal_id: terminalId }, select: { is_any_process: true, plant_id: true },
    });
    if (target?.is_any_process) {
      throw one(field('isAnyProcess', ERROR_CODE.INVALID,
        '어디서든 사용 가능한 단말은 공정을 고르지 않습니다. 끈 뒤에 공정을 고르세요.'));
    }
    if (target) {
      const other = await otherPlantProcessIds(this.prisma, items.map((item) => item.processId), target.plant_id);
      const errors = items.flatMap((item, index) =>
        other.has(BigInt(item.processId)) ? [field(`items[${index}].processId`, ERROR_CODE.INVALID, OTHER_PLANT_PROCESS)] : []);
      if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    }

    await this.prisma.$transaction(async (tx) => {
      const bumped = await tx.terminal.updateMany({
        where: { terminal_id: terminalId, version_no: version },
        data: { version_no: { increment: 1 } },
      });
      if (bumped.count === 0) {
        const exists = await tx.terminal.findUnique({
          where: { terminal_id: terminalId },
          select: { terminal_id: true },
        });
        if (!exists) throw new NotFoundException('없는 단말입니다.');
        assertUpdated(0);
      }

      await tx.terminal_process.deleteMany({ where: { terminal_id: terminalId } });
      if (items.length === 0) return;
      await tx.terminal_process.createMany({
        data: items.map((item) => ({
          terminal_id: terminalId,
          process_id: item.processId,
          ...capabilityColumns(item),
          ...(appUserId === undefined ? {} : { created_by: appUserId }),
        })),
      });
    });

    return this.listProcesses(terminalId);
  }

  private async assertProcessesInPlant(terminalId: number, plantId: number): Promise<void> {
    const assigned = await this.prisma.terminal_process.findMany({ where: { terminal_id: terminalId }, select: { process_id: true } });
    const other = await otherPlantProcessIds(this.prisma, assigned.map((row) => row.process_id), plantId);
    if (other.size === 0) return;
    throw one(field('plantId', ERROR_CODE.INVALID, '다른 공장 공정이 배정된 단말입니다. 공정 구성을 먼저 바꾸세요.'));
  }

  /**
   * POP [화면 이동] 후보(D3). 단말의 공정 매핑 플래그로 가른다 — 표는
   * `terminal-accessible-screens.ts` 에 있고 근거도 거기 적었다.
   */
  async accessibleScreenCodes(terminalId: number): Promise<string[]> {
    const rows = await this.prisma.terminal_process.findMany({
      where: { terminal_id: terminalId },
      select: {
        can_start_work: true, can_input_material: true, can_input_result: true,
        can_input_inspection: true, can_print_label: true, can_complete_work: true, can_return_material: true,
      },
    });
    const terminal = await this.prisma.terminal.findUnique({ where: { terminal_id: terminalId }, select: { plant_id: true, warehouse_id: true } });
    // 창고 화면 — 분할 LOT 라벨(P-01-02)·반납 입고(P-01-03 · 둘 다 사용자 결정 2026-12-10)·재고 조회(P-06-02 · 2026-12-02)·출고 요청(P-06-05 · 2026-12-25)은 창고가 지정된 단말에만. 공정 플래그와 무관하다.
    // 직접 등록 LOT 라벨(P-06-03)은 라벨 공정 단말 «또는» 창고 단말이다(사용자 결정 2026-12-15).
    const hasWarehouse = (terminal?.warehouse_id ?? null) !== null;
    const codes = accessibleScreenCodes(rows, hasWarehouse).filter((code) => hasWarehouse || !WAREHOUSE_SCREENS.includes(code));
    // 제품 검사표 입력(P-02-15)은 OA 공장 단말에만(omf-all-around#89 · 장부 P-102 · 담당자 결정 2026-10-21).
    if (!codes.includes(INSPECTION_SHEET_SCREEN)) return codes;
    const oa = terminal !== null && (await oaPlantIds(this.prisma)).includes(terminal.plant_id);
    return oa ? codes : codes.filter((code) => code !== INSPECTION_SHEET_SCREEN);
  }

  private async readProcesses(terminalId: number): Promise<TerminalProcessView[]> {
    const rows = await this.prisma.terminal_process.findMany({
      where: { terminal_id: terminalId },
      include: { process: { select: { process_name: true, name_vi: true } } },
      orderBy: { process_id: 'asc' },
    });
    return rows.map((row) => ({
      processId: Number(row.process_id),
      processName: row.process.process_name,
      processNameVi: row.process.name_vi,
      canStartWork: row.can_start_work,
      canCompleteWork: row.can_complete_work,
      canInputMaterial: row.can_input_material,
      canInputResult: row.can_input_result,
      canInputInspection: row.can_input_inspection,
      canPrintLabel: row.can_print_label,
      canCancelInput: row.can_cancel_input,
      canReturnMaterial: row.can_return_material,
      canCloseWorkOrder: row.can_close_work_order,
    }));
  }

  /** 두 그룹 다 시스템 소유다 — 계약이 enum 을 안 적고 코드 그룹으로 부르므로 여기서 거른다. */
  private assertCodes(input: { terminalTypeCode: string; statusCode: string }): Promise<void> {
    return assertCodeValues(this.prisma, [
      { field: 'terminalTypeCode', value: input.terminalTypeCode, groupCode: 'TERMINAL_TYPE' },
      { field: 'statusCode', value: input.statusCode, groupCode: 'TERMINAL_STATUS' },
    ]);
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(terminalId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.terminal.findUnique({
      where: { terminal_id: terminalId },
      select: { terminal_id: true },
    });
    if (!exists) throw new NotFoundException('없는 단말입니다.');
    assertUpdated(0);
  }
}

const POP_TYPE = 'POP';

/** 줄의 기능 칸 ↔ `terminal_process` 컬럼. */
const CAPABILITY_COLUMNS = {
  canStartWork: 'can_start_work',
  canCompleteWork: 'can_complete_work',
  canInputMaterial: 'can_input_material',
  canInputResult: 'can_input_result',
  canInputInspection: 'can_input_inspection',
  canPrintLabel: 'can_print_label',
  canCancelInput: 'can_cancel_input',
  canReturnMaterial: 'can_return_material',
  canCloseWorkOrder: 'can_close_work_order',
} as const satisfies Record<Exclude<keyof TerminalProcessInput, 'processId'>, string>;

type CapabilityColumn = (typeof CAPABILITY_COLUMNS)[keyof typeof CAPABILITY_COLUMNS];

/**
 * 보낸 기능 값을 그대로 저장한다 — 빠진 칸은 켬이다. 1단계(omf-all-around#402) 동안 칸을 안 보내고
 * 「배정 = 모든 기능」으로 쓰던 요청이 그대로 같은 결과를 얻게 한다(사용자 결정 2026-12-16).
 */
function capabilityColumns(item: TerminalProcessInput): Record<CapabilityColumn, boolean> {
  return Object.fromEntries(
    Object.entries(CAPABILITY_COLUMNS).map(([key, column]) => [column, item[key as keyof typeof CAPABILITY_COLUMNS] ?? true]),
  ) as Record<CapabilityColumn, boolean>;
}

/** 어디서든 사용 가능은 POP 만 — 공정 구성은 POP 에서만 뜻이 있다(창고 단말은 공정 행 0건이 정상). */
function assertAnyProcess(terminalTypeCode: string, isAnyProcess: boolean | undefined): void {
  if (isAnyProcess === true && terminalTypeCode !== POP_TYPE) {
    throw one(field('isAnyProcess', ERROR_CODE.INVALID, '어디서든 사용 가능한 단말은 POP 만 지정할 수 있습니다.'));
  }
}

/**
 * 어디서든 사용 가능한 단말에 모든 공정을 모든 기능 켬으로 배정한다 — 있는 줄도 모두 켠다.
 * 배정을 읽는 판정들을 고치지 않고 「모든 공정」이 된다. 나중에 생기는 공정은 DB 트리거
 * (`mdm.assign_process_to_any_process_terminals`)가 같은 줄을 더한다.
 */
async function assignAllProcesses(tx: Prisma.TransactionClient, terminalId: bigint): Promise<void> {
  // 「어디서든」도 자기 공장 공정만이다(사용자 결정 2026-12-16) — 공장을 옮긴 단말에 남은 옛 공장 줄을 걷는다.
  await tx.$executeRaw`
    DELETE FROM mdm.terminal_process tp
     USING mdm.process p, mdm.terminal t
     WHERE tp.terminal_id = ${terminalId} AND p.process_id = tp.process_id AND t.terminal_id = tp.terminal_id
       AND p.plant_id <> t.plant_id`;
  await tx.$executeRaw`
    INSERT INTO mdm.terminal_process (terminal_id, process_id,
      can_start_work, can_complete_work, can_input_material, can_input_result, can_input_inspection,
      can_print_label, can_cancel_input, can_return_material, can_close_work_order)
    SELECT ${terminalId}, p.process_id, true, true, true, true, true, true, true, true, true
      FROM mdm.process p JOIN mdm.terminal t ON t.terminal_id = ${terminalId}
     WHERE p.plant_id = t.plant_id
    ON CONFLICT (terminal_id, process_id) DO UPDATE SET
      can_start_work = true, can_complete_work = true, can_input_material = true, can_input_result = true,
      can_input_inspection = true, can_print_label = true, can_cancel_input = true,
      can_return_material = true, can_close_work_order = true`;
}

/**
 * 매핑 줄 검사 — 걸린 줄을 모두 짚어 한 번에 낸다.
 * ① 기능을 모두 끈 줄은 그 공정에서 아무것도 못 하므로 받지 않는다(`items[i]`).
 * ② `uq_terminal_process` — 같은 공정이 두 줄이면 앞 줄 번호를 짚는다(`items[i].processId`).
 */
export function assertProcesses(items: TerminalProcessInput[]): void {
  const seen = new Map<number, number>();
  const errors = items.flatMap((item, index) => {
    const found: ErrorItem[] = [];
    if (!Object.values(capabilityColumns(item)).some(Boolean)) {
      found.push(field(`items[${index}]`, ERROR_CODE.INVALID, '기능을 하나 이상 켜세요.'));
    }
    const first = seen.get(item.processId);
    if (first === undefined) {
      seen.set(item.processId, index);
      return found;
    }
    return [
      ...found,
      {
        scope: 'field' as const,
        field: `items[${index}].processId`,
        code: ERROR_CODE.UNIQUE_VIOLATION,
        uniqueScope: ['processId'],
        message: `${first + 1}번째 줄과 같은 공정입니다.`,
      },
    ];
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function view(row: TerminalRow): TerminalView {
  const applicable = row.terminal_type_code !== NO_REGISTRATION_TYPE;
  const registered = applicable
    && row.registered_token_version === row.token_version
    && row.registration_confirmed_at !== null;
  return {
    terminalId: Number(row.terminal_id),
    terminalCode: row.terminal_code,
    plantId: Number(row.plant_id),
    ...(row.location_id === null ? {} : { locationId: Number(row.location_id) }),
    warehouseId: row.warehouse_id === null ? null : Number(row.warehouse_id),
    warehouseName: row.warehouse?.warehouse_name ?? null,
    warehouses: assignedWarehouses(row),
    equipmentId: row.equipment_id === null ? null : Number(row.equipment_id),
    equipmentCode: row.equipment?.equipment_code ?? null,
    equipmentName: row.equipment?.equipment_name ?? null,
    equipmentNameVi: row.equipment?.name_vi ?? null,
    terminalTypeCode: row.terminal_type_code,
    statusCode: row.status_code,
    isActive: row.is_active,
    isAnyProcess: row.is_any_process,
    ...(row.token_issued_at === null
      ? {}
      : { tokenIssuedAt: row.token_issued_at.toISOString() }),
    tokenVersion: row.token_version,
    registrationStatusCode: registered ? 'REGISTERED' : applicable ? 'UNREGISTERED' : 'NOT_APPLICABLE',
    registrationConfirmedAt: registered ? row.registration_confirmed_at?.toISOString() ?? null : null,
    versionNo: row.version_no,
  };
}

function registrationDenied(): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED,
      message: '단말 등록 토큰이 유효하지 않습니다.' },
  ]);
}
