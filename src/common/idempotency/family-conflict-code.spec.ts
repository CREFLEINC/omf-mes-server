import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { FAMILY_CONFLICT_CODE } from './idempotency.service';

/**
 * ⭐ 「계열 봉투를 쓰는 호출부에만 `FAMILY_CONFLICT_CODE` 를 넘긴다」를 **기계로** 잠근다.
 *
 * ⛔ 이 판정은 **e2e 로는 반증되지 않는다** — 인자가 빠지면 409 본문에서 required 칸이
 * 사라질 뿐 5xx 도 타입 오류도 안 난다(다섯째 인자가 선택이라 `tsc` 도 못 잡는다).
 * 부채 #337 ⓐ 가 애초에 그래서 살아남았다. 실측(#414 리뷰 M-1): 28 호출부 중 **26곳**에서
 * 인자를 지워도 e2e 98파일 1771건이 전부 초록이었다. 그 26곳을 이 스펙이 한 번에 잠근다.
 *
 * 선례 — `contract-coverage.spec.ts`(계약 × 소스 × Dockerfile 텍스트 대조) ·
 * `permissions.spec.ts`(`contracts/*.json` 직접 적재).
 */

const SRC = join(__dirname, '../..');
const CONTRACTS = join(SRC, '../contracts');
const MARKER = 'FAMILY_CONFLICT_CODE';

interface ConflictSchema {
  required: string[];
  codeEnum: string[];
  /** `oneOf` 의 한 갈래가 계열 봉투인가 — 업무 거절 봉투가 따로 있는 자리(예: 반제품 남은 수량 초과 · 피처 016). */
  familyMember: boolean;
}

type Json = Record<string, unknown>;

/** 계약 문서 안의 `#/…` 포인터를 푼다. 409 는 응답 자체가 `$ref` 인 자리가 있다. */
function resolve(document: Json, ref: string): Json {
  let node: Json = document;
  for (const token of ref.replace(/^#\//, '').split('/')) {
    node = node[token.replace(/~1/g, '/').replace(/~0/g, '~')] as Json;
  }
  return node;
}

/** `METHOD /path` → 그 오퍼레이션의 409 스키마. 409 를 안 선언한 오퍼레이션은 담지 않는다. */
function conflictSchemas(): Map<string, ConflictSchema> {
  const found = new Map<string, ConflictSchema>();

  for (const file of readdirSync(CONTRACTS).filter((name) => name.endsWith('.json')).sort()) {
    const document = JSON.parse(readFileSync(join(CONTRACTS, file), 'utf8')) as Json;
    const paths = (document.paths ?? {}) as Record<string, Record<string, Json>>;

    for (const [path, item] of Object.entries(paths)) {
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        const operation = item[method];
        if (!operation) continue;

        let response = ((operation.responses ?? {}) as Json)['409'] as Json | undefined;
        if (!response) continue;
        if (typeof response.$ref === 'string') response = resolve(document, response.$ref);

        const content = ((response.content ?? {}) as Json)['application/json'] as Json | undefined;
        let schema = (content?.schema ?? {}) as Json;
        if (typeof schema.$ref === 'string') schema = resolve(document, schema.$ref);

        const members = Array.isArray(schema.oneOf)
          ? (schema.oneOf as Json[]).map((member) => (typeof member.$ref === 'string' ? resolve(document, member.$ref) : member))
          : [];
        const code = ((schema.properties ?? {}) as Json).code as Json | undefined;
        found.set(`${method.toUpperCase()} ${path}`, {
          required: (schema.required ?? []) as string[],
          codeEnum: ((code?.enum ?? []) as string[]) ?? [],
          familyMember: members.some((member) => ((member.required ?? []) as string[]).includes('code')),
        });
      }
    }
  }
  return found;
}

/**
 * `@Contract(...)` 의 인자 → 오퍼레이션 키. 따옴표 문자열이거나, 같은 파일의 `const 이름 = '…'` 이다.
 * ⛔ 못 읽으면 던진다 — 건너뛰면 그 핸들러 본문이 «앞» 오퍼레이션 구간에 붙어 엉뚱한 키로 판정된다
 *    (자재 투입 `:cancel` 이 상세 GET 으로 읽혔다 · #1277).
 */
function operationKey(argument: string, text: string, file: string): string {
  const literal = /^['"]([^'"]+)['"]$/.exec(argument)?.[1];
  if (literal) return literal;
  const constant = /^[A-Za-z_$][\w$]*$/.test(argument)
    ? new RegExp(`\\bconst\\s+${argument.replace(/\$/g, '\\$')}\\s*=\\s*['"]([^'"]+)['"]`).exec(text)?.[1]
    : undefined;
  if (!constant) throw new Error(`${file} — @Contract(${argument}) 의 오퍼레이션 키를 읽지 못했다`);
  return constant;
}

/**
 * 컨트롤러 소스를 `@Contract(...)` 로 끊어 「이 오퍼레이션의 핸들러 본문」 구간을 만든다.
 * 첫 `@Contract` 앞(= import 절)은 버린다 — 파일마다 `FAMILY_CONFLICT_CODE` 를 import 하므로
 * 그것까지 세면 전건이 「넘긴다」로 읽힌다.
 */
function callSites(): { key: string; source: string; passes: boolean }[] {
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.controller.ts'))
    .filter((name) => !name.split(/[\\/]/).some((segment) => segment.startsWith('__')))
    .sort();

  const sites: { key: string; source: string; passes: boolean }[] = [];
  for (const file of files) {
    const text = readFileSync(join(SRC, file), 'utf8');
    const marks = [...text.matchAll(/@Contract\(\s*([^)]*?)\s*\)/g)];

    marks.forEach((mark, index) => {
      const start = mark.index ?? 0;
      const end = index + 1 < marks.length ? (marks[index + 1].index ?? text.length) : text.length;
      sites.push({
        key: operationKey(mark[1], text, file),
        source: relative(SRC, join(SRC, file)),
        passes: text.slice(start, end).includes(MARKER),
      });
    });
  }
  return sites;
}

describe('계열 봉투의 `code` — 호출부 배정', () => {
  const schemas = conflictSchemas();
  const sites = callSites();
  /** 계열 = 409 봉투가 `code` 를 **required** 로 둔 것(`*ConflictResponse` 넷). */
  const isFamily = (key: string): boolean => schemas.get(key)?.required.includes('code') === true;

  it('⭐ 계열 봉투인데 `FAMILY_CONFLICT_CODE` 를 안 넘긴 호출부가 없다', () => {
    const missing = sites
      // 읽기는 멱등 키를 받지 않아 넘길 것이 없다(가져올 LOT 찾기는 업무 거절로만 409 를 낸다).
      .filter((site) => isFamily(site.key) && !site.passes && !site.key.startsWith('GET '))
      .map((site) => `${site.source} — ${site.key}`);

    expect(missing).toEqual([]);
  });

  it('⭐ 계열 봉투가 «아닌데» 넘긴 호출부가 없다 — 「언제나 싣기」의 반대 방향', () => {
    // `ConflictResponse`(app·equipment·logistics·mdm)에는 `code` 프로퍼티 자체가 없다.
    // 한 컨트롤러 파일 «안»에서도 갈린다 — `work-order` 의 자원계획 2건 · `production-order:resync`.
    // `oneOf` 로 계열 봉투와 업무 거절 봉투를 함께 둔 자리는 넘겨도 된다 — 멱등 충돌은 계열 봉투로 나간다(자재 투입 · 피처 016).
    const extra = sites
      .filter((site) => site.passes && !isFamily(site.key) && schemas.get(site.key)?.familyMember !== true)
      .map((site) => `${site.source} — ${site.key}`);

    expect(extra).toEqual([]);
  });

  it('계열 충돌 응답을 넘기는 호출부가 86건이다', () => {
    // ⭐ I-23 이 `POST /logistics/shipments` 를 더했다. 이 슬라이스는 계열 오퍼레이션이 넷
    //    더 온다(`:confirm`·`:request-cancel`·`:cancel`·재등록) ⇒ 그때마다 여기가 먼저 빨개진다.
    //    ⛔ 그것이 이 표의 뜻이다 — 넘기는 것을 잊으면 409 봉투에서 required `code` 가 빠지고
    //      e2e 로는 반증이 안 된다.
    // +1 — `:confirm`(I-23 PR ⑥). `runVersioned` 여섯째 인자로 넘긴다.
    // +2 — `:request-cancel`·`:cancel`(I-23 PR ⑦).
    // +1 — `POST /logistics/stock-reinstatements`(I-23 PR ⑧). ⭐ 이로써 계열 43건이 다 넘긴다.
    // 이행 공장 지정 PUT도 409 계열 봉투 code를 넘긴다: 43 → 44.
    // SHIP-UNIT-01 출하 단위 마감(`:close`)이 계열 409 를 쓴다(장부 P-24): 44 → 45.
    // 테스트용 ERP W/O 등록이 계열 409(`DUPLICATE_KEY`)를 쓴다(장부 P-30): 45 → 46.
    // 재작업 W/O 발행이 계열 409(`DISPOSITION_QTY_EXCEEDED`·`INVALID_STATE`)를 쓴다(장부 P-33): 46 → 47.
    // ERP W/O 자동 계획 재시도가 확정의 계열 409 를 그대로 낸다(장부 P-67): 47 → 48.
    // 품목 검사 수준 수동 변경 PUT 이 계열 409 를 쓴다(#64 · 장부 P-87): 48 → 49.
    // 제품 검사표 머리·단계·NG PUT 3건이 계열 409 를 쓴다(#89 · 장부 P-102): 49 → 52.
    // 제품 검사표 서명·승인·확인·승인 취소 4건도(#89 · 장부 P-102): 52 → 56.
    // 작업 세션 강제 종료 1건(장부 P-108): 56 → 57.
    // 계획 제안 확정 1건 — 번호를 트랜잭션 밖에서 뽑아 서비스가 멱등 문맥을 직접 만든다: 57 → 58.
    // IQC 결과 삭제 1건(피처 005 S8): 58 → 59.
    // IQC 판정 확정 1건(피처 005 S9): 59 → 60. 확정 취소는 409 가 막힘 봉투와 oneOf 라 계열이 아니다.
    // LOT 통째 피킹 `:pick-lot` 1건(피처 010 S2): 60 → 61.
    // OQC 불합격 LOT 교체·출하 관리 코드 2건(피처 010 S4): 61 → 63.
    // 지시서 코드 해석·출하 완료 2건(피처 010 S5): 63 → 64.
    // 출하작업지시 공장 지정 PUT 삭제(피처 012 D-1): 64 → 63.
    // 생산 LOT 분리 1건(피처 013 · omf-all-around#303): 63 → 64.
    // PDA 분리 확인 1건(피처 013): 64 → 65.
    // 반납 입고 등록 — 409 가 미지정 위치 확인(ErrorResponse)이 되어 계열에서 빠진다(피처 019): 65 → 64.
    // W/O 최종 마감 `:finalize` 1건(피처 017 · omf-all-around#363): 64 → 65.
    // MES 직접 등록과 배포 전 확정 취소가 추가된다.
    // 실적 정정 상신 `:request-approval` 1건을 뺐다(실적 정정 POP 전환 · 사용자 2026-12-02): 67 → 66.
    // 출하 단위 마감 `:close` 1건을 뺐다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03): 66 → 65.
    // 배분 포장 PUT 1건을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 65 → 64.
    // 출하 피킹 빼기 `:unpick` 1건(omf-all-around#403): 64 → 65.
    // 자재 투입 취소 `:cancel` 1건(omf-all-around#479): 65 → 66. 등록과 취소를 `@Contract(상수)` 로 적어 그동안 상세 GET 구간에 붙어 한 건으로 세졌다.
    // 소모 조정 등록·취소 2건(피처 020) — `@Contract(상수)` 라 이 표가 못 읽던 자리다. 서비스가 멱등 문맥을 만들어 컨트롤러가 넘겨 준다: 66 → 68.
    // 작업 시작 취소 `:cancel-start` 1건(omf-all-around#484): 68 → 69.
    // 이관 예정 확정 `transfer-plans:settle` 1건(C안): 69 → 70.
    // 퍼지 기록·취소 2건(사용자 결정 2026-12-11): 70 → 72.
    // 소모 조정 한 번에 등록 `close-adjustments:batch` 1건(개편 ④b): 72 → 73.
    // 검사 수동 등록 `inspection-requests:manual` 1건(사용자 결정 2026-12-15): 73 → 74 · 수정 · 취소 2건: 76.
    // 생산 창고 OQC 판정 저장 1건(사용자 결정 2026-12-16): 76 → 77.
    // ERP W/O 엑셀 업로드 등록(사용자 결정 2026-12-17): 77 → 78.
    // 계획 밀기(사용자 결정 2026-12-17): 78 → 79.
    // 대기 IQC 에 최신 기준 적용(#1587): 79 → 80.
    // 실적 취소(사용자 결정 2026-12-21): 80 → 81.
    // 생산 창고 OQC 판정 취소(사용자 결정 2026-12-25): 81 → 82.
    // 특채 저장 — 모은 불량이 늘거나 줄면 409(사용자 결정 2026-12-26): 82 → 83.
    // 금형 확인(사용자 결정 2026-12-26): 83 → 84.
    // 공정 인계 등록 제거(사용자 결정 2026-12-28): 84 → 83.
    // 만드는 순서 바꾸기 — 그 자리의 계획이 바뀌었으면 VERSION_CONFLICT(사용자 승인 2026-12-29): 83 → 84.
    // LOT 크기 바꾸기(사용자 승인 2026-12-29): 84 → 85.
    // PDA 실재고 부족 기록(사용자 승인 2027-01-01): 85 → 86.
    expect(sites.filter((site) => site.passes)).toHaveLength(86);
  });

  it('⭐ 두 값이 계열 네 enum «전부»에 있다 — 계약에서 직접 읽는다', () => {
    const enums = [...schemas.values()]
      .filter((schema) => schema.required.includes('code'))
      .map((schema) => schema.codeEnum);
    expect(enums.length).toBeGreaterThan(0);

    for (const values of enums) {
      expect(values).toContain(FAMILY_CONFLICT_CODE.duplicate);
      expect(values).toContain(FAMILY_CONFLICT_CODE.inProgress);
    }
  });
});
