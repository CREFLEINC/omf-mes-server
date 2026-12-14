#!/usr/bin/env bash
#
# 부하 시험용 DB·서버 (성능 계획 #1395 0-3). 개발자 노트북 전용 — 현장·72·omf_mes 를 건드리지 않는다.
#
#   scripts/load/load-db.sh up       postgres 를 띄운다(운영 compose 의 postgres 정의 그대로 · 포트 55434)
#   scripts/load/load-db.sh init     DB 를 비우고 마이그레이션 → 표준 시드 → 시나리오 시드 → 현장 규모 기준정보
#   scripts/load/load-db.sh server   이 DB 에 붙은 API 를 띄운다(포트 3196 · 먼저 pnpm run build)
#   scripts/load/load-db.sh down     API·postgres 를 멈춘다(데이터는 볼륨에 남는다)
#   scripts/load/load-db.sh status   크기·여유 디스크
#
# 1년 치 만들기: init → server → node scripts/load/day.mjs(하루 견본) → node scripts/load/clone-days.mjs 365
#
# ⛔ docker-compose.prod.yml 에 `name: omf-mes` 가 박혀 있어 프로젝트 이름을 꼭 따로 준다 —
#    빼면 이 PC 의 옛 로컬 배포 스택(omf-mes)의 postgres 를 다시 만든다.
#
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export COMPOSE_PROJECT_NAME=omf-mes-load
export POSTGRES_USER=omf POSTGRES_PASSWORD=load POSTGRES_DB=omf_mes JWT_SECRET=load-test-only-secret-not-for-production-use
LOAD_DB_PORT="${LOAD_DB_PORT:-55434}"
LOAD_API_PORT="${LOAD_API_PORT:-3196}"
ADMIN_PASSWORD="${LOAD_ADMIN_PASSWORD:-load-admin-1234}"
DATABASE_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@localhost:${LOAD_DB_PORT}/${POSTGRES_DB}?schema=public"
STATE_DIR="${LOAD_STATE_DIR:-$ROOT/.load}"
SEED="$ROOT/deploy/seed"

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

override() {
  mkdir -p "$STATE_DIR"
  printf "services:\n  postgres:\n    ports: !override\n      - '%s:5432'\n" "$LOAD_DB_PORT" > "$STATE_DIR/ports.yml"
  printf '%s' "$STATE_DIR/ports.yml"
}

compose() {
  docker compose -f "$ROOT/docker-compose.prod.yml" -f "$(override)" "$@"
}

psql_() {
  compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "$@"
}

seed_sql() {
  printf '  %s\n' "$(basename "$1")"
  psql_ -d "$POSTGRES_DB" -v apply=true < "$1" > "$STATE_DIR/seed.log" 2>&1 || {
    tail -20 "$STATE_DIR/seed.log" >&2
    die "$(basename "$1") 적재 실패"
  }
}

case "${1:-}" in
  up)
    compose up -d --no-deps --wait postgres
    ;;
  init)
    compose ps --status running postgres | grep -q postgres || die "먼저 up"
    psql_ -d postgres -c "DROP DATABASE IF EXISTS \"$POSTGRES_DB\" WITH (FORCE)" -c "CREATE DATABASE \"$POSTGRES_DB\""
    (cd "$ROOT" && DATABASE_URL="$DATABASE_URL" pnpm exec prisma migrate deploy > "$STATE_DIR/migrate.log" 2>&1) \
      || { tail -20 "$STATE_DIR/migrate.log" >&2; die "마이그레이션 실패"; }
    (cd "$ROOT" && DATABASE_URL="$DATABASE_URL" ADMIN_INITIAL_PASSWORD="$ADMIN_PASSWORD" pnpm exec prisma db seed > "$STATE_DIR/app-seed.log" 2>&1) \
      || { tail -20 "$STATE_DIR/app-seed.log" >&2; die "표준 시드 실패"; }
    printf '시드:\n'
    for file in mes-initial-data.sql mes-scenario-data.sql mes-scenario-plan-wo-01.sql mes-scenario-pick-wip-01.sql \
      mes-pl11-line-equipment-mold.sql; do
      seed_sql "$SEED/$file"
    done
    seed_sql "$ROOT/scripts/load/scale-masters.sql"
    printf '끝 — admin / %s\n' "$ADMIN_PASSWORD"
    ;;
  server)
    [[ -f "$ROOT/dist/main.js" ]] || die "먼저 pnpm run build"
    cd "$ROOT"
    exec env PORT="$LOAD_API_PORT" DATABASE_URL="$DATABASE_URL" JWT_SECRET="$JWT_SECRET" \
      ERP_SYNC_ENABLED=false ERP_SEND_ENABLED=false node dist/main
    ;;
  down)
    compose stop postgres
    ;;
  status)
    psql_ -d "$POSTGRES_DB" -At -c "SELECT 'DB 크기: ' || pg_size_pretty(pg_database_size(current_database()))"
    df -h "$HOME" | awk 'NR==2 {print "노트북 여유 디스크: " $4}'
    ;;
  *)
    die "사용법: $0 up | init | server | down | status"
    ;;
esac
