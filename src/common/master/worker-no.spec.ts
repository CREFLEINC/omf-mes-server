import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ContractException, ErrorItem } from '../errors';
import { assertWorkerNoExists, assertWorkerNoPresent, resolveWorkerId } from './worker-no';

/**
 * ⭐ `X-Worker-No` 판정의 **불변식 표**다. 셋을 잠근다.
 *
 * ⑴ **사본이 다시 자라지 않는다.** 이 판정은 **열여덟 벌**로 번졌었다 — `assertWorkerNo` 열하나 ·
 *    `resolveWorker` 넷 · `assertWorker`/`assertDowntimeWorker` 둘 · 인라인 하나. 번진 이유는
 *    「계약 검증 가드가 헤더를 안 본다」(`contract-validator.ts:96`)라 판정이 서비스마다 생겼고,
 *    **아무것도 그 사실을 재지 않았기** 때문이다. 사본은 갈렸다 — 같은 물류 도메인 안에서 적치는
 *    「없는 사번」을 400 으로 막고 피킹은 「⛔ 조회하지 않는다」라 적어 통과시켰다.
 *
 * ⑵ **어느 호출부가 어느 갈래인지가 «표»로 선다.** 갈래 셋은 의도지만, 그 의도가 열여덟 자리에
 *    흩어져 있으면 다음 사람이 아무 쪽이나 베낀다.
 *
 * ⑶ **아직 안 모은 자리를 «수»로 붙잡는다** — 파싱 층 일곱 · `mdm.worker` 직접 읽기 열.
 *    늘면 빨개진다.
 *
 * ⛔ **이 spec 이 빨개졌을 때 표를 코드에 맞춰 고치는 것은 «답»이 아니다.** 갈래를 바꿨다면
 *    그게 맞는지 먼저 판단해라 — 「실재까지 본다」를 「형식만」으로 낮추면 없는 사번이 저장된다.
 *
 * 선례 — `family-conflict-code.spec.ts`(계약 × 컨트롤러 대조) · `contract-coverage.spec.ts`.
 */

const SRC = join(__dirname, '../..');
const CONTRACTS = join(SRC, '../contracts');
const SHARED = 'common/master/worker-no.ts';

/**
 * ⛔⛔ **이 갈림은 «원칙»이 아니라 «내력»이다.** 판정이 열다섯 벌로 흩어져 있던 동안 슬라이스마다
 * 따로 쓰였고, 한 벌로 모을 때 **행동을 보존했다**(#337 · #575). 그래서 「어느 쪽이 옳은가」의
 * 답이 코드 어디에도 없다.
 *
 * ⚠ **그런데 갈림에 실질 영향이 있다** — 오프라인 큐가 마스터에 없는 사번으로 재전송하면
 * 실재 쪽은 400 `INVALID` 로 **영영 막히고** 형식 쪽은 그대로 통과한다. 같은 헤더, 다른 운명이다.
 * ⇒ **설계 판정 대기**(통보 예정 · #338). 그 답이 오면 한쪽으로 모은다.
 *
 * ⭐ **그때까지 새 자리를 넣는 규칙 — 「형제를 따른다」**: 같은 도메인의 같은 종류 쓰기가 쓰는
 * 갈래를 쓴다. `recycle-entry` 를 실재 쪽에 넣은 근거가 그것이다(재고를 늘리는 물류 쓰기
 * `putaway-complete`·`transfer-arrive`·`stock-transfer` 가 전부 실재까지 본다 · #576 리뷰 m-1).
 * ⛔ **「사번 칸이 있나」로 고르지 마라** — 실재 쪽의 `stock_transfer`·`recycle_entry` 는
 * worker 칸이 **0개**다. 그 기준은 이미 표와 안 맞는다.
 */

/** **형식만 본다** — `mdm.worker` 를 조회하지 않는다. */
const PRESENCE_ONLY = [
  'logistics/picking/picking-pick.service.ts',
  // 소포장 빼기(사용자 결정 2026-12-21) — `:pick` 과 같은 PDA 쓰기라 같은 판정이다.
  'logistics/picking/picking-unpick-lots.service.ts',
  'logistics/shopfloor-receipt/shopfloor-receipt.service.ts',
  // 반납(피처 019)은 단말 범위(`terminal-material-return-scope.ts`)가 작업자를 찾아 심는다 — 서비스가 사번을 따로 보지 않는다.
  'trace/lot/lot-complete.service.ts',
];

/** **실재까지 본다** — 형식 + `mdm.worker` 조회 한 번. 고르는 근거는 위 주석에 있다. */
const EXISTENCE_CHECKED = [
  'logistics/putaway/putaway-complete.service.ts',
  'logistics/recycle-entry/recycle-entry.service.ts',
  'logistics/stock-transfer/stock-transfer.service.ts',
  'logistics/stock-transfer/transfer-arrive.service.ts',
  'maintenance/downtime/downtime-close.service.ts',
  'maintenance/downtime/downtime-create.service.ts',
  'production/precheck-decision/precheck-decision.service.ts',
  'production/repair-execution/repair-execution-return.service.ts',
  'production/repair-execution/repair-execution.service.ts',
  'trace/serial-number/serial-number-create.service.ts',
];

/** ⭐ **`worker_id` 를 FK 로 저장한다** — 마스터 행을 실제로 꺼내 쓰는 자리. */
const ID_RESOLVED = [
  'app/document-issue/document-issue-report.service.ts',
  'maintenance/tool-usage/tool-usage-create.service.ts',
  // 투입 취소(omf-all-around#479) — 형제인 투입 등록과 같은 갈래다.
  'production/material-consumption/material-consumption-cancel.service.ts',
  'production/material-consumption/material-consumption.service.ts',
  // POP 퍼지 기록·취소(사용자 결정 2026-12-11) — 투입과 같은 갈래다.
  'production/material-purge/material-purge.service.ts',
  // POP 실적 정정의 수행자 — 단말 감사에 남는다.
  'production/production-result/production-result-correct.service.ts',
  'production/production-result/production-result.service.ts',
  // POP 마감의 주체 작업자(P-108).
  'production/work-order/work-order-close.service.ts',
  // LOT 크기를 바꾼 작업자가 감사 기록에 남는다(사용자 결정 2026-12-29) — 실적 등록과 같은 갈래.
  'production/work-order/work-order-lot-resize.service.ts',
  // 작업 시작 취소(omf-all-around#484) — 함께 취소하는 투입의 취소 기록에 작업자를 적는다. 투입 취소와 같은 갈래.
  'production/work-session/work-session-cancel-start.service.ts',
  // 세션 사건(종료 · 중단·재개)을 한 작업자가 사건에 남는다(`performed_worker_id` · 사용자 결정 2026-12-09).
  'production/work-session/work-session-end.service.ts',
  'production/work-session/work-session-event.service.ts',
  // 금형을 확인한 작업자가 세션에 남는다(`mold_confirmed_worker_id` · 사용자 결정 2026-12-26).
  'production/work-session/work-session-mold-confirm.service.ts',
  // 작업을 시작한 사람이 세션의 주작업자 행이 된다(P-88).
  'production/work-session/work-session.service.ts',
];

/**
 * ⛔ **여기 셋만 이 판정을 «자기 손으로 이름 붙여» 해도 된다.** `requiredWorkerNo` 둘은 헤더 파싱
 * 층이고, `document-issue-write.resolveWorker` 는 `WorkerNoOptional` 자리라 **부재가 400 이
 * 아니라 `null`** 이다(계약이 다르다).
 */
const OWN_JUDGMENT_ALLOWED = [
  'app/document-issue/document-issue-report-context.ts',
  'app/document-issue/document-issue-write.service.ts',
  'trace/serial-number/serial-number-write-context.ts',
];

/**
 * ⚠ **헤더 파싱 층 — 「사번 50자 초과」를 재는 자리 일곱.** 서비스 층이 아니라 컨텍스트 층이라
 * 이번에 안 모았다(#337 §12-1).
 *
 * ⛔ **그런데 이미 갈렸다** — 여섯은 `RANGE`, `breakdown-write-context.ts` **하나만 `INVALID`** 다.
 * 어느 쪽이 옳은지는 계약에 없다(`WorkerNo` 는 `maxLength: 50` 만 적는다) ⇒ **설계 판정 대기**이고
 * `test/maintenance-breakdown.e2e-spec.ts:567` 이 지금 그 이탈을 «굳혀» 놓았다. 통보로 낸다.
 * ⛔ 이 표를 「고쳐서 초록으로」 만들지 마라 — 갈림 자체를 세는 것이 이 단언의 일이다.
 */
const HEADER_LENGTH_JUDGES: Record<string, 'RANGE' | 'INVALID'> = {
  'app/document-issue/document-issue-report-context.ts': 'RANGE',
  'app/document-issue/document-issue-write-context.ts': 'RANGE',
  'maintenance/breakdown/breakdown-write-context.ts': 'INVALID',
  'maintenance/downtime/downtime-write-context.ts': 'RANGE',
  'maintenance/inspection/inspection-write-context.ts': 'RANGE',
  'maintenance/tool-usage/tool-usage-write-context.ts': 'RANGE',
  'trace/serial-number/serial-number-write-context.ts': 'RANGE',
};

/**
 * ⚠ **`mdm.worker` 를 직접 읽는 자리 전건.** 위 표들은 «공용 함수를 부르는» 자리만 잡는다 —
 * 조회를 본문에 인라인하면 그 그물을 지나간다.
 *
 * 넷은 **사번 판정이 아니다**: `mdm/organization/*` 둘(마스터 CRUD·참조 수) ·
 * `work-session-worker.service.ts` 와 `work-session.service.ts`(둘 다 본문 `workerIds` 를 세는
 * «명단» 축이지 헤더 축이 아니다 — 후자는 헤더 축으로 `assertWorkerNoExists` 도 따로 부른다).
 * (`receipt-posting.ts` 는 적치 담당자를 두지 않게 되어 빠졌다 — omf-all-around#26.)
 *
 * 나머지 다섯은 **안 모은 것**이고 사유가 자리마다 다르다:
 * `document-issue-write`·`inventory-count-update`(`WorkerNoOptional` — 부재가 `null` 이다) ·
 * `breakdown-create`(다른 마스터와 한 `Promise.all`) ·
 * `inspection-write`(오류를 `errors[]` 에 **누적**해 한 봉투로 던진다 — 즉시 던지는 공용 함수로
 * 바꾸면 다중 오류 봉투가 깨진다) ·
 * `inspection-result-write-rules`(`WorkerNoOptional` + **계정 폴백**까지 있어 갈래가 셋과 다르다 —
 * 부재가 곧 오류가 아니라 계정에서 검사자를 푼다).
 */
const WORKER_TABLE_READERS = [
  // 관리웹 계정 ↔ 작업자 연결(omf-all-around#104 · P-38) — 활성·중복 연결을 확인한다. 사번 헤더 판정이 아니다.
  'app/access/user-worker-link.service.ts',
  // 발급 기록에 남길 현장 작업자를 찾는다.
  'app/document-issue/document-issue-write.service.ts',
  // 단말 경계의 사번/ID 판정. 활성·공장 검사는 각각의 정확한 오퍼레이션 범위에 묶인다.
  'app/terminal-access/terminal-app-write-scope.ts',
  'audit/terminal-worker-audit.ts',
  SHARED,
  // 인계 알림 「적치 대기」의 처리자 이름(피처 009) — 이미 판정된 작업자 id 로 이름만 읽는다. 사번 판정이 아니다.
  'core/lot/putaway-pending-handover.ts',
  // ERP 사원 수신 — 원본 행의 사번으로 작업자를 만들고 고친다. 사번 헤더 판정이 아니다.
  'integration/erp/apply/employee.apply.ts',
  // 추적 시스템 연동의 시스템 작업자(사용자 2026-11-16) — 고정 사번으로 찾는다. 사번 헤더 판정이 아니다.
  'integration/tracking-system/tracking-production.ts',
  'inventory/count/inventory-count-update.service.ts',
  'inventory/terminal-access/terminal-inventory-scope.ts',
  // 등록해 둔 출고를 PDA 에서 확정한 작업자 이름 — 저장된 id 로 이름만 읽는다(사용자 결정 2026-12-25). 사번 헤더 판정이 아니다.
  'logistics/goods-issue/goods-issue-summary.ts',
  // 인계 알림의 처리자 이름 — 이미 판정된 작업자 id 로 이름만 읽는다(omf-all-around#190). 사번 판정이 아니다.
  'logistics/logistics-handover.ts',
  // 요청 이력의 한 사람 이름 — PDA 에서 한 일은 작업자 id 로 남아 이름만 읽는다. 사번 헤더 판정이 아니다.
  'logistics/material-issue-request/material-issue-request-edit.service.ts',
  // 통째 지시서 출고 완료 기록의 작업자 이름(피처 021 R-8) — 읽기만, 저장된 id 로.
  'logistics/picking/whole-lot/completion-record.ts',
  // PDA 적치 기록 「내 기록」(피처 011) — 읽기라 단말 범위가 사번을 심지 않는다. 이 공장 재직 작업자만 받고 없으면 계약대로
  // 400 INVALID(부재 포함 — 공용 함수는 부재를 REQUIRED 로 내고 공장을 보지 않는다).
  'logistics/putaway-record/putaway-record.service.ts',
  // 생산창고 입고를 PDA 로 등록한 작업자 이름 — 감사 기록에 남은 작업자 id 로 이름만 읽는다. 사번 헤더 판정이 아니다.
  'logistics/shopfloor-receipt/shopfloor-receipt-view.ts',
  'logistics/terminal-access/terminal-logistics-scope.ts',
  // 자재 관리 LOT 발행·폐기(POP · 피처 005) — 단말 작업자를 사번으로 찾는다.
  'logistics/terminal-access/terminal-material-lot-scope.ts',
  // 첨부는 같은 트랜잭션에서 작업자를 재확인하고, LOT 완료는 감사 기록이 재확인한다.
  'maintenance/breakdown/breakdown-attachment.service.ts',
  'maintenance/breakdown/breakdown-create.service.ts',
  'maintenance/inspection/inspection-write.service.ts',
  'maintenance/terminal-access/terminal-maintenance-scope.ts',
  'mdm/organization/worker.service.ts',
  // 계획 제안 확정의 보완 작업자 — 공장·활성만 본다. 사번 헤더 판정이 아니다.
  'planning/plan-proposal/proposal-confirm-check.ts',
  // 퍼지 기록의 작업자 사번·이름 — 이미 판정된 작업자 id 로 읽는다. 사번 헤더 판정이 아니다.
  'production/material-purge/material-purge-view.ts',
  // 반납 입고(POP·PDA · 피처 019) — 단말 작업자를 사번으로 찾는다.
  'production/terminal-access/terminal-material-return-scope.ts',
  'production/terminal-access/terminal-mobile-production-scope.ts',
  'production/terminal-access/terminal-production-scope.ts',
  // 소모 조정 기록의 등록 작업자 이름(피처 020) — 이미 판정된 작업자 id 로 이름만 읽는다. 사번 헤더 판정이 아니다.
  'production/work-order/close-adjustment/close-adjustment-view.ts',
  // 4M 작업자 추천(P-68) — 후보의 공장·활성만 본다. 사번 헤더 판정이 아니다.
  'production/work-order/crew-recommendation.ts',
  // 생산 알림의 실행한 사람 이름(omf-all-around#160 · P-93) — 이름만 읽는다. 사번 헤더 판정이 아니다.
  'production/work-order/work-order-notice.ts',
  'production/work-session/work-session-worker.service.ts',
  'production/work-session/work-session.service.ts',
  // 불량 기록의 귀속 작업자 — 계정에 연결된 작업자(omf-all-around#106 · P-42). 사번 헤더 판정이 아니다.
  'quality/defect/defect-record-write.service.ts',
  // 검사표 NG 블록의 수리·재검 담당 — 본문 사번을 작업자로 푼다(#89 · P-102). 사번 헤더 판정이 아니다.
  'quality/inspection-sheet/inspection-sheet-entry.service.ts',
  'quality/inspection/inspection-result-write-rules.ts',
  'quality/terminal-access/terminal-inspection-sheet-scope.ts',
  'quality/terminal-access/terminal-quality-write-scope.ts',
  'trace/lot/lot-complete.service.ts',
  'trace/serial-number/serial-number-write-context.ts',
  'trace/terminal-access/terminal-lot-write-scope.ts',
];

interface Source {
  path: string;
  text: string;
}

let cache: Source[] | undefined;
function sources(): Source[] {
  cache ??= readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
    .map((name) => name.split(/[\\/]/).join('/'))
    .sort()
    .map((path) => ({ path, text: readFileSync(join(SRC, path), 'utf8') }));
  return cache;
}

/** 주석을 지운다 — 꼬리 주석 속 호출이 가짜 호출부가 되면 거짓 경보다(리뷰 #575 n-2). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/**
 * ⭐ **이름이 아니라 «import 지정자»로 찾는다.** `import { assertWorkerNoExists as verifyWorker }`
 * 한 줄이면 이름 검색은 통째로 빗나간다 — 리뷰 #575 가 그 변이로 이 표를 뚫었다(M-D ⓐ).
 * 그래서 `common/master` 에서 온 지정자를 «별칭까지» 풀어 그 로컬 이름의 호출을 센다.
 */
function callers(exported: string): string[] {
  const found: string[] = [];
  for (const { path, text } of sources()) {
    if (path === SHARED) continue;
    const body = stripComments(text);
    const locals = [...body.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"][^'"]*common\/master['"]/g)]
      .flatMap((match) => match[1].split(','))
      .map((piece) => piece.trim().split(/\s+as\s+/))
      .filter(([original]) => original === exported)
      .map(([original, alias]) => alias ?? original);

    if (locals.some((local) => new RegExp(`\\b${local}\\s*\\(`).test(body.replace(/import\s*\{[^}]*\}[^\n]*/g, ' '))))
      found.push(path);
  }
  return found;
}

describe('X-Worker-No 판정 — 한 벌로 모은 자리', () => {
  it('⛔ 사본이 없다 — 이 판정에 이름을 붙인 «정의»는 `worker-no.ts` 밖에 셋뿐이다', () => {
    // ⭐ `function`·클래스 메서드·**화살표 상수** 셋을 다 본다 — 화살표 꼴이 빠져 있었다(리뷰 #575 M-D ⓑ).
    // ⛔ «선언 키워드»를 요구한다. 안 그러면 `await assertWorkerNoExists(...)` 호출부까지 정의로 센다.
    const name = '(?:assertWorkerNo|assertWorker|resolveWorker|requiredWorkerNo)[A-Za-z]*';
    const definition = new RegExp(
      [
        `(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`, // 함수 선언
        `(?:export\\s+)?(?:const|let|var)\\s+${name}\\s*=`, //            화살표 상수
        `(?:private|public|protected|async)\\s+(?:async\\s+)?${name}\\s*\\(`, // 클래스 메서드
      ].join('|'),
    );
    const defined = sources()
      .filter(({ path }) => path !== SHARED)
      .filter(({ text }) => definition.test(stripComments(text)))
      .map(({ path }) => path);

    // ⛔ 새 사본을 만들면 여기가 «파일 이름째» 빨개진다. 목록에 더하지 말고 `worker-no.ts` 를 불러라.
    expect(defined).toEqual(OWN_JUDGMENT_ALLOWED);
  });

  it('⭐ 세 갈래의 호출부가 표와 같다 — 갈래를 조용히 바꾸면 빨개진다', () => {
    expect(callers('assertWorkerNoPresent')).toEqual(PRESENCE_ONLY);
    expect(callers('assertWorkerNoExists')).toEqual(EXISTENCE_CHECKED);
    expect(callers('resolveWorkerId')).toEqual(ID_RESOLVED);
  });

  it('⛔ 한 파일이 두 갈래를 함께 쓰지 않는다 — 같은 헤더가 한 화면에서 갈린다', () => {
    const all = [...PRESENCE_ONLY, ...EXISTENCE_CHECKED, ...ID_RESOLVED];

    expect(all).toHaveLength(new Set(all).size);
  });

  it('⚠ `mdm.worker` 직접 조회 목록은 검토한 단말 범위·감사·도메인 자리와 같다', () => {
    // ⭐ `count|findUnique|findFirst|findMany` 넷만 보면 `findUniqueOrThrow`·`aggregate` 가
    //    지나간다(리뷰 #575 M-C ⑷ 변이 X7). 메서드 이름을 안 가린다.
    const readers = sources()
      .filter(({ text }) => /\.worker\.[A-Za-z]+\(/.test(stripComments(text)))
      .map(({ path }) => path);

    expect(readers).toEqual(WORKER_TABLE_READERS);
  });

  it('⛔ 헤더 길이 판정이 일곱 자리에 남아 있고, 그중 하나가 «갈려» 있다 — 설계 판정 대기', () => {
    const judges: Record<string, string> = {};
    for (const { path, text } of sources()) {
      const body = stripComments(text);
      const at = body.search(/\.length\s*>\s*50/);
      if (at < 0 || !body.toLowerCase().includes('x-worker-no')) continue;
      judges[path] = /ERROR_CODE\.(\w+)/.exec(body.slice(at, at + 400))?.[1] ?? '?';
    }

    expect(judges).toEqual(HEADER_LENGTH_JUDGES);
    // ⛔ 여섯 대 하나. 이 «비대칭»이 통보의 내용이다 — 초록으로 만들려고 코드를 고치지 마라.
    expect(Object.values(judges).filter((code) => code === 'INVALID')).toHaveLength(1);
  });

  it('⭐ 계약이 이 헤더를 «필수»로 건 오퍼레이션은 40 이다 — 늘면 갈래를 정해야 한다', () => {
    let required = 0;
    for (const file of readdirSync(CONTRACTS).filter((name) => name.endsWith('.json'))) {
      const document = JSON.parse(readFileSync(join(CONTRACTS, file), 'utf8')) as {
        paths: Record<string, Record<string, { parameters?: { $ref?: string }[] }>>;
      };
      for (const item of Object.values(document.paths)) {
        for (const operation of Object.values(item)) {
          if ((operation.parameters ?? []).some((p) => p.$ref?.endsWith('/WorkerNo'))) required += 1;
        }
      }
    }

    // ⛔ 이 숫자가 늘었는데 위 세 표가 그대로면, 새 오퍼레이션이 판정을 «안 하고» 있다는 뜻이다.
    // SHIP-UNIT-01 출하 단위 쓰기 셋(생성·상자 넣기·마감 · 장부 P-24): 37 → 40.
    // 판정은 `logisticsWriteActorOf` 가 한다 — 위 표들이 그 자리를 이미 덮는다.
    // 줄마다 입하 한 건(장부 P-117) — 입하 등록과 같은 판정(`logisticsWriteActorOf`): 40 → 41.
    // 줄마다 입하(장부 P-117)를 WorkerNoOptional 로 — 관리웹도 부른다(입고·출고와 같은 갈래): 41 → 40.
    // 출하 완료 `:complete`(피처 010 · POP 전용) — 판정은 `logisticsWriteActorOf`(단말 물류 범위가 사번을 푼다): 40 → 41.
    // 생산 LOT 분리(피처 013 · POP 전용) — 판정은 `splitActorOf`(단말 물류 범위가 사번을 푼다): 41 → 42.
    // PDA 분리 확인 :confirm(피처 013 · MOBILE 전용) — 판정은 `splitActorOf`: 42 → 43.
    // 긴급 IQC 생략 요청 `:request-iqc-skip` 을 없앴다(omf-all-around#353): 43 → 42.
    // 생산창고 출고 :pick-lot·:unpick-lot(피처 021 · MOBILE 전용) — 판정은 `logisticsWriteActorOf`: 42 → 44.
    // POP 실적 정정 `:correct`(실적 정정 POP 전환 · 사용자 2026-12-02) — 판정은 `resolveWorkerId`: 45 → 46.
    // 출하 단위 쓰기 셋(생성·상자 넣기·마감)을 뺐다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03): 46 → 43.
    // 취급 단위 쓰기 셋(생성·:pack·구성 정정)을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 43 → 40.
    // 배분 포장 PUT 을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 40 → 39.
    // 자재 투입 취소 `:cancel`(omf-all-around#479) — 판정은 등록과 같은 `resolveWorkerId`: 39 → 40.
    // 작업 시작 취소 `:cancel-start`(omf-all-around#484) — 함께 취소하는 자재 투입의 취소 기록에 `resolveWorkerId`: 40 → 41.
    // 퍼지 기록·취소(사용자 결정 2026-12-11) — 판정은 투입과 같은 `resolveWorkerId`: 41 → 43.
    // 생산 창고 OQC 판정 저장(POP 전용 · 사용자 결정 2026-12-16) — 판정은 단말 품질 쓰기 범위(`terminal-quality-write-scope`)가 한다: 43 → 44.
    // POP 실적 취소 `:cancel`(사용자 결정 2026-12-21) — 판정은 정정과 같은 `resolveWorkerId`: 44 → 45.
    // PDA 피킹 봉지 빼기 `:unpick-lots`(사용자 결정 2026-12-21) — 판정은 `:pick` 과 같은 `logisticsWriteActorOf`: 45 → 46.
    // PDA 자재 피킹 출고 취소 `:cancel`(사용자 결정 2026-12-25) — 판정은 `:pick` 과 같은 `logisticsWriteActorOf`: 46 → 47.
    // 생산 창고 OQC 판정 취소 `:cancel`(사용자 결정 2026-12-25) — 판정은 저장과 같은 단말 품질 쓰기 범위: 47 → 48.
    // 창고 간 이동 등록 · 도착 확정을 WorkerNoOptional 로 — 관리웹이 공장간 반송을 등록한다(사용자 결정 2026-12-25): 48 → 46.
    // 창고 PDA 보류 등록 취소 `:cancel`(사용자 결정 2026-12-25) — 판정은 보류 등록과 같은 단말 품질 쓰기 범위: 46 → 47.
    // 반품 · 폐기 PDA 반출 확정 `:scan-post`(사용자 결정 2026-12-25) — 판정은 `:pick` 과 같은 `logisticsWriteActorOf`: 47 → 48.
    // PDA 재고 이동 반출 취소 `:cancel`(사용자 결정 2026-12-25) — 판정은 `:pick` 과 같은 `logisticsWriteActorOf`: 48 → 49.
    // 금형 확인 `:confirm-mold`(사용자 결정 2026-12-26) — 판정은 세션 사건과 같은 `resolveWorkerId`: 49 → 50.
    // 품목 단위 피킹 `:pick-item`(사용자 결정 2026-12-26) — 판정은 `:pick` 과 같은 `logisticsWriteActorOf`: 50 → 51.
    // 공정 인계 등록 제거(사용자 결정 2026-12-28): 51 → 50.
    // LOT 크기 바꾸기 `lots:resize`(사용자 승인 2026-12-29) — 판정은 실적 등록과 같은 `resolveWorkerId`: 50 → 51.
    // PDA 포장 단위 등록 `pick-units:register`(사용자 승인 2026-12-30) — 판정은 `:pick` 과 같은 `logisticsWriteActorOf`: 51 → 52.
    // 피킹 대차 마감 · 출고(사용자 승인 2026-12-31) — 판정은 `:pick` 과 같은 `logisticsWriteActorOf`: 52 → 54.
    // PDA 가 고른 구역 저장(사용자 승인 2026-12-31) — 단말 범위 검사가 푼 작업자를 쓴다(단말 전용): 54 → 55.
    // PDA 실재고 부족 기록(사용자 승인 2027-01-01) — 단말 범위 검사가 푼 작업자를 쓴다(단말 전용): 55 → 56.
    // PDA 가 스캔한 것 저장(사용자 승인 2027-01-01) — 구역 저장과 같다: 56 → 57.
    expect(required).toBe(57);
  });
});

describe('세 함수의 행동', () => {
  const worker = (row: { worker_id: bigint } | null) =>
    ({ worker: { findUnique: () => Promise.resolve(row) } }) as unknown as Parameters<
      typeof resolveWorkerId
    >[0];
  const found = worker({ worker_id: 7n });
  const missing = worker(null);

  /** ⛔ `ContractException.message` 는 언제나 'Contract Exception' 이다 — 봉투 «항목»을 본다. */
  const thrownBy = async (run: () => unknown): Promise<ErrorItem> => {
    try {
      await run();
    } catch (error) {
      return (error as ContractException).errors[0];
    }
    throw new Error('던지지 않았다');
  };

  it.each([undefined, '', '   '])('부재·공백은 400 REQUIRED 다 (%p)', async (value) => {
    const item = await thrownBy(() => assertWorkerNoPresent(value));

    expect(item).toEqual({
      scope: 'field',
      field: 'X-Worker-No',
      code: 'REQUIRED',
      message: expect.any(String),
    });
  });

  it('값이 있으면 통과한다 — 형식(6자리 숫자)은 «강제하지 않는다»(계약 A-9 ⓑ)', () => {
    expect(() => assertWorkerNoPresent('abc-1')).not.toThrow();
  });

  it('⭐ 실재 갈래는 부재를 REQUIRED 로, 없는 사번을 INVALID 로 가른다 — 두 코드가 다르다', async () => {
    expect((await thrownBy(() => assertWorkerNoExists(found, undefined))).code).toBe('REQUIRED');
    expect((await thrownBy(() => assertWorkerNoExists(missing, '100027'))).code).toBe('INVALID');
    // ⭐ 좁혀진 사번을 그대로 돌려준다 — 헤더 문자열을 저장하는 자리가 캐스트 없이 쓴다.
    await expect(assertWorkerNoExists(found, '100027')).resolves.toBe('100027');
  });

  it('⭐ `worker_id` 갈래도 같은 두 갈래를 가르고, 있으면 id 를 돌려준다', async () => {
    expect((await thrownBy(() => resolveWorkerId(found, undefined))).code).toBe('REQUIRED');
    expect((await thrownBy(() => resolveWorkerId(missing, '100027'))).code).toBe('INVALID');
    await expect(resolveWorkerId(found, '100027')).resolves.toBe(7n);
  });
});
