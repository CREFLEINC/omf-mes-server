import { ContractRegistry } from '../contract';
import { DERIVED_PERMISSIONS } from './derived-permissions';
import { MANUAL_PERMISSIONS } from './manual-permissions';
import { LOGIN_ONLY_OPERATIONS, OPERATION_PERMISSIONS } from './operation-permissions';
import { PERMISSION_CODES } from './permissions';

const MANUAL_LIMIT = 393;

describe('오퍼레이션 권한 매핑', () => {
  const registry = ContractRegistry.load();
  const entries = Object.entries(OPERATION_PERMISSIONS);

  it('⭐ 모든 오퍼레이션이 계약에 실재한다', () => {
    expect(entries.filter(([key]) => !registry.has(key)).map(([key]) => key)).toEqual([]);
  });

  it('⭐ 모든 권한 코드가 117 목록 안에 있다 — 없는 코드는 아무 효과가 없다', () => {
    const unknown = entries.flatMap(([key, permissions]) =>
      permissions.filter((code) => !PERMISSION_CODES.has(code)).map((code) => `${key} → ${code}`),
    );

    expect(unknown).toEqual([]);
  });

  it('빈 권한 목록이 없다 — 빈 배열은 「아무도 못 한다」가 되어 조용히 잠근다', () => {
    expect(entries.filter(([, permissions]) => permissions.length === 0)).toEqual([]);
  });

  it('⛔ 수동표가 도출표의 권한을 되풀이하지 않는다 — 도출이 이미 답을 준 자리다', () => {
    // 같은 «키»를 적는 것은 막지 않는다. 도출표는 요구서 §3 의 화면 «액션»만 담아
    // 「그 목록을 소유한 화면」이 빠지는 자리가 있다(`GET /app/users` 의 `W-CO-02`).
    // 막아야 하는 것은 같은 키에 같은 «권한»을 다시 적는 것 — 그건 순수한 중복이다.
    const repeated = Object.entries(MANUAL_PERMISSIONS).flatMap(([key, permissions]) =>
      permissions.filter((code) => (DERIVED_PERMISSIONS[key] ?? []).includes(code)),
    );

    expect(repeated).toEqual([]);
  });

  it('⛔ 손으로 적는 표가 더 늘지 않는다 — 새 오퍼레이션의 화면은 계약의 x-screens 에 적는다', () => {
    // 계약으로 옮길 때마다 이 수를 내린다.
    expect(Object.keys(MANUAL_PERMISSIONS).length).toBeLessThanOrEqual(MANUAL_LIMIT);
  });

  it('⭐ 두 표가 합집합으로 겹친다 — 덮어쓰기면 도출된 화면이 조용히 빠진다', () => {
    const shared = Object.keys(MANUAL_PERMISSIONS).filter((key) => key in DERIVED_PERMISSIONS);

    // 겹치는 키가 하나도 없으면 아래 루프가 아무것도 검사하지 않는다 — 헛통과를 막는다.
    expect(shared.length).toBeGreaterThan(0);
    for (const key of shared) {
      expect(OPERATION_PERMISSIONS[key]).toEqual(
        expect.arrayContaining([...DERIVED_PERMISSIONS[key], ...MANUAL_PERMISSIONS[key]]),
      );
    }
  });

  it('⛔ 로그인 전용 자리는 계약에 실재하고 권한표에 없다 — 있으면 다시 권한을 본다(omf-all-around#229)', () => {
    expect([...LOGIN_ONLY_OPERATIONS].filter((key) => !registry.has(key))).toEqual([]);
    expect([...LOGIN_ONLY_OPERATIONS].filter((key) => key in OPERATION_PERMISSIONS)).toEqual([]);
  });

  it('⭐ 계약이 403 을 선언한 자리가 «전건» 등록됐다 — 게이트가 완성됐다', () => {
    const declares403 = registry.keys().filter((key) => {
      const responses = (registry.get(key)?.operation as { responses?: Record<string, unknown> })
        .responses;
      return responses !== undefined && '403' in responses;
    });
    const missing = declares403.filter((key) => !(key in OPERATION_PERMISSIONS) && !LOGIN_ONLY_OPERATIONS.has(key));

    // 계약을 못 읽어 0건이면 아래가 헛통과한다.
    expect(declares403.length).toBeGreaterThan(500);
    // ⭐ 2026-09-09 — 미등록이 0 이 됐다. 옛 단언은 `covered.length >= 152` 하한이라 «되돌려도
    // 안 깨지는» 절이 됐다. 전건 일치로 조인다 — 새 오퍼레이션이 403 을 선언하면서 권한을
    // 안 등록하면 여기서 **이름째** 드러난다.
    // ⛔ 그 자리가 비면 `permission.guard.ts:48` 이 «런타임에» Error 를 던진다(공유계약 F-6).
    //    던짐 자체는 `permission.guard.spec.ts` 가 단위로 잡는다 — e2e 로는 더 이상 못 만든다.
    expect(missing).toEqual([]);
  });

  /**
   * ⭐ 계약이 «이름 적은» 호출 셸이 빠지면 그 화면 담당자가 조용히 403 을 받는다. 도출표는
   * 요구서 §3 에서 나오므로 계약 description 만 아는 셸은 잡히지 않는다 — 통보 181·189 가
   * 그 사고 둘이다. 수동표에 넣어도 «아무것도 그것을 지키지 않아» 지우면 그대로 사라진다.
   */
  it('⛔ 결재함 목록에 계약이 이름 적은 호출 셸이 전부 있다 — 통보 189', () => {
    // `assignedToMe` 「승인 화면은 관리웹뿐이라(W-CO-09)」 — 품질 승인 처리(W-03-09)는 없앴다(#352).
    expect(OPERATION_PERMISSIONS['GET /app/approval-requests']).toEqual(expect.arrayContaining(['W-CO-09']));
  });

  // 품질 승인 처리(W-03-09)를 없애며 승인·반려는 결재함(W-CO-09)으로 옮겼다(omf-all-around#352) — 빠지면 아무도 승인하지 못한다.
  it('⛔ 결재 승인·반려는 결재함 권한으로 한다 — 없앤 W-03-09 가 남지 않는다', () => {
    for (const action of ['approve', 'reject']) {
      expect(OPERATION_PERMISSIONS[`POST /app/approval-requests/{approvalRequestId}:${action}`]).toEqual(['W-CO-09']);
    }
    expect(Object.values(OPERATION_PERMISSIONS).some((screens) => screens.includes('W-03-09'))).toBe(false);
  });

  /**
   * ⛔ 위 189 와 «같은 사고»의 나머지 반쪽이다. `W-03-10` 은 DR-008 로 2026-08-13 «신설»돼 도출
   * 원천(요구서 §3)보다 새것이라 한 줄도 안 도출됐다. ⭐ 아래 넷 중 **조회 셋은 계약이 403 을
   * 선언하지 않아 `permission.guard.ts:40` 이 아예 보지 않는다** — 즉 **e2e 로는 영영 반증되지
   * 않는다.** 그 세 줄을 지켜 주는 것이 이 단언 하나뿐이다(PR #457 리뷰 Major-1).
   */
  it('⛔ 처분 판정 처리(W-03-10)가 계약이 이름 적은 네 자리에 전부 있다 — 통보 181', () => {
    for (const key of [
      'POST /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances',
      'GET /quality/nonconformances/{nonconformanceId}',
    ]) {
      expect(OPERATION_PERMISSIONS[key]).toContain('W-03-10');
    }
  });

  // 처분을 IQC·OQC 판정 화면의 처분 상자로 옮겼다(omf-all-around#354) — 두 화면 권한만 가진 검사자도 처분한다.
  it('⛔ 처분 상자의 조회·판정·특채·재작업 발행을 IQC(W-01-01)·OQC(W-04-03) 권한으로도 한다 — #354', () => {
    for (const key of [
      'POST /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances',
      'GET /quality/nonconformances/{nonconformanceId}',
      'POST /quality/nonconformances/{nonconformanceId}:issue-rework-work-order',
      'POST /quality/concessions',
    ]) {
      expect(OPERATION_PERMISSIONS[key]).toEqual(expect.arrayContaining(['W-01-01', 'W-03-10', 'W-04-03']));
    }
  });

  it('⛔ 발행 POST에 검사성적서 호출 셸이 있다 — I-27 R11', () => {
    expect(OPERATION_PERMISSIONS['POST /app/document-issues']).toEqual(
      expect.arrayContaining(['W-04-03']),
    );
  });

  // `:per-line` 은 입하 등록과 같은 권한이다 — PDA(M-01-01)와 웹 입하 등록(W-01-03) 둘 다(장부 P-117).
  it('⛔ 입하 등록·줄마다 입하에 PDA 와 웹 입하 등록 화면이 함께 있다 — 장부 P-117', () => {
    expect(OPERATION_PERMISSIONS['POST /logistics/inbound-receipts']).toEqual(['M-01-01', 'W-01-03']);
    expect(OPERATION_PERMISSIONS['POST /logistics/inbound-receipts:per-line']).toEqual(['M-01-01', 'W-01-03']);
  });

  // P-06-01(창고 적재 위치 라벨 발행)은 설계 밖 화면이라 도출표가 영영 주지 않는다 — 장부 P-28.
  it('⛔ 발행 POST에 창고 적재 위치 라벨 발행 화면이 있다 — 장부 P-28', () => {
    expect(OPERATION_PERMISSIONS['POST /app/document-issues']).toContain('P-06-01');
  });

  // W-03-11(PQC 검사 등록·조회)은 설계 밖 관리웹 화면이다 — 장부 P-51. 도출된 화면이 빠지지 않아야 한다.
  it('⛔ 검사 결과 저장에 관리웹 PQC 화면이 도출된 화면들과 함께 있다 — 장부 P-51', () => {
    expect(OPERATION_PERMISSIONS['POST /quality/inspection-results']).toEqual(
      expect.arrayContaining(['W-01-01', 'W-04-03', 'W-03-11']),
    );
  });

  // PQC 검사 등록·조회(W-03-11)도 검사 의뢰에 파일을 붙여 확정한다 — omf-all-around#493.
  it('⛔ 첨부 올리기에 IQC·OQC 와 함께 PQC 화면이 있다 — #493', () => {
    expect(OPERATION_PERMISSIONS['POST /app/attachments']).toEqual(
      expect.arrayContaining(['W-01-01', 'W-04-03', 'W-03-11']),
    );
  });

  // W-06-16~23(ERP 데이터 조회 8)은 IA 밖에서 생긴 관리웹 화면이다 — 장부 P-71. 그 화면이 부르는 조회는 계약에
  // 403 이 없어 지금은 게이트가 보지 않는다. 사본이 403 을 붙이면 여기가 빨개진다 — 그때 W-06-16~23 만 가진 역할을
  // 지키는 것은 아래 시험(도출표가 이미 그 화면을 싣는다)이다.
  it('⛔ ERP 데이터 조회 화면 여덟이 부르는 조회는 계약에 403 이 없다 — 장부 P-71', () => {
    const reads = [
      'GET /mdm/code-groups',
      'GET /mdm/code-values',
      'GET /mdm/workers',
      'GET /mdm/workers/{workerId}',
      'GET /mdm/items',
      'GET /mdm/items/{itemId}',
      'GET /mdm/partners',
      'GET /mdm/partners/{partnerId}',
      'GET /mdm/partners/{partnerId}/roles',
      'GET /mdm/plants',
      'GET /mdm/business-units',
      'GET /mdm/uoms',
      'GET /planning/boms',
      'GET /planning/boms/{bomId}/components',
      'GET /logistics/purchase-orders',
      'GET /logistics/purchase-orders/{purchaseOrderId}',
      'GET /logistics/sales-orders',
      'GET /logistics/sales-orders/{salesOrderId}',
      'GET /planning/production-orders',
      'GET /planning/production-orders/{productionOrderId}',
    ];
    // 오타 난 키는 403 이 «없어» 보인다 — 헛통과를 막는다.
    expect(reads.filter((key) => !registry.has(key))).toEqual([]);

    const gated = reads.filter((key) => {
      const responses = (registry.get(key)?.operation as { responses?: Record<string, unknown> })
        .responses;
      return responses !== undefined && '403' in responses;
    });
    expect(gated).toEqual([]);
  });

  // 요구서 §3-15~§3-22(설계 omf-mes#666)가 화면마다 부르는 조회를 적었고, 도출표가 그것을 옮겼다. 이 화면 코드만
  // 가진 역할이 자기 화면의 조회를 «하나라도» 못 부르면 그 탭이 빈 표나 이름 없는 코드로 선다.
  it('⛔ ERP 데이터 조회 화면 여덟이 자기가 부르는 조회에 실려 있다 — 장부 P-71', () => {
    const readsByScreen: Record<string, string[]> = {
      'W-06-16': ['GET /mdm/workers', 'GET /mdm/workers/{workerId}'],
      'W-06-17': ['GET /mdm/items', 'GET /mdm/items/{itemId}', 'GET /mdm/code-values', 'GET /mdm/uoms'],
      'W-06-18': [
        'GET /planning/boms',
        'GET /planning/boms/{bomId}/components',
        'GET /mdm/items',
        'GET /mdm/items/{itemId}',
        'GET /mdm/code-values',
        'GET /mdm/uoms',
      ],
      'W-06-19': [
        'GET /mdm/partners',
        'GET /mdm/partners/{partnerId}',
        'GET /mdm/partners/{partnerId}/roles',
      ],
      'W-06-20': ['GET /mdm/code-groups', 'GET /mdm/code-values'],
      'W-06-21': [
        'GET /logistics/purchase-orders',
        'GET /logistics/purchase-orders/{purchaseOrderId}',
        'GET /mdm/partners',
        'GET /mdm/plants',
        'GET /mdm/uoms',
        'GET /mdm/items/{itemId}',
        'GET /mdm/code-values',
      ],
      'W-06-22': [
        'GET /logistics/sales-orders',
        'GET /logistics/sales-orders/{salesOrderId}',
        'GET /mdm/partners',
        'GET /mdm/uoms',
        'GET /mdm/items/{itemId}',
        'GET /mdm/code-values',
      ],
      'W-06-23': [
        'GET /planning/production-orders',
        'GET /planning/production-orders/{productionOrderId}',
        'GET /mdm/items',
        'GET /mdm/items/{itemId}',
        'GET /mdm/business-units',
        'GET /mdm/plants',
        'GET /mdm/uoms',
        'GET /mdm/code-values',
      ],
    };

    const missing = Object.entries(readsByScreen).flatMap(([screen, keys]) =>
      keys
        .filter((key) => !(OPERATION_PERMISSIONS[key] ?? []).includes(screen))
        .map((key) => `${screen} → ${key}`),
    );
    expect(missing).toEqual([]);
  });

  it('⛔ 실사 치환은 PDA(M-01-11)와 현황 관리(W-01-07), 마감은 현황 관리 — I-15 통보 274·275 · omf-all-around#393', () => {
    expect(OPERATION_PERMISSIONS['PUT /inventory/counts/{inventoryCountId}/lines']).toEqual([
      'M-01-11',
      'W-01-07',
    ]);
    expect(OPERATION_PERMISSIONS['POST /inventory/counts/{inventoryCountId}:close']).toEqual([
      'W-01-07',
    ]);
  });

  it('⛔ 배포 화면(W-02-04)이 다시 읽는 유효성·상세를 부를 수 있다 — PLAN-WO-01 W6', () => {
    for (const key of [
      'GET /production/work-orders/{workOrderId}/validation',
      'GET /production/work-orders/{workOrderId}',
    ]) {
      // 도출된 화면이 빠지면 안 된다 — 합집합이어야 한다.
      expect(OPERATION_PERMISSIONS[key]).toEqual(expect.arrayContaining([...DERIVED_PERMISSIONS[key], 'W-02-04']));
    }
  });
});

describe('피처 012 — 출하 취소·확정 권한(R-6 · D-11 · FR-024)', () => {
  it('US5-5·D-11 취소 요청·실행은 W-04-12, 미확정 확정은 W-04-05·W-04-12 그대로 — W-04-02 만으로는 열리지 않는다', () => {
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:request-cancel']).toEqual(['W-04-12']);
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:cancel']).toEqual(['W-04-12']);
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:confirm']).toEqual(expect.arrayContaining(['W-04-05', 'W-04-12']));
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:confirm']).not.toContain('W-04-02');
  });

  it('D-11·T064 W-04-02 「출하」 칸이 부르는 조회 넷은 W-04-02·W-04-12 근거를 함께 갖는다', () => {
    for (const key of ['GET /logistics/shipment-requests', 'GET /logistics/shipment-requests/{shipmentRequestId}', 'GET /logistics/shipments', 'GET /logistics/shipments/{shipmentId}']) {
      expect(DERIVED_PERMISSIONS[key]).toEqual(expect.arrayContaining(['W-04-02', 'W-04-12']));
    }
  });
});
