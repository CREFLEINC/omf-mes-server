import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PERMISSIONS, PERMISSION_CODES } from './permissions';

/** 계약 원본에서 PermissionListResponse 스키마를 꺼낸다 — 손으로 옮기면 그 순간 드리프트한다. */
function contractValidator(): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../../../contracts/mdm-기준정보.json'), 'utf8'),
  ) as { components: { schemas: Record<string, unknown> } };

  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ $id: 'contract', components: contract.components });

  return ajv.compile({ $ref: 'contract#/components/schemas/PermissionListResponse' });
}

describe('기능 권한 목록', () => {
  it('권한이 137건이다 — 설계 자료 실측치 117 에 설계 밖 화면·권한 12 · ERP 조회 화면 8', () => {
    // 설계 밖 화면 여섯을 서버가 먼저 받았다(여섯 + 아래 넷) — P-04-05(출하 단위 구성 · 2026-12-03 없앰)·P-06-01(창고 적재 위치 라벨 발행)·
    // W-03-11(PQC 검사 등록·조회 · 장부 P-51)·
    // P-02-14(자재 불량 등록 · 장부 P-52)·
    // P-04-06(OQC 출하검사 판정 · 장부 P-80)·
    // W-03-12(검사 수준 관리 · 장부 P-87)·
    // W-CO-12·W-CO-13(알림 연결 설정·발송 이력 · 장부 P-92).
    // W-06-24(검사표 기준)·P-02-15(제품 검사표 입력)·W-03-13(제품 검사표 조회·출력)·W-03-14(제품 검사표 서명·승인)(장부 P-102).
    // ERP 조회 화면 여덟(W-06-16~23 · 시스템 관리 > ERP 연동 현황·이력의 탭)은 ERP 받기를 갖추며 생겼다(장부 P-71).
    // W-02-09(LOT 생산 이력 조회 · 장부 P-119).
    // W-CO-14(인계작업 알림 설정 · omf-all-around#190 · 장부 P-134).
    // W-06-14(적치 규칙 마스터)는 없앴다(사용자 결정 2026-10-29).
    // W-CO-05(통합 대시보드)는 권한 대상에서 뺐다 — 로그인한 사용자는 누구나 본다(사용자 결정 2026-11-03 · omf-all-around#229).
    // W-02-11(출고 요청 현황)·W-CO-15(공장 근무일 설정)(피처 003 · omf-all-around#66).
    // W-02-12(생산 창고 보충)(피처 004 · omf-all-around#230).
    // M-01-03·W-01-14·W-01-15·W-01-16·W-06-25(자재 LOT 운영 구조 변경 · 피처 005 · omf-all-around#254).
    // P-02-08·P-02-09·P-02-13(생산 포장·포장 라벨 재출력·PQC 제품 검사 POP 화면)은 없앴다(omf-all-around#293).
    // P-04-07(출하 완료 · 피처 010 · omf-all-around#305).
    // P-04-08·M-04-05(생산 LOT 분리·분리 확인 · 피처 013 · omf-all-around#303).
    // M-01-13·W-01-02(긴급 IQC 생략 요청·한도승인)는 없앴다(omf-all-around#353).
    // W-03-09(품질 승인 처리)는 없앴다(omf-all-around#352).
    // W-01-04(재고실사)는 현황 관리로 합쳐 없앴다(omf-all-around#393).
    // W-03-12(검사 수준 관리)는 W-06-02(검사기준 등록)에 합쳤다(omf-all-around#357).
    // W-02-13·W-02-14(자재 기준 생산 추적·제품 기준 역추적 · 피처 015 · omf-all-around#355).
    // W-06-26(교대 관리 · omf-all-around#318).
    // P-01-03·M-01-15(POP·PDA 반납 입고 · 피처 019 · omf-all-around#367).
    // W-02-05-FINAL(W/O 최종 마감 · 피처 017 · omf-all-around#363).
    // P-02-16(POP 반납 처리 · 피처 020 · omf-all-around#370).
    // M-01-16(PDA 생산창고 출고 · 피처 021 · omf-all-around#374).
    // W-03-01-WIP-ADJ(반제품 조정 · 피처 018 · omf-all-around#365).
    // P-06-02(창고 POP 재고 조회 · 사용자 결정 2026-12-02).
    // W-01-17·P-06-03(재고 직접 등록 · 직접 등록 LOT 라벨 · omf-all-around#376).
    // W-04-10(제품 폐기 요청)은 없앴다 — 현황 관리(W-01-07)로 옮겼다(omf-all-around#395).
    // W-01-12(재고조정)는 없앴다 — 조정을 재고 현황 관리로 옮겼다(omf-all-around#394).
    // W-01-04(재고실사)는 없앴다 — 실사를 현황 관리(W-01-07)로 옮겼다(omf-all-around#393).
    // P-04-05(출하 단위 구성)는 없앴다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03).
    // P-04-04(재구성 신규 라벨 발행)·M-04-03(포장 재구성 스캔)은 없앴다(포장 폐지 · 2026-12-03).
    // P-04-01(출하 포장)·P-04-02(납품·포장 라벨 출력)도 없앴다(포장 폐지 · 2026-12-03).
    // P-02-17(POP 작업 이력 · 사용자 결정 2026-12-09).
    // P-06-04(POP 라벨 발행 이력 · 사용자 결정 2026-12-09): 147.
    // P-04-09(POP 출하 이력 · 사용자 결정 2026-12-09): 148.
    // P-04-10(POP 검사 이력 · 사용자 결정 2026-12-09): 149.
    // P-05-03(POP 금형 QR 라벨 발행 · 사용자 지시 2026-12-11): 150.
    // P-04-11(POP 생산 창고 OQC · 사용자 결정 2026-12-16): 151.
    // W-06-27(XRF 재질별 한도 · 사용자 결정 2026-12-17): 152.
    // P-06-05(창고 POP 출고 요청 · 사용자 결정 2026-12-25): 153.
    // W-06-25(공급사·품목 기본 정보)는 없앴다(사용자 결정 2026-11-25): 152.
    // M-02-01(WIP 공정 이동 스캔)은 없앴다(사용자 결정 2026-12-28): 151.
    // W-CO-16(자동 마감 설정 · 사용자 결정 2026-12-29): 152.
    expect(PERMISSIONS).toHaveLength(152);
  });

  it('도메인 축이 7개이고 축별 건수가 설계 자료와 같다', () => {
    const byGroup = PERMISSIONS.reduce<Record<string, number>>((acc, permission) => {
      acc[permission.groupCode] = (acc[permission.groupCode] ?? 0) + 1;
      return acc;
    }, {});

    // 권한목록.md 의 절 제목이 선언한 건수. 그쪽이 바뀌면 여기도 바뀌어야 한다. 02 는 W-02-12(피처 004)를 더했다.
    // 01 은 M-01-03·W-01-14·W-01-15·W-01-16, 06 은 W-06-25(피처 005)를 더했다. 02 는 P-02-08·P-02-09·P-02-13 을 뺐다(#293).
    // 04 는 P-04-07(출하 완료 · 피처 010)을 더했다.
    // 04 는 P-04-08·M-04-05(피처 013)를 더했다. 01 은 M-01-13·W-01-02 를 뺐다(#353). 03 은 W-03-09 를 뺐다(#352). 03 은 W-03-12 를 뺐다(#357).
    // 02 는 W-02-13·W-02-14(피처 015)를 더했다. 06 은 W-06-26(교대 관리 · #318)을 더했다.
    // 01 은 P-01-03·M-01-15(반납 입고 · 피처 019)를 더했다. 02 는 W-02-05-FINAL(최종 마감 · 피처 017)을 더했다.
    // 02 는 P-02-16(반납 처리 · 피처 020)을 더했다. 01 은 M-01-16(생산창고 출고 · 피처 021)을 더했다.
    // 03 은 W-03-01-WIP-ADJ(반제품 조정 · 피처 018)를 더했다. 06 은 P-06-02(재고 조회 · 2026-12-02)를 더했다.
    // 01 은 W-01-17, 06 은 P-06-03(재고 직접 등록 · 직접 등록 LOT 라벨 · #376)을 더했다.
    // 01 은 W-01-04(재고실사 · #393) · W-01-12(재고조정 · #394), 04 는 W-04-10(#395)을 뺐다.
    // 04 는 P-04-05(출하 단위 구성 · 2026-12-03)를 뺐다.
    // 04 는 P-04-04·M-04-03(포장 폐지 · 2026-12-03)을 뺐다.
    // 04 는 P-04-01·P-04-02(포장 폐지 · 2026-12-03)도 뺐다.
    // 02 는 P-02-17(작업 이력 · 2026-12-09)을 더했다.
    // 05 는 P-05-03(금형 QR 라벨 발행 · 2026-12-11)을 더했다.
    // 04 는 P-04-11(생산 창고 OQC · 2026-12-16)을 더했다.
    // 06 은 W-06-27(XRF 재질별 한도 · 2026-12-17)을 더했다.
    // 06 은 P-06-05(창고 POP 출고 요청 · 2026-12-25)를 더했다.
    // 06 은 W-06-25(공급사·품목 기본 정보 · 2026-11-25)를 뺐다.
    // 02 는 M-02-01(WIP 공정 이동 스캔 · 2026-12-28)을 뺐다.
    // CO 는 W-CO-16(자동 마감 설정 · 2026-12-29)을 더했다.
    expect(byGroup).toEqual({ '01': 30, '02': 30, '03': 9, '04': 20, '05': 18, '06': 29, CO: 16 });
  });

  it('code 가 유일하다 — 격자 열이 겹치면 부여가 어느 쪽에 가는지 알 수 없다', () => {
    expect(PERMISSION_CODES.size).toBe(PERMISSIONS.length);
  });

  it('code 가 계약 maxLength 50 안에 든다', () => {
    const tooLong = PERMISSIONS.filter((permission) => permission.code.length > 50);

    expect(tooLong).toEqual([]);
  });

  it('name 이 비어 있지 않다 — 격자 열 머리를 서버가 준다', () => {
    const blank = PERMISSIONS.filter((permission) => permission.name.trim() === '');

    expect(blank).toEqual([]);
  });

  it('PERMISSION_CODES 가 PERMISSIONS 와 같은 집합이다', () => {
    expect([...PERMISSION_CODES].sort()).toEqual(PERMISSIONS.map((p) => p.code).sort());
  });

  it('⭐ 시드가 역할에 붙이는 권한이 이 목록 안에 든다', () => {
    // ⛔ prisma/seed.ts 를 import 하지 않고 «글자로» 읽는다. 운영 시드는
    // `swc prisma/seed.ts -o dist/seed.js` 로 «단일 파일» transpile 되므로 seed 가 src 를
    // import 하면 운영 이미지에서 경로가 풀리지 않는다. 그래서 이 검사는 여기 있다.
    //
    // 계약 GET /app/permissions 가 경고한 자리다 — 「없는 코드를 만들면 그것을 검사하는
    // 자리가 없어 «아무 효과 없는 권한»이 된다」.
    const seed = readFileSync(join(__dirname, '../../../prisma/seed.ts'), 'utf8');
    const roles = seed.slice(seed.indexOf('const ROLES = ['), seed.indexOf('const RETIRED_ROLES'));
    const used = [...roles.matchAll(/'([A-Z]-[0-9A-Z]{2}-[0-9]{2})'/g)].map((m) => m[1]);

    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((code) => !PERMISSION_CODES.has(code))).toEqual([]);
  });

  it('⭐ 목록이 계약 PermissionListResponse 스키마를 만족한다', () => {
    const validate = contractValidator();

    expect(validate({ items: PERMISSIONS })).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
  });

  it('계약 스키마 검증기가 실제로 거른다 — 위 검사가 헛통과가 아님을 보인다', () => {
    const validate = contractValidator();

    expect(validate({ items: [{ code: 'X' }] })).toBe(false);
    expect(validate({})).toBe(false);
  });
});

describe('피처 012 — 출하 내역(W-04-12) 화면을 없애도 권한 코드는 남는다(R-6 · FR-024)', () => {
  it('D-11 W-04-12 는 메뉴 없는 「출하 취소(송신 전)」 권한으로 남는다 — 역할 저장값이 그대로 유효하다', () => {
    expect(PERMISSION_CODES.has('W-04-12')).toBe(true);
    expect(PERMISSIONS.find((permission) => permission.code === 'W-04-12')).toEqual({ code: 'W-04-12', name: '출하 취소(송신 전)', groupCode: '04' });
  });
});
