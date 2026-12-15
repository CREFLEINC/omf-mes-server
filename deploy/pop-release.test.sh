#!/usr/bin/env bash
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }

cd "$(dirname "${BASH_SOURCE[0]}")/.."
compose=(docker compose -f docker-compose.yml --profile ota)
[[ -n "$("${compose[@]}" ps -q api)" ]] || die 'api 컨테이너 없음'
root=/var/lib/omf-mes/pop-releases
in_api=("${compose[@]}" exec -T -u node api)
"${in_api[@]}" sh -ec '
  cd "$1"
  [ "$POP_RELEASE_STORAGE_ROOT" = "$1" ] && mountpoint -q "$1" || exit 1
  [ ! -e latest.json ] || exit 1
  set -- omf-mes-pop-*.exe
  [ ! -e "$1" ]
' sh "$root" || die '마운트된 빈 로컬 POP 릴리스 볼륨이 필요합니다.'

work=$(mktemp -d)
cleanup() {
  "${in_api[@]}" sh -c 'rm -f -- "$1"/latest.json "$1"/omf-mes-pop-*.exe' sh "$root" || true
  rm -rf -- "$work"
}
trap cleanup EXIT

fixture() {
  local build_id="$1" bad_hash="${2:-false}"
  printf 'MZ\000가짜 설치 파일 %s\n' "$build_id" > "$work/pop.exe"
  node - "$work/pop.exe" "$build_id" "$bad_hash" > "$work/release.json" <<'NODE'
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const [path, buildId, badHash] = process.argv.slice(2);
const bytes = readFileSync(path);
console.log(JSON.stringify({
  buildId,
  versionName: '0.1.0',
  sha256: badHash === 'true' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
  sizeBytes: bytes.length,
}));
NODE
}

upload() { ./deploy/pop-release.sh "$work/pop.exe" "$work/release.json" --local --yes; }
latest() { "${in_api[@]}" cat "$root/latest.json"; }
field() {
  latest | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1"
}
files() { "${in_api[@]}" sh -ec 'cd "$1"; printf "%s\n" omf-mes-pop-*.exe' sh "$root"; }

fixture main-a-1
upload
[[ "$(field buildId)" == main-a-1 ]] || die 'main-a-1 이 최신이어야 합니다.'
"${in_api[@]}" cat "$root/omf-mes-pop-main-a-1.exe" | cmp - "$work/pop.exe" ||
  die 'main-a-1 설치 파일 바이트가 다릅니다.'

status=0
upload || status=$?
[[ "$status" == 2 ]] || die '같은 buildId 재등록은 종료 코드 2여야 합니다.'

latest > "$work/before.json"
fixture main-b-2 true
status=0
upload || status=$?
[[ "$status" == 1 ]] || die '해시 오류는 종료 코드 1이어야 합니다.'
latest | cmp - "$work/before.json" || die '해시가 틀리면 latest.json을 바꾸면 안 됩니다.'

for build_id in main-b-2 main-c-3 main-d-4; do
  fixture "$build_id"
  upload
done
[[ "$(files)" == $'omf-mes-pop-main-b-2.exe\nomf-mes-pop-main-c-3.exe\nomf-mes-pop-main-d-4.exe' ]] ||
  die '설치 파일은 지금 판과 앞 두 판(b · c · d)만 남아야 합니다.'

# 되돌리기 — 지금과 다른 옛 buildId 는 다시 올릴 수 있다.
fixture main-a-1
upload
[[ "$(field buildId)" == main-a-1 ]] || die '되돌린 main-a-1 이 최신이어야 합니다.'
[[ "$(files)" == $'omf-mes-pop-main-a-1.exe\nomf-mes-pop-main-c-3.exe\nomf-mes-pop-main-d-4.exe' ]] ||
  die '되돌린 뒤에는 a · c · d 만 남아야 합니다.'
printf '%s\n' 'POP 릴리스 시험 6개 통과'
