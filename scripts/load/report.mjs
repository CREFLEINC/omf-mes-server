// run.mjs 결과(.load/results/*.json)를 기준선 보고서의 표로 묶는다(성능 계획 #1395 0-3b).
//
//   node scripts/load/report.mjs d30 d180 d263 > 표.md     이름 순서가 열 순서
import { existsSync, readFileSync } from 'node:fs';

const labels = process.argv.slice(2);
if (labels.length === 0) throw new Error('쓰는 법: node scripts/load/report.mjs <이름>…');
const SCENARIOS = [['normal', '평소'], ['rush', '교대 시작'], ['triple', '3배']];

const load = (label, scenario) => {
  const file = `.load/results/${label}-${scenario}.json`;
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};
const ms = (value) => (value === undefined ? '-' : value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`);
const errorsOf = (result) => Object.entries(result.failures)
  .filter(([key]) => !key.startsWith('GET /app/sessions/current'))
  .reduce((sum, [, n]) => sum + n, 0);
const timeoutsOf = (result) => Object.entries(result.failures).filter(([key]) => key.endsWith('→ 0')).reduce((sum, [, n]) => sum + n, 0);

const out = [];
out.push('## 한눈에', '', `| 시나리오 | 항목 | ${labels.join(' | ')} |`, `|---|---|${labels.map(() => '---').join('|')}|`);
for (const [scenario, name] of SCENARIOS) {
  const results = labels.map((label) => load(label, scenario));
  if (results.every((r) => !r)) continue;
  const cell = (fn) => results.map((r) => (r ? fn(r) : '-')).join(' | ');
  out.push(`| ${name} | 요청(초당) | ${cell((r) => `${r.requests}(${r.perSecond})`)} |`);
  out.push(`| | 오류 · 그중 시간 초과 | ${cell((r) => `${errorsOf(r)} · ${timeoutsOf(r)}`)} |`);
  out.push(`| | 가장 느린 경로 p95 | ${cell((r) => `${ms(r.routes[0]?.p95)} ${r.routes[0]?.route ?? ''}`)} |`);
  out.push(`| | API CPU 평균/최대 | ${cell((r) => `${r.cpu.apiAvg}% / ${r.cpu.apiPeak}%`)} |`);
  out.push(`| | DB VM 부하 평균/최대 | ${cell((r) => `${r.cpu.dbAvg} / ${r.cpu.dbPeak}`)} |`);
}
out.push('');

for (const [scenario, name] of SCENARIOS) {
  const results = labels.map((label) => load(label, scenario));
  if (results.every((r) => !r)) continue;
  const routes = new Map();
  results.forEach((r, i) => r?.routes.forEach((row) => {
    if (!routes.has(row.route)) routes.set(row.route, labels.map(() => undefined));
    routes.get(row.route)[i] = row;
  }));
  const last = results.length - 1;
  const ordered = [...routes].sort((a, b) => (b[1][last]?.p95 ?? 0) - (a[1][last]?.p95 ?? 0));
  out.push(`## ${name} — 경로별 p95 (클라이언트에서 잰 값 · 마지막 열 느린 순)`, '');
  out.push(`| 경로 | ${labels.join(' | ')} | 건수(마지막) |`, `|---|${labels.map(() => '---').join('|')}|---|`);
  for (const [route, cols] of ordered) out.push(`| ${route} | ${cols.map((c) => ms(c?.p95)).join(' | ')} | ${cols[last]?.count ?? '-'} |`);
  out.push('');
}

const final = labels.at(-1);
for (const [scenario, name] of SCENARIOS) {
  const r = load(final, scenario);
  if (!r) continue;
  out.push(`## ${name} · ${final} — 쓰기 경로 (서버 1분 요약 · p95 는 분별 최댓값)`, '');
  out.push('| 경로 | 건수 | 오류 | p95 | 최대 |', '|---|---|---|---|---|');
  for (const w of r.writes.slice(0, 12)) out.push(`| ${w.route} | ${w.count} | ${w.errors} | ${ms(w.p95)} | ${ms(w.max)} |`);
  out.push('', `## ${name} · ${final} — DB 상위 질의 (총 시간 순)`, '');
  out.push('| 호출 | 총 시간 | 평균 | 최대 | 질의 앞부분 |', '|---|---|---|---|---|');
  for (const q of r.statements.slice(0, 10)) {
    out.push(`| ${q.calls} | ${ms(q.totalMs)} | ${ms(q.meanMs)} | ${ms(q.maxMs)} | \`${q.query.replaceAll('|', '¦').slice(0, 110)}\` |`);
  }
  out.push('');
}
console.log(out.join('\n'));
