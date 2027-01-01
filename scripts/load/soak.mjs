// 저장소 루트에서 node scripts/load/soak.mjs 2 smoke (부하 DB 전용)
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dayEnv, judgeRounds, nextOffset } from './soak-lib.mjs';

const container = process.env.LOAD_DB_CONTAINER ?? 'omf-mes-load-postgres-1';
const day = fileURLToPath(new URL('./day.mjs', import.meta.url));

function sql(query) {
  return execFileSync('docker', [
    'exec', container, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'omf', '-d', 'omf_mes', '-At', '-F', '\t', '-c', query,
  ], { encoding: 'utf8' }).trim().split('\t');
}

function apiRssMb() {
  const pid = process.env.LOAD_API_PID;
  if (!pid || !/^\d+$/.test(pid)) return null;
  try {
    const rss = Number(execFileSync('ps', ['-o', 'rss=', '-p', pid], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    return rss > 0 ? rss / 1024 : null;
  } catch {
    return null;
  }
}

function metrics() {
  // clone-days.mjs check()처럼 복제 때 잔고를 0으로 둔 완제품은 알려진 차이로 제외한다.
  const [dbSizeMb, ledgerMismatch, negativeBalances, idempotencyRows] = sql(`
    WITH moves AS (
      SELECT to_location_id AS loc, lot_id, qty FROM inventory.inventory_transaction_line WHERE to_location_id IS NOT NULL
      UNION ALL SELECT from_location_id, lot_id, -qty FROM inventory.inventory_transaction_line WHERE from_location_id IS NOT NULL),
    summed AS (SELECT loc, lot_id, sum(qty) AS qty FROM moves GROUP BY 1, 2),
    balance AS (
      SELECT location_id AS loc, lot_id, sum(on_hand_qty) AS qty,
             bool_and(b.lot_id >= 2000000 AND EXISTS (
               SELECT 1 FROM trace.lot l JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
               WHERE l.lot_id = b.lot_id AND l.lot_type_code = 'PRODUCTION'
                 AND w.warehouse_type_code = 'PRODUCT' AND NOT w.is_defect)) AS shipped
        FROM inventory.inventory_balance b GROUP BY 1, 2)
    SELECT round(pg_database_size(current_database()) / 1048576.0, 2), count(*),
           (SELECT count(*) FROM inventory.inventory_balance WHERE on_hand_qty < 0),
           (SELECT count(*) FROM app.idempotency_record)
      FROM summed FULL JOIN balance USING (loc, lot_id)
     WHERE coalesce(summed.qty, 0) <> coalesce(balance.qty, 0)
       AND NOT (coalesce(balance.qty, 0) = 0 AND coalesce(balance.shipped, false))`).map(Number);
  return { dbSizeMb, ledgerMismatch, negativeBalances, idempotencyRows };
}

function runDay(planOffset) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [day], {
      env: dayEnv(process.env, planOffset),
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let summary = null;
    createInterface({ input: child.stdout }).on('line', (line) => {
      console.log(line);
      if (!line.startsWith('SUMMARY ')) return;
      try {
        summary = JSON.parse(line.slice('SUMMARY '.length));
      } catch {
        console.error('SUMMARY를 읽지 못했습니다.');
      }
    });
    child.on('error', (error) => console.error(error.message));
    child.on('close', (code) => resolve({ exitCode: code ?? 1, summary }));
  });
}

const count = Number(process.argv[2]);
const name = process.argv[3];
if (!Number.isSafeInteger(count) || count < 1 || !name || /[/\\]/.test(name)) {
  throw new Error('사용법: node scripts/load/soak.mjs <회차수> <이름>');
}
mkdirSync('.load/results', { recursive: true });
const file = `.load/results/soak-${name}.jsonl`;
writeFileSync(file, '', { flag: 'wx' });
const records = [];
for (let round = 1; round <= count; round += 1) {
  const [today, maxPlanDate] = sql(`
    SELECT (now() AT TIME ZONE timezone_code)::date, (SELECT max(plan_date) FROM planning.production_plan)
      FROM mdm.plant WHERE plant_code = 'PL11'`);
  const planOffset = nextOffset(maxPlanDate || null, today);
  const start = Date.now();
  const startedAt = new Date(start).toISOString();
  const { exitCode, summary } = await runDay(planOffset);
  const seconds = (Date.now() - start) / 1000;
  const record = { round, planOffset, startedAt, seconds, exitCode, summary, apiRssMb: apiRssMb(), ...metrics() };
  appendFileSync(file, JSON.stringify(record) + '\n');
  records.push(record);
  console.log(`${round}/${count}회차 기록 완료 · ${file}`);
}
console.log(JSON.stringify(judgeRounds(records)));
