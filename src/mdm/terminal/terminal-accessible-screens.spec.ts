import type { JwtService } from '@nestjs/jwt';

import { AuthCache } from '../../auth/auth-cache';
import type { PrismaService } from '../../prisma/prisma.service';
import { TerminalService } from './terminal.service';
import {
  POP_SCREEN_REQUIREMENTS,
  TerminalProcessFlags,
  accessibleScreenCodes,
} from './terminal-accessible-screens';

const NONE: TerminalProcessFlags = {
  can_start_work: false,
  can_input_material: false,
  can_input_result: false,
  can_input_inspection: false,
  can_print_label: false,
  can_complete_work: false,
  can_return_material: false,
};

/**
 * 공정 플래그 축이 없어 이 표에서는 언제나 담기는 화면 — 매핑이 0행이어도 이만큼은 나온다.
 * P-01-02(분할 LOT 라벨)·P-06-02(재고 조회)는 플래그 축이 없을 뿐, 창고가 지정된 단말에만 보인다 — 그 거르기는 `TerminalService.accessibleScreenCodes` 가 한다.
 */
const ALWAYS = ['P-01-01', 'P-01-02', 'P-01-03', 'P-02-12', 'P-04-07', 'P-04-09', 'P-05-01', 'P-05-02', 'P-05-03', 'P-06-01', 'P-06-02', 'P-06-04', 'P-06-05'];

const flags = (on: Partial<TerminalProcessFlags>): TerminalProcessFlags => ({ ...NONE, ...on });

describe('POP 화면 이동 후보 (D3)', () => {
  it('⛔ 공정 매핑이 0행이면 축 없는 화면만 나온다 — 「매핑 없음」을 「무엇이든 됨」으로 읽지 않는다', () => {
    expect(accessibleScreenCodes([])).toEqual(ALWAYS);
  });

  it('⛔ 플래그가 전부 거짓인 행이 있어도 축 없는 화면만 나온다', () => {
    expect(accessibleScreenCodes([NONE])).toEqual(ALWAYS);
  });

  it.each([
    // 작업 이력 P-02-17 은 W/O 목록 P-02-01 이 보이는 단말에 함께 보인다(사용자 결정 2026-12-09).
    ['can_start_work', ['P-02-01', 'P-02-10', 'P-02-17']],
    // W/O 목록 P-02-01 은 투입만·실적만 켠 단말에도 보인다(피처 017 FR-001 · T056).
    ['can_input_material', ['P-02-01', 'P-02-03', 'P-02-11', 'P-02-17']],
    ['can_input_result', ['P-02-01', 'P-02-04', 'P-02-17', 'P-04-03']],
    ['can_input_inspection', ['P-02-14', 'P-02-15', 'P-04-06', 'P-04-10', 'P-04-11']],
    ['can_print_label', ['P-04-08', 'P-06-03']],
    // 반납 처리(P-02-16 · 피처 020 T039)만 「반납 가능」이다 — 반납 입고(P-01-03)는 창고 화면이라 플래그 축이 없다(사용자 결정 2026-12-10).
    ['can_return_material', ['P-02-16']],
  ] as const)('%s 하나만 켜면 그 화면들만 더 나온다', (flag, expected) => {
    const codes = accessibleScreenCodes([flags({ [flag]: true })]);

    expect(codes.filter((code) => !ALWAYS.includes(code))).toEqual(expected);
    // 순서는 카탈로그 순서 그대로다 — 버튼 자리가 화면마다 흔들리면 작업자가 외울 수 없다.
    expect(codes).toEqual(POP_SCREEN_REQUIREMENTS.map((row) => row.code).filter((code) => codes.includes(code)));
  });

  it('⭐ 공정 행이 여럿이면 «하나라도» 참인 플래그를 모은다', () => {
    const codes = accessibleScreenCodes([
      flags({ can_start_work: true }),
      flags({ can_input_result: true }),
    ]);

    expect(codes).toEqual(expect.arrayContaining(['P-02-01', 'P-02-10', 'P-02-04', 'P-04-03']));
    expect(codes).not.toContain('P-02-03');
  });

  it('⭐ W/O 목록 P-02-01 은 작업 시작·자재 투입·실적 입력 중 하나라도 켜면 보이고, 작업 시작 화면 P-02-10 은 작업 시작만이다 (피처 017 T056)', () => {
    for (const flag of ['can_start_work', 'can_input_material', 'can_input_result'] as const) {
      expect(accessibleScreenCodes([flags({ [flag]: true })])).toContain('P-02-01');
    }
    // 세 축 밖(검사·라벨·포장·반납)만 켠 단말에는 여전히 닫혀 있다.
    for (const flag of ['can_input_inspection', 'can_print_label', 'can_complete_work', 'can_return_material'] as const) {
      expect(accessibleScreenCodes([flags({ [flag]: true })])).not.toContain('P-02-01');
    }
    expect(accessibleScreenCodes([flags({ can_input_material: true })])).not.toContain('P-02-10');
  });

  it('WIP-CHAIN-01 의 단말 10 구성(시작·투입·실적·라벨)이면 작업 사슬 화면이 전부 나온다', () => {
    const codes = accessibleScreenCodes([
      flags({
        can_start_work: true, can_input_material: true,
        can_input_result: true, can_print_label: true,
      }),
    ]);

    for (const code of ['P-01-01', 'P-02-01', 'P-02-03', 'P-02-04']) expect(codes).toContain(code);
    // 켜지 않은 축은 여전히 닫혀 있다.
    expect(codes).not.toContain('P-04-01');
    expect(codes).not.toContain('P-02-14');
  });

  it('표가 카탈로그와 같은 21 화면을 덮는다 — 진입 화면 P-CO-01 은 담지 않는다', () => {
    const codes = POP_SCREEN_REQUIREMENTS.map((row) => row.code);

    // SHIP-UNIT-01 이 `P-04-05`(출하 단위 구성)를 더했다: 16 → 17.
    // 장부 P-28 이 `P-06-01`(창고 적재 위치 라벨 발행)을 더했다: 17 → 18 — 카탈로그 순서대로 끝이다.
    // 장부 P-52 가 `P-02-14`(자재 불량 등록)를 `P-02-13` 뒤에 더했다: 18 → 19.
    // 장부 P-80 이 `P-04-06`(OQC 출하검사 판정)을 `P-04-05` 뒤에 더했다: 19 → 20.
    // 장부 P-102 이 `P-02-15`(제품 검사표 입력)를 `P-02-14` 뒤에 더했다: 20 → 21.
    // omf-all-around#293 이 `P-02-08`·`P-02-09`·`P-02-13`(생산 포장·포장 라벨 재출력·PQC 제품 검사)을 뺐다: 21 → 18.
    // 피처 010(omf-all-around#305)이 `P-04-07`(출하 완료)을 `P-04-06` 뒤에 더했다: 18 → 19.
    // 피처 013(omf-all-around#303)이 `P-04-08`(생산 LOT 분리)을 `P-04-07` 뒤에 더했다: 19 → 20.
    // 피처 019(omf-all-around#367)가 `P-01-03`(반납 입고)을 `P-01-02` 뒤에 더했다: 20 → 21.
    // 피처 020(omf-all-around#370)이 `P-02-16`(반납 처리)을 `P-02-15` 뒤에 더했다: 21 → 22.
    // 사용자 결정 2026-12-02 가 `P-06-02`(창고 POP 재고 조회)를 `P-06-01` 뒤에 더했다: 22 → 23.
    // 직접 등록 LOT 라벨(omf-all-around#376)이 `P-06-03` 을 `P-06-02` 뒤에 더했다: 23 → 24.
    // `P-04-05`(출하 단위 구성)를 뺐다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03): 24 → 23.
    // `P-04-04`(재구성 신규 라벨 발행)를 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 23 → 22.
    // `P-04-01`(출하 포장)을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 22 → 21.
    // 사용자 결정 2026-12-09 가 `P-02-17`(작업 이력)을 `P-02-16` 뒤에 더했다: 21 → 22.
    // 사용자 결정 2026-12-09 가 `P-06-04`(라벨 발행 이력)를 `P-06-03` 뒤에 더했다: 22 → 23.
    // 사용자 결정 2026-12-09 가 `P-04-09`(출하 이력)를 `P-04-08` 뒤에 더했다: 23 → 24.
    // 사용자 결정 2026-12-09 가 `P-04-10`(검사 이력)을 `P-04-09` 뒤에 더했다: 24 → 25.
    // 사용자 지시 2026-12-11 이 `P-05-03`(금형 QR 라벨 발행)을 `P-05-02` 뒤에 더했다: 25 → 26.
    // 사용자 결정 2026-12-16 이 `P-04-11`(생산 창고 OQC)을 `P-04-10` 뒤에 더했다: 26 → 27.
    // 사용자 결정 2026-12-25 가 `P-06-05`(창고 POP 출고 요청)를 `P-06-04` 뒤에 더했다: 27 → 28.
    expect(codes).toHaveLength(28);
    expect(new Set(codes).size).toBe(28);
    for (const retired of ['P-02-08', 'P-02-09', 'P-02-13', 'P-04-05', 'P-04-04', 'P-04-01']) expect(codes).not.toContain(retired);
    expect(codes.at(-1)).toBe('P-06-05');
    expect(codes).not.toContain('P-CO-01');
  });
});

describe('창고 화면 — 분할 LOT 라벨(P-01-02)·반납 입고(P-01-03 · 둘 다 사용자 결정 2026-12-10)·재고 조회(P-06-02 · 2026-12-02)는 창고가 지정된 POP 단말에만 보인다', () => {
  const service = (warehouseId: bigint | null, rows: TerminalProcessFlags[] = []) => new TerminalService({
    terminal_process: { findMany: async () => rows },
    terminal: { findUnique: async () => ({ plant_id: 1n, warehouse_id: warehouseId }) },
  } as unknown as PrismaService, {} as JwtService, new AuthCache());

  it('공정이 0개인 창고 POP 에는 세 화면이 다 있고, 창고 없는 POP 에는 셋 다 없다', async () => {
    // 직접 등록 LOT 라벨(P-06-03)도 창고 POP 에 열린다(사용자 결정 2026-12-15) — 카탈로그 차례대로 P-06-02 뒤다.
    expect(await service(5n).accessibleScreenCodes(1)).toEqual([...ALWAYS.slice(0, -2), 'P-06-03', 'P-06-04', 'P-06-05']);
    expect(await service(null).accessibleScreenCodes(1)).toEqual(ALWAYS.filter((code) => !['P-01-02', 'P-01-03', 'P-06-02', 'P-06-05'].includes(code)));
  });

  it.each(['P-01-02', 'P-01-03', 'P-06-02', 'P-06-05'])('%s 는 공정 설정과 무관하다 — 공정을 다 켜도 창고가 없으면 안 보이고, 창고가 있으면 공정과 함께 보인다', async (code) => {
    const all = flags({ can_start_work: true, can_input_material: true, can_input_result: true, can_print_label: true, can_complete_work: true, can_return_material: true });
    expect(await service(null, [all]).accessibleScreenCodes(1)).not.toContain(code);
    expect(await service(5n, [all]).accessibleScreenCodes(1)).toContain(code);
  });

  it('⛔ 라벨 발행 공정이 있는 생산 POP 도 창고가 없으면 분할 LOT 라벨은 빠지고, 같은 플래그의 생산 라벨 화면은 남는다', async () => {
    const codes = await service(null, [flags({ can_print_label: true })]).accessibleScreenCodes(1);
    expect(codes).not.toContain('P-01-02');
    expect(codes).toEqual(expect.arrayContaining(['P-04-08', 'P-06-03']));
  });

  it('직접 등록 LOT 라벨(P-06-03)은 라벨 공정 단말 «또는» 창고 단말이다 — 둘 다 없으면 안 보인다(사용자 결정 2026-12-15)', async () => {
    expect(await service(5n).accessibleScreenCodes(1)).toContain('P-06-03');
    expect(await service(null, [flags({ can_print_label: true })]).accessibleScreenCodes(1)).toContain('P-06-03');
    expect(await service(null, [flags({ can_input_result: true })]).accessibleScreenCodes(1)).not.toContain('P-06-03');
  });

  it('⛔ 「반납 가능」 POP 도 창고가 없으면 반납 입고는 빠지고, 같은 플래그의 반납 처리(P-02-16)는 남는다', async () => {
    const codes = await service(null, [flags({ can_return_material: true })]).accessibleScreenCodes(1);
    expect(codes).not.toContain('P-01-03');
    expect(codes).toContain('P-02-16');
  });
});
