#!/usr/bin/env bash
#
# 현장 DB 가 어떤 질의에 시간을 쓰는지 본다 — pg_stat_statements (성능 계획 #1395 0-1).
#
# 사용법(배포 디렉터리에서):
#   ./top-queries.sh            총 시간 순 상위 20개
#   ./top-queries.sh mean       평균 시간 순
#   ./top-queries.sh calls      호출 수 순
#   ./top-queries.sh --reset    통계를 0 으로 — 고치기 전후를 견줄 때
#   LIMIT=50 ./top-queries.sh   개수 바꾸기
#
# postgres 가 pg_stat_statements 를 올린 채로 떠 있어야 한다(docker-compose.prod.yml 의
# shared_preload_libraries). 안 올라가 있으면 안내만 하고 끝난다.
#
# 확장은 Prisma 가 보지 않는 `perf` 스키마에 둔다 — 스키마 비교(마이그레이션)에 섞이지 않게.
#
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$SCRIPT_DIR}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-.env.prod}"
LIMIT="${LIMIT:-20}"

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

case "${1:-total}" in
  total) ORDER=total_exec_time ;;
  mean) ORDER=mean_exec_time ;;
  calls) ORDER=calls ;;
  --reset) ORDER= ;;
  *) die "모르는 인자: $1 (total | mean | calls | --reset)" ;;
esac
[[ "$LIMIT" =~ ^[0-9]+$ ]] || die "LIMIT 은 숫자여야 합니다: $LIMIT"

cd "$APP_DIR"
[[ -f "$ENV_FILE" ]] || die "$APP_DIR/$ENV_FILE 이 없습니다."
# deploy.sh 와 같은 방식으로 읽는다 — POSTGRES_USER · POSTGRES_DB 만 쓴다.
# shellcheck disable=SC1090
. "./$ENV_FILE"
[[ -n "${POSTGRES_USER:-}" && -n "${POSTGRES_DB:-}" ]] || die "$ENV_FILE 에 POSTGRES_USER · POSTGRES_DB 가 없습니다."

psql_() {
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres \
    psql -X -q -v ON_ERROR_STOP=1 -P pager=off -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"
}

preload=$(psql_ -At -c 'SHOW shared_preload_libraries') || die "postgres 에 접속하지 못했습니다."
if [[ ",${preload// /}," != *,pg_stat_statements,* ]]; then
  die "postgres 가 pg_stat_statements 없이 떠 있습니다 — postgres 를 다시 만들어야 합니다(deploy/RELEASE.md 「postgres 설정 바꾸기」)."
fi

psql_ -c 'SET client_min_messages = warning' \
  -c 'CREATE SCHEMA IF NOT EXISTS perf' -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA perf'

if [[ -z "$ORDER" ]]; then
  psql_ -At -c 'SELECT perf.pg_stat_statements_reset()' >/dev/null
  printf '%s\n' '통계를 0 으로 되돌렸습니다.'
  exit 0
fi

psql_ -At -c "SELECT '통계 시작(UTC): ' || to_char(stats_reset, 'YYYY-MM-DD HH24:MI') FROM perf.pg_stat_statements_info"
psql_ -c "
  SELECT round(s.total_exec_time::numeric / 1000, 1)                AS total_s,
         s.calls,
         round(s.mean_exec_time::numeric, 1)                        AS mean_ms,
         round(s.max_exec_time::numeric, 1)                         AS max_ms,
         s.rows,
         round((s.blk_read_time + s.blk_write_time)::numeric / 1000, 1) AS io_s,
         s.queryid,
         left(regexp_replace(s.query, '\s+', ' ', 'g'), 160)        AS query
    FROM perf.pg_stat_statements s
    JOIN pg_database d ON d.oid = s.dbid
   WHERE d.datname = current_database()
   ORDER BY s.${ORDER} DESC
   LIMIT ${LIMIT}"
