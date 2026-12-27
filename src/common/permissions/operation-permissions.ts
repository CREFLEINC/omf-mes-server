import { ContractRegistry } from '../contract/contract-registry';
import { DERIVED_PERMISSIONS } from './derived-permissions';
import { MANUAL_PERMISSIONS } from './manual-permissions';

/**
 * 계약이 403 을 선언했지만 기능 권한은 보지 않는 자리 — 그 403 은 다른 사유다.
 * 통합 대시보드는 로그인한 사용자 누구나 보고(omf-all-around#229), 403 은 데이터 범위 밖 공장뿐이다(#120).
 * ⛔ `OPERATION_PERMISSIONS` 에 함께 두지 않는다 — 두면 다시 권한을 본다.
 */
export const LOGIN_ONLY_OPERATIONS: ReadonlySet<string> = new Set([
  'GET /app/dashboard-summary',
  'GET /app/dashboard-item-group-defects',
  'GET /app/dashboard-equipment-detail',
  'GET /app/dashboard-quality-lots',
  // 모바일 릴리스의 403은 단말 유형에 대한 응답이다. 계정 세션에는 컨트롤러가 401을 반환한다.
  'GET /app/mobile-releases/latest',
  'GET /app/mobile-releases/latest/apk',
]);

/**
 * 오퍼레이션 → 그것을 부를 수 있는 권한(그중 **하나**만 있으면 된다).
 *
 * **새 오퍼레이션은 계약에 적는다** — 그 오퍼레이션의 `"x-screens": ["W-02-12"]`. 403 을 선언하는 자리와 같은 곳이라
 * 빠뜨리지 않고, 모든 PR 이 표 하나를 함께 고치지 않는다. 앞의 두 표는 그 전에 쌓인 것이다 — 설계 자료에서 «도출한 것»과
 * §3 이 짝지어 주지 않아 «근거를 적어 손으로 채운 것».
 *
 * ⛔ 셋을 **합집합으로** 겹친다. 덮어쓰기(`{...A, ...B}`)면 수동표가 같은 키를 적는
 * 순간 도출된 화면들이 «조용히» 빠진다 — 그 화면 사용자가 403 을 받게 되고, 아무 검사도
 * 그것을 잡지 못한다. 실제로 걸린 자리는 `GET /app/users` 다: 도출표가 결재선·결재함
 * (`W-06-15`·`W-CO-09`)에서 그것을 부른다고 적었는데, 사용자 목록을 «소유»하는
 * `W-CO-02` 는 요구서 §3 이 화면 «액션»만 적어 도출되지 않는다. 셋 다 부를 수 있어야 한다.
 */
export const OPERATION_PERMISSIONS: Readonly<Record<string, readonly string[]>> = merge([
  DERIVED_PERMISSIONS, MANUAL_PERMISSIONS, contractScreens(),
]);

function contractScreens(): Record<string, readonly string[]> {
  const registry = ContractRegistry.load();
  return Object.fromEntries(registry.keys().flatMap((key) => {
    const screens = registry.get(key)?.operation['x-screens'] as string[] | undefined;
    return screens === undefined ? [] : [[key, screens]];
  }));
}

function merge(tables: readonly Readonly<Record<string, readonly string[]>>[]): Record<string, readonly string[]> {
  const merged = new Map<string, Set<string>>();
  for (const [key, screens] of tables.flatMap((table) => Object.entries(table))) {
    merged.set(key, new Set([...(merged.get(key) ?? []), ...screens]));
  }
  return Object.fromEntries([...merged].map(([key, screens]) => [key, [...screens].sort()]));
}
