import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';

/** 이 검사를 넣을 때(2026-12-27) 이미 서로 부르던 쌍. 줄이기만 한다. */
const KNOWN_CYCLES: readonly string[] = [
  'app/dashboard <-> app/notification',
  'auth <-> common/permissions',
  'core/inventory-posting <-> core/material-issue',
  'core/lot <-> core/quality',
  'core/material-issue <-> planning/production-plan',
  'integration/erp <-> integration/message',
  'integration/erp <-> inventory/direct-registration',
  'integration/erp <-> logistics/inbound-lot',
  'integration/erp <-> production/work-order',
  'inventory <-> inventory/adjustment',
  'inventory <-> inventory/count',
  'inventory/adjustment <-> inventory/count',
  'inventory/balance <-> inventory/material-stock',
  'logistics <-> logistics/document-progress',
  'logistics <-> logistics/goods-issue',
  'logistics <-> logistics/goods-issue-bundle',
  'logistics <-> logistics/goods-receipt',
  'logistics <-> logistics/inbound-lot',
  'logistics <-> logistics/inbound-receipt',
  'logistics <-> logistics/location-move',
  'logistics <-> logistics/material-issue-request',
  'logistics <-> logistics/picking',
  'logistics <-> logistics/putaway',
  'logistics <-> logistics/putaway-direct',
  'logistics <-> logistics/recycle-entry',
  'logistics <-> logistics/replenishment',
  'logistics <-> logistics/shipment',
  'logistics <-> logistics/shipment-request',
  'logistics <-> logistics/shopfloor-receipt',
  'logistics <-> logistics/split-material-lot',
  'logistics <-> logistics/stock-reinstatement',
  'logistics <-> logistics/stock-transfer',
  'logistics/goods-issue <-> logistics/picking',
  'logistics/goods-receipt <-> logistics/inbound-receipt',
  'logistics/material-issue-request <-> logistics/picking',
  'logistics/material-issue-request <-> logistics/replenishment',
  'logistics/material-issue-request <-> logistics/shopfloor-receipt',
  'logistics/material-lot-batch <-> logistics/purchase-order',
  'logistics/shipment <-> logistics/shipment-request',
  'logistics/shipment-request <-> logistics/terminal-access',
  'logistics/shipment-request <-> quality/inspection',
  'mdm/item <-> quality/inspection-plan',
  'planning <-> planning/bom',
  'planning <-> planning/routing',
  'planning/bom <-> planning/routing',
  'planning/plan-proposal <-> planning/production-order',
  'planning/plan-proposal <-> planning/production-plan',
  'planning/production-order <-> planning/production-plan',
  'planning/production-order <-> production/work-order',
  'planning/production-plan <-> planning/routing',
  'planning/production-plan <-> production/material-consumption',
  'planning/production-plan <-> production/work-order',
  'planning/routing <-> quality/inspection-plan',
  'production <-> production/repair-execution',
  'production/material-consumption <-> production/production-result',
  'production/material-consumption <-> production/work-order',
  'production/material-consumption <-> production/work-session',
  'production/production-result <-> production/work-order',
  'production/work-order <-> production/work-session',
  'quality <-> quality/inspection',
  'quality <-> quality/item-oqc-setting',
  'quality/defect <-> quality/inspection',
  'trace/flow <-> trace/lot',
];

/**
 * 서로 부르는 모듈 쌍(A 가 B 를, B 가 A 를 가져온다)이 새로 생기지 않게 막는다. 모듈은 `src` 아래 두 단계(`logistics/picking`)다.
 * 새 쌍이 나오면 함께 쓰는 코드를 `core` 로 옮기거나 한쪽 방향을 없앤다. 없앤 쌍은 목록에서도 지운다.
 */
function moduleOf(file: string): string {
  const parts = relative(__dirname, file).split(sep);
  return parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0];
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === join(__dirname, 'contracts') ? [] : sources(path);
    return entry.name.endsWith('.ts') && !/\.(spec|d)\.ts$/.test(entry.name) ? [path] : [];
  });
}

function cycles(): string[] {
  const uses = new Map<string, Set<string>>();
  for (const file of sources(__dirname)) {
    const from = moduleOf(file);
    for (const [, path] of readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)'/g)) {
      const target = normalize(join(dirname(file), path));
      const to = moduleOf(statSync(target, { throwIfNoEntry: false })?.isDirectory() ? join(target, 'index.ts') : `${target}.ts`);
      if (from !== to) uses.set(from, (uses.get(from) ?? new Set()).add(to));
    }
  }
  return [...uses].flatMap(([a, targets]) => [...targets].filter((b) => a < b && uses.get(b)?.has(a)).map((b) => `${a} <-> ${b}`)).sort();
}

it('서로 부르는 모듈 쌍이 새로 생기지 않는다', () => {
  expect(cycles()).toEqual(KNOWN_CYCLES);
});
