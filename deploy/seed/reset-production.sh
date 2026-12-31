#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
[[ -f docker-compose.prod.yml ]] || cd ..
apply=true
if [[ $# == 1 && $1 == --dry-run ]]; then apply=false
elif [[ $# != 0 ]]; then echo '사용법: reset-production.sh [--dry-run]' >&2; exit 2
fi
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_NAME:-} == captain-System-Product-Name ]] ||
  { echo '테스트 서버 전용 러너에서만 실행할 수 있습니다.' >&2; exit 1; }
set -a
. ./.env.prod
set +a
[[ ${LOG_TZ:-} == Asia/Seoul ]] || exit 1
sql=seed/reset-production.sql
[[ -f $sql ]] || sql=deploy/seed/reset-production.sql
docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T postgres \
  psql -Xq -U "${POSTGRES_USER:?}" -d "${POSTGRES_DB:?}" -v apply="$apply" < "$sql"
