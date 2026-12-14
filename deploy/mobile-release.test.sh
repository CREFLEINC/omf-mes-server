#!/usr/bin/env bash
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }

cd "$(dirname "${BASH_SOURCE[0]}")/.."
compose=(docker compose -f docker-compose.yml --profile ota)
[[ -n "$("${compose[@]}" ps -q api)" ]] || die 'api 컨테이너 없음'
root=/var/lib/omf-mes/mobile-releases
in_api=("${compose[@]}" exec -T -u node api)
"${in_api[@]}" sh -ec '
  cd "$1"
  [ "$MOBILE_RELEASE_STORAGE_ROOT" = "$1" ] && mountpoint -q "$1" || exit 1
  [ ! -e latest.json ] || exit 1
  set -- omf-mes-mobile-*.apk
  [ ! -e "$1" ]
' sh "$root" || die '마운트된 빈 로컬 모바일 릴리스 볼륨이 필요합니다.'

work=$(mktemp -d)
cleanup() {
  "${in_api[@]}" rm -f -- "$root/latest.json" \
    "$root/omf-mes-mobile-"{2,3,4,5,6}.apk || true
  rm -rf -- "$work"
}
trap cleanup EXIT

fixture() {
  local version="$1" required="$2" bad_hash="${3:-false}"
  printf '\000가짜 APK %s\n' "$version" > "$work/app.apk"
  node - "$work/app.apk" "$version" "$required" "$bad_hash" > "$work/release.json" <<'NODE'
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const [path, version, required, badHash] = process.argv.slice(2);
const bytes = readFileSync(path);
console.log(JSON.stringify({
  versionCode: Number(version),
  versionName: 'test-' + version,
  sha256: badHash === 'true' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
  sizeBytes: bytes.length,
  required: required === 'true',
}));
NODE
}

upload() { ./deploy/mobile-release.sh "$work/app.apk" "$work/release.json" --local --yes; }
latest() { "${in_api[@]}" cat "$root/latest.json"; }
field() {
  latest | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1"
}

fixture 2 false
upload
[[ "$(field versionCode)" == 2 ]] || die 'v2가 최신 버전이어야 합니다.'
"${in_api[@]}" cat "$root/omf-mes-mobile-2.apk" | cmp - "$work/app.apk" ||
  die 'v2 APK 바이트가 다릅니다.'

status=0
upload || status=$?
[[ "$status" == 2 ]] || die 'v2 재등록은 종료 코드 2여야 합니다.'

fixture 3 true
upload
[[ "$(field minRequiredVersionCode)" == 3 ]] || die '필수 v3의 최소 버전은 3이어야 합니다.'

fixture 4 false
upload
[[ "$(field minRequiredVersionCode)" == 3 ]] || die '선택 v4도 최소 버전 3을 유지해야 합니다.'

latest > "$work/before.json"
fixture 5 false true
status=0
upload || status=$?
[[ "$status" == 1 ]] || die '해시 오류는 종료 코드 1이어야 합니다.'
latest | cmp - "$work/before.json" || die '해시가 틀리면 latest.json을 바꾸면 안 됩니다.'

fixture 5 false
upload
fixture 6 false
upload
files=$("${in_api[@]}" sh -ec 'cd "$1"; printf "%s\n" omf-mes-mobile-*.apk' sh "$root")
[[ "$files" == $'omf-mes-mobile-4.apk\nomf-mes-mobile-5.apk\nomf-mes-mobile-6.apk' ]] ||
  die 'APK는 v4 · v5 · v6만 남아야 합니다.'
printf '%s\n' '모바일 릴리스 시험 6개 통과'
