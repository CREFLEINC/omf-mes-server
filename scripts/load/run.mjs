// 부하 실행기(성능 계획 #1395 0-3b). ⛔ 부하 DB·서버(load-db.sh) 전용.
//
//   node scripts/load/run.mjs normal <이름>   평소 — POP 73 · PDA 20 · 관리웹 10 이 실제 클라이언트 주기로 + 쓰기(day.mjs 천천히)
//   node scripts/load/run.mjs rush <이름>     교대 시작 — 위 평소에 더해 POP 90 이 1분 안에 켜지고 작업자 로그인
//   node scripts/load/run.mjs triple <이름>   3배 — 모든 주기를 1/3 로, 쓰기도 3배
//
// 요청 모양은 클라이언트 저장소(omf-mes-client)의 실제 폴링·화면 열기를 옮겼다(경로·쿼리·주기).
// 결과: 경로별 p50·p95·최대·오류(클라이언트에서 잰 값) · 쓰기 경로(서버 http_minute 기록) · DB 상위 질의
// (pg_stat_statements) · API·DB CPU → .load/results/<이름>-<시나리오>.json
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const API = process.env.LOAD_API ?? 'http://localhost:3196/api';
const CONTAINER = process.env.LOAD_DB_CONTAINER ?? 'omf-mes-load-postgres-1';
const SERVER_LOG = process.env.LOAD_SERVER_LOG ?? '.load/server.log';
const ADMIN = { loginId: 'admin', password: process.env.LOAD_ADMIN_PASSWORD ?? 'load-admin-1234' };
const ADMINS = 10;
const RUSH_POPS = 90;
const SCENARIOS = {
  normal: { factor: 1, seconds: Number(process.env.LOAD_SECONDS ?? 300), writers: 1 },
  rush: { factor: 1, seconds: Number(process.env.LOAD_SECONDS ?? 150), writers: 1, rush: true },
  triple: { factor: 3, seconds: Number(process.env.LOAD_SECONDS ?? 300), writers: 3 },
};
const TZ_OFFSET = '+07:00'; // PL11 Asia/Ho_Chi_Minh
// 클라이언트에는 시간 제한이 없다 — 실행기가 끝나지 않는 것만 막는다. 넘으면 상태 0(시간 초과)으로 센다.
const REQUEST_TIMEOUT_MS = 120_000;

function sql(query) {
  return execFileSync('docker', ['exec', '-i', CONTAINER, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'omf', '-d', 'omf_mes', '-At', '-F', '\t'], {
    input: query, encoding: 'utf8',
  }).trim();
}
const rows = (text) => (text === '' ? [] : text.split('\n').map((line) => line.split('\t')));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 기록 ────────────────────────────────────────────────────────────────────────────
const samples = new Map();
const failures = new Map();
function record(label, ms, status) {
  if (!samples.has(label)) samples.set(label, []);
  samples.get(label).push(ms);
  if (status >= 400 || status === 0) failures.set(`${label} → ${status}`, (failures.get(`${label} → ${status}`) ?? 0) + 1);
}
const rank = (sorted, p) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];

let running = true;
async function http(label, path, { cookie, token, method = 'GET', body } = {}) {
  const headers = { 'accept-language': 'ko' };
  if (cookie) headers.cookie = cookie;
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET') Object.assign(headers, { 'content-type': 'application/json', 'idempotency-key': randomUUID() });
  const started = performance.now();
  let status = 0;
  let json = null;
  try {
    const response = await fetch(API + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = response.status;
    const text = await response.text();
    json = text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
  } catch {
    status = 0;
  }
  if (running) record(label, performance.now() - started, status);
  return json;
}

/** 브라우저처럼 동시에 6개까지. */
async function parallel(tasks, limit = 6) {
  let next = 0;
  const lane = async () => { while (next < tasks.length) await tasks[next++](); };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, lane));
}

/** 주기 반복 — 첫 회는 주기 안 아무 때나(클라이언트가 한꺼번에 켜지지 않은 평소). */
async function every(intervalMs, fn, { immediate = false } = {}) {
  if (!immediate) await sleep(Math.random() * intervalMs);
  while (running) {
    const started = Date.now();
    await fn();
    await sleep(Math.max(0, intervalMs - (Date.now() - started)));
  }
}

// ── 준비 ────────────────────────────────────────────────────────────────────────────
/** 앞 시나리오 뒤라 서버가 아직 숨을 고르는 중일 수 있다 — 몇 번 다시 해 본다. */
async function login() {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(`${API}/app/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify(ADMIN),
    }).catch(() => null);
    if (response?.ok) return response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    if (attempt >= 12) throw new Error(`관리자 로그인 ${response?.status ?? '연결 실패'}`);
    await sleep(10_000);
  }
}

function context() {
  const [[plantId, today]] = rows(sql(`SELECT plant_id, (now() AT TIME ZONE timezone_code)::date FROM mdm.plant WHERE plant_code = 'PL11'`));
  const pops = rows(sql(`SELECT terminal_id, equipment_id FROM mdm.terminal WHERE terminal_code LIKE 'LD-POP-%' ORDER BY terminal_code`))
    .map(([terminalId, equipmentId]) => ({ terminalId: Number(terminalId), equipmentId: equipmentId ? Number(equipmentId) : null }));
  const pdas = rows(sql(`SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE 'LD-PDA-%' ORDER BY terminal_code`)).map(([id]) => Number(id));
  const warehouses = rows(sql(`SELECT warehouse_id FROM mdm.warehouse WHERE plant_id = ${plantId} AND warehouse_code IN ('WH10', 'WH21', 'WH31')`)).map(([id]) => Number(id));
  const workers = rows(sql(`SELECT worker_no FROM mdm.worker WHERE plant_id = ${plantId} AND is_active ORDER BY worker_no LIMIT 300`)).map(([no]) => no);
  const [[planOffset]] = rows(sql(`SELECT GREATEST(coalesce(max(plan_date) - DATE '${today}', 0), 0) + 1 FROM planning.production_plan`));
  return { plantId: Number(plantId), today, pops, pdas, warehouses, workers, planOffset: Number(planOffset) };
}

const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// ── POP ─────────────────────────────────────────────────────────────────────────────
function popHome(ctx, pop, token) {
  // 설비가 있는 단말만 「내 설비」 거르기를 붙인다(창고 POP 은 설비가 없다).
  const mine = pop.equipmentId ? `&plannedEquipmentId=${pop.equipmentId}&includeUnplannedEquipment=true` : '';
  const tail = '&sort=plannedStartAt,asc&page=1';
  const midnight = new Date(Date.parse(`${ctx.today}T00:00:00${TZ_OFFSET}`)).toISOString();
  return async () => {
    await Promise.all([
      http('GET /production/work-orders (POP 진행 수)', `/production/work-orders?open=true&statusCode=IN_PROGRESS${mine}${tail}&size=1`, { token }),
      http('GET /production/work-orders (POP 대기 수)', `/production/work-orders?open=true&statusCode=RELEASED${mine}${tail}&size=1`, { token }),
      http('GET /production/work-orders (POP 오늘 끝)', `/production/work-orders?updatedSince=${encodeURIComponent(midnight)}&statusCode=COMPLETED%2CCLOSED${mine}${tail}&size=1`, { token }),
    ]);
    await http('GET /production/work-orders (POP 목록)', `/production/work-orders?open=true&statusCode=IN_PROGRESS${mine}${tail}&size=6&withProgress=true`, { token });
  };
}

/** 클라이언트는 그 단말에 열리는 화면의 건수만 부른다 — 자재 LOT 라벨(P-01-01) · 분할 LOT 라벨(P-01-02 · 창고 POP 만). */
function popCounts(ctx, pop, token) {
  return async () => {
    await Promise.all([
      http('GET /app/terminal-work-counts', '/app/terminal-work-counts', { token }),
      pop.screens.includes('P-01-01')
        && http('GET /logistics/material-lot-pairs', `/logistics/material-lot-pairs?plantId=${ctx.plantId}&page=1&size=1`, { token }),
      pop.screens.includes('P-01-02')
        && http('GET /logistics/split-material-lots', `/logistics/split-material-lots?plantId=${ctx.plantId}&labelState=UNPRINTED&page=1&size=1`, { token }),
    ]);
  };
}

/** 단말을 켜고 작업자가 로그인하기까지(교대 시작). */
async function popStartup(ctx, pop, token, worker) {
  const id = pop.terminalId;
  await http('GET /app/sessions/current', '/app/sessions/current', { token });
  await http('GET /mdm/terminals/{id}', `/mdm/terminals/${id}`, { token });
  await http('POST /mdm/terminals/{id}:confirm-registration', `/mdm/terminals/${id}:confirm-registration`, { token, method: 'POST', body: {} });
  await http('GET /mdm/terminals/{id}/processes', `/mdm/terminals/${id}/processes`, { token });
  await Promise.all([
    http('GET /mdm/terminals/{id}', `/mdm/terminals/${id}`, { token }),
    http('GET /mdm/terminals/{id}/processes', `/mdm/terminals/${id}/processes`, { token }),
    http('GET /mdm/terminals/{id}/accessible-screens', `/mdm/terminals/${id}/accessible-screens`, { token }),
  ]);
  await popHome(ctx, pop, token)();
  await http('GET /mdm/terminals/{id}', `/mdm/terminals/${id}`, { token });
  await http('GET /mdm/workers (POP 작업자 목록 500)', `/mdm/workers?plantId=${ctx.plantId}&includeInactive=false&page=1&size=500`, { token });
  await http('GET /mdm/workers (사번 확인)', `/mdm/workers?workerNo=${worker}&includeInactive=true&page=1&size=2`, { token });
  await popCounts(ctx, pop, token)();
  await http('GET /mdm/shifts', '/mdm/shifts?page=1&size=50', { token });
}

function runPop(ctx, pop, token, factor, { startupWithin } = {}) {
  return (async () => {
    if (startupWithin) {
      await sleep(Math.random() * startupWithin);
      await popStartup(ctx, pop, token, ctx.workers[Math.floor(Math.random() * ctx.workers.length)]);
    }
    const opts = { immediate: false };
    await Promise.all([
      every(60_000 / factor, popHome(ctx, pop, token), opts),
      every(60_000 / factor, popCounts(ctx, pop, token), opts),
      every(600_000 / factor, () => http('GET /mdm/shifts', '/mdm/shifts?page=1&size=50', { token }), opts),
    ]);
  })();
}

// ── PDA ─────────────────────────────────────────────────────────────────────────────
const runPda = (token, factor) => every(60_000 / factor, () => http('GET /app/terminal-work-counts', '/app/terminal-work-counts', { token }));

// ── 관리웹 ───────────────────────────────────────────────────────────────────────────
function adminShell(cookie) {
  return () => parallel([
    () => http('GET /quality/inspection-requests (대기 수)', '/quality/inspection-requests?inspectionTypeCode=IQC&pendingOnly=true&size=1', { cookie }),
    () => http('GET /quality/inspection-requests (대기 수)', '/quality/inspection-requests?inspectionTypeCode=PQC&pendingOnly=true&size=1', { cookie }),
    () => http('GET /quality/inspection-requests (대기 수)', '/quality/inspection-requests?inspectionTypeCode=OQC&pendingOnly=true&size=1', { cookie }),
    () => http('GET /app/approval-requests (내 차례)', '/app/approval-requests?myTurnOnly=true&size=1', { cookie }),
    () => http('GET /app/approval-requests (내가 올림)', '/app/approval-requests?requestedByMe=true&statusCode=PENDING&size=1', { cookie }),
    () => http('GET /app/notifications/unread-count', '/app/notifications/unread-count', { cookie }),
  ]);
}

const itemLookups = (cookie, list) => [...new Set((list?.items ?? []).map((row) => row.itemId).filter(Boolean))]
  .map((itemId) => () => http('GET /mdm/items/{id}', `/mdm/items/${itemId}`, { cookie }));

function adminScreens(ctx, cookie, statusCodes) {
  const monthStart = `${ctx.today.slice(0, 8)}01`;
  return [
    async function workOrderProgress() {
      await http('GET /mdm/code-values', '/mdm/code-values?codeGroupCode=WORK_ORDER_STATUS&includeInactive=true&size=100', { cookie });
      const from = encodeURIComponent(`${addDays(ctx.today, -14)}T00:00:00${TZ_OFFSET}`);
      const to = encodeURIComponent(`${addDays(ctx.today, 15)}T00:00:00${TZ_OFFSET}`);
      const list = await http('GET /production/work-orders (W/O 진척 화면)', `/production/work-orders?plannedStartFrom=${from}&plannedStartTo=${to}&statusCode=${encodeURIComponent(statusCodes)}&sort=plannedStartAt,asc&size=50&withProgress=true&withSummary=true`, { cookie });
      await parallel([
        () => http('GET /mdm/production-lines', '/mdm/production-lines?includeInactive=true&size=200', { cookie }),
        () => http('GET /mdm/shifts', '/mdm/shifts?includeInactive=true&page=1&size=200', { cookie }),
        () => http('GET /mdm/processes', '/mdm/processes?includeInactive=true&size=200', { cookie }),
        ...itemLookups(cookie, list),
      ]);
      const row = list?.items?.[Math.floor(Math.random() * (list?.items?.length ?? 0))];
      if (!row) return;
      await parallel([
        () => http('GET /production/work-orders/{id}', `/production/work-orders/${row.workOrderId}?withProgress=true`, { cookie }),
        () => http('GET /production/work-sessions', `/production/work-sessions?workOrderId=${row.workOrderId}&includeEnded=true&withWorkers=true`, { cookie }),
        () => http('GET /production/production-results', `/production/production-results?workOrderId=${row.workOrderId}&size=100`, { cookie }),
      ]);
    },
    async function productionOrders() {
      const list = await http('GET /planning/production-orders', `/planning/production-orders?sort=plannedStartDate,asc&page=1&size=20&plantId=${ctx.plantId}`, { cookie });
      await parallel([
        ...['ACTION_REQUIRED', 'RELEASE_PENDING', 'BEFORE_PLAN', 'RELEASED', 'CANCELLED', null].map((state) => () => http(
          'GET /planning/production-orders (상태별 수)',
          `/planning/production-orders?${state ? `worklistState=${state}&` : ''}size=1&plantId=${ctx.plantId}`, { cookie },
        )),
        () => http('GET /mdm/plants', '/mdm/plants', { cookie }),
        () => http('GET /mdm/uoms', '/mdm/uoms?includeInactive=true', { cookie }),
        () => http('GET /mdm/code-values', '/mdm/code-values?codeGroupCode=ITEM_TYPE&includeInactive=true&size=100', { cookie }),
        ...itemLookups(cookie, list),
      ]);
    },
    async function lotStatus() {
      await parallel([
        () => http('GET /mdm/code-values', '/mdm/code-values?codeGroupCode=LOT_TYPE&includeInactive=true&size=100', { cookie }),
        () => http('GET /mdm/code-values', '/mdm/code-values?codeGroupCode=LOT_STATUS&includeInactive=true&size=100', { cookie }),
        () => http('GET /mdm/warehouses', '/mdm/warehouses?includeInactive=true', { cookie }),
      ]);
      await parallel([
        () => http('GET /quality/lot-statuses', '/quality/lot-statuses?lotTypeCode=PRODUCTION&sort=latestTransitionDesc&size=20', { cookie }),
        () => http('GET /quality/lot-status-summary', '/quality/lot-status-summary?lotTypeCode=PRODUCTION', { cookie }),
      ]);
    },
    async function stockStatus() {
      await parallel([
        () => http('GET /mdm/warehouses', '/mdm/warehouses?includeInactive=true', { cookie }),
        () => http('GET /mdm/items', '/mdm/items?includeInactive=true', { cookie }),
        () => http('GET /mdm/uoms', '/mdm/uoms?includeInactive=true', { cookie }),
      ]);
      const warehouseId = ctx.warehouses[Math.floor(Math.random() * ctx.warehouses.length)];
      await parallel([
        () => http('GET /inventory/balances', `/inventory/balances?warehouseId=${warehouseId}`, { cookie }),
        () => http('GET /inventory/counts', '/inventory/counts?inProgressOnly=true&page=1&size=100', { cookie }),
      ]);
    },
    async function inspectionResults() {
      const from = encodeURIComponent(`${ctx.today}T00:00:00${TZ_OFFSET}`);
      const to = encodeURIComponent(`${ctx.today}T23:59:59${TZ_OFFSET}`);
      await parallel([
        () => http('GET /quality/inspection-results', `/quality/inspection-results?inspectedFrom=${from}&inspectedTo=${to}&finalRoundOnly=true&sort=inspectedAt,desc&size=50`, { cookie }),
        () => http('GET /mdm/code-values', '/mdm/code-values?codeGroupCode=QUALITY_INSPECTION_TYPE&includeInactive=true&size=100', { cookie }),
        () => http('GET /mdm/items', '/mdm/items?includeInactive=true', { cookie }),
        () => http('GET /mdm/processes', '/mdm/processes?includeInactive=true', { cookie }),
      ]);
    },
  ].map((screen) => ({ screen, monthStart }));
}

function runAdmin(ctx, cookie, factor, statusCodes, index) {
  const screens = adminScreens(ctx, cookie, statusCodes);
  const monthStart = screens[0].monthStart;
  let turn = index;
  return Promise.all([
    every(60_000 / factor, adminShell(cookie)),
    every(60_000 / factor, () => http('GET /app/dashboard-summary', `/app/dashboard-summary?dateFrom=${monthStart}&dateTo=${ctx.today}`, { cookie })),
    // 사람이 2분에 한 번꼴로 화면을 연다 — 다섯 화면을 돌아가며.
    every(120_000 / factor, async () => { await screens[turn % screens.length].screen(); turn += 1; }),
  ]);
}

// ── 쓰기(day.mjs 천천히) ──────────────────────────────────────────────────────────────
function startWriter(ctx, writers, tokensFile) {
  const child = spawn(process.execPath, ['scripts/load/day.mjs'], {
    env: {
      ...process.env, LOAD_WO: '200', LOAD_LOTS_PER_WO: '10', LOAD_CONCURRENCY: String(writers), LOAD_PACE_MS: '1000',
      LOAD_INBOUND_LOTS: '0', LOAD_SHIPMENTS: '0', LOAD_PLAN_OFFSET_DAYS: String(ctx.planOffset), LOAD_TOKENS_FILE: tokensFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return { stop: () => child.kill('SIGTERM'), output: () => output };
}

/** 서버 http_minute 기록에서 쓰기(POST·PUT) 경로만 — 창 안의 분마다 p95 중 가장 큰 값과 건수. */
function serverWrites(fromIso, toIso) {
  const result = new Map();
  for (const line of readFileSync(SERVER_LOG, 'utf8').split('\n')) {
    if (!line.startsWith('{"type":"http_minute"')) continue;
    const row = JSON.parse(line);
    if (row.at < fromIso || row.at > toIso || row.method === 'GET') continue;
    const key = `${row.method} ${row.route.replace(/^\/api/, '')}`;
    const prev = result.get(key) ?? { count: 0, errors: 0, p95: 0, max: 0 };
    result.set(key, { count: prev.count + row.count, errors: prev.errors + row.errors, p95: Math.max(prev.p95, row.p95), max: Math.max(prev.max, row.max) });
  }
  return [...result].map(([route, v]) => ({ route, ...v })).sort((a, b) => b.p95 - a.p95);
}

/** 앞 시나리오가 남긴 질의(클라이언트가 떠난 뒤에도 DB 에서 도는)가 끝나길 2분 기다리고, 남으면 취소한다. */
async function drainDb() {
  const active = () => Number(sql(`SELECT count(*) FROM pg_stat_activity WHERE datname = 'omf_mes' AND state = 'active' AND pid <> pg_backend_pid()`));
  for (let i = 0; i < 24 && active() > 0; i += 1) await sleep(5_000);
  const left = active();
  if (left > 0) {
    sql(`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = 'omf_mes' AND state = 'active' AND pid <> pg_backend_pid()`);
    // 취소해도 무거운 질의는 실제로 멈추기까지 수십 초 걸린다.
    for (let i = 0; i < 24 && active() > 0; i += 1) await sleep(5_000);
    console.log(`앞 시나리오가 남긴 질의 ${left}개를 취소했다(남음 ${active()})`);
  }
}

function resetStatements() {
  sql(`SET client_min_messages = warning; CREATE SCHEMA IF NOT EXISTS perf; CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA perf; SELECT perf.pg_stat_statements_reset();`);
}

function topStatements() {
  return rows(sql(`
    SELECT calls, round(total_exec_time)::bigint, round(mean_exec_time::numeric, 1), round(max_exec_time::numeric, 1),
           regexp_replace(left(query, 160), '\\s+', ' ', 'g')
      FROM perf.pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'omf_mes')
     ORDER BY total_exec_time DESC LIMIT 15`)).map(([calls, totalMs, meanMs, maxMs, query]) => ({
    calls: Number(calls), totalMs: Number(totalMs), meanMs: Number(meanMs), maxMs: Number(maxMs), query,
  }));
}

function sampleCpu(serverPid) {
  const cpu = [];
  const timer = setInterval(() => {
    try {
      // docker stats 의 CPU% 는 Docker VM 에서 엉뚱하게(수만 %) 나온다 — DB 쪽은 VM 1분 부하 평균으로 본다.
      const db = parseFloat(execFileSync('docker', ['exec', CONTAINER, 'cat', '/proc/loadavg'], { encoding: 'utf8' }));
      const [api, rssKb] = execFileSync('ps', ['-o', '%cpu=,rss=', '-p', String(serverPid)], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
      cpu.push({ db, api, rssMb: Math.round(rssKb / 1024) });
    } catch { /* 표본 하나 빠져도 된다 */ }
  }, 10_000);
  return { stop: () => { clearInterval(timer); return cpu; } };
}

async function main() {
  const [scenarioName, label] = process.argv.slice(2);
  const scenario = SCENARIOS[scenarioName];
  if (!scenario || !label) throw new Error('쓰는 법: node scripts/load/run.mjs normal|rush|triple <이름>');
  const ctx = context();
  const serverPid = Number(execFileSync('lsof', ['-tiTCP:3196', '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split('\n')[0]);
  await drainDb();
  const cookies = [];
  for (let i = 0; i < ADMINS; i += 1) cookies.push(await login());
  const tokens = new Map();
  for (const id of [...ctx.pops.map((pop) => pop.terminalId), ...ctx.pdas]) {
    const response = await fetch(`${API}/mdm/terminals/${id}:issue-token`, { method: 'POST', headers: { cookie: cookies[0], 'idempotency-key': randomUUID() } });
    tokens.set(id, (await response.json()).token);
  }
  for (const pop of ctx.pops) {
    const response = await fetch(`${API}/mdm/terminals/${pop.terminalId}/accessible-screens`, { headers: { authorization: `Bearer ${tokens.get(pop.terminalId)}` } });
    pop.screens = (await response.json()).screenCodes ?? [];
  }
  const codes = await http('setup', '/mdm/code-values?codeGroupCode=WORK_ORDER_STATUS&includeInactive=true&size=100', { cookie: cookies[0] });
  const statusCodes = codes.items.map((code) => code.code).filter((code) => code !== 'CANCELLED').join(',');
  samples.clear();
  failures.clear();

  resetStatements();
  const cpu = sampleCpu(serverPid);
  const startedAt = new Date().toISOString();
  mkdirSync('.load', { recursive: true });
  const tokensFile = '.load/tokens.json';
  writeFileSync(tokensFile, JSON.stringify(Object.fromEntries(tokens)));
  const writer = startWriter(ctx, scenario.writers, tokensFile);
  const clients = [];
  if (scenario.rush) {
    for (let i = 0; i < RUSH_POPS; i += 1) {
      const pop = ctx.pops[i % ctx.pops.length];
      clients.push(runPop(ctx, pop, tokens.get(pop.terminalId), scenario.factor, { startupWithin: 60_000 }));
    }
  } else {
    for (const pop of ctx.pops) clients.push(runPop(ctx, pop, tokens.get(pop.terminalId), scenario.factor));
  }
  for (const id of ctx.pdas) clients.push(runPda(tokens.get(id), scenario.factor));
  cookies.forEach((cookie, index) => clients.push(runAdmin(ctx, cookie, scenario.factor, statusCodes, index)));

  await sleep(scenario.seconds * 1000);
  running = false;
  writer.stop();
  const endedAt = new Date().toISOString();
  const statements = topStatements();
  const cpuSamples = cpu.stop();
  // 서버는 1분마다 요약을 쓴다 — 창 끝 몫까지 나오게 기다린다.
  await sleep(65_000);
  const writes = serverWrites(startedAt, new Date().toISOString());

  const routes = [...samples].map(([route, list]) => {
    const sorted = [...list].sort((a, b) => a - b);
    return { route, count: sorted.length, p50: Math.round(rank(sorted, 0.5)), p95: Math.round(rank(sorted, 0.95)), max: Math.round(sorted.at(-1)) };
  }).sort((a, b) => b.p95 - a.p95);
  const total = routes.reduce((sum, row) => sum + row.count, 0);
  const avg = (key) => (cpuSamples.length ? Math.round((cpuSamples.reduce((s, x) => s + x[key], 0) / cpuSamples.length) * 10) / 10 : null);
  const peak = (key) => (cpuSamples.length ? Math.round(Math.max(...cpuSamples.map((x) => x[key])) * 10) / 10 : null);
  const [[dbSize, lots]] = rows(sql(`SELECT pg_size_pretty(pg_database_size('omf_mes')), (SELECT count(*) FROM trace.lot)`));
  const result = {
    label, scenario: scenarioName, startedAt, endedAt, seconds: scenario.seconds, dbSize, lots: Number(lots),
    requests: total, perSecond: Math.round((total / scenario.seconds) * 10) / 10,
    failures: Object.fromEntries(failures), routes, writes, statements,
    cpu: { apiAvg: avg('api'), apiPeak: peak('api'), dbAvg: avg('db'), dbPeak: peak('db'), apiRssMb: peak('rssMb') },
    writer: writer.output().trim().split('\n').slice(-3),
  };
  mkdirSync('.load/results', { recursive: true });
  const file = `.load/results/${label}-${scenarioName}.json`;
  writeFileSync(file, JSON.stringify(result, null, 2));

  console.log(`${label} · ${scenarioName} · ${result.requests}건(${result.perSecond}/초) · 오류 ${[...failures.values()].reduce((s, n) => s + n, 0)} · DB ${dbSize} · API CPU 평균 ${result.cpu.apiAvg}% · DB 부하 평균 ${result.cpu.dbAvg}`);
  for (const row of routes.slice(0, 8)) console.log(`  p95 ${String(row.p95).padStart(6)}ms · max ${String(row.max).padStart(6)}ms · ${row.count}건 · ${row.route}`);
  for (const [key, count] of [...failures].slice(0, 5)) console.log(`  오류 ${count}건 · ${key}`);
  console.log(`  → ${file}`);
  process.exit(0);
}

await main();
