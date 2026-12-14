#!/usr/bin/env bash
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }

next_manifest() {
  node - "$@" <<'NODE'
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const [root, release] = process.argv.slice(2);
const { versionCode, versionName, sha256, sizeBytes, required } = JSON.parse(release);

let current = { versionCode: 0 };
try {
  current = JSON.parse(readFileSync(join(root, 'latest.json'), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') {
    console.error('latest.json을 읽을 수 없습니다.');
    process.exit(1);
  }
}
const minimum = current?.minRequiredVersionCode ?? 0;
if (!Number.isSafeInteger(current?.versionCode) || current.versionCode < 0 ||
    !Number.isSafeInteger(minimum) || minimum < 0 || minimum > current.versionCode) {
  console.error('latest.json의 버전 정보가 잘못되었습니다.');
  process.exit(1);
}
if (versionCode <= current.versionCode) {
  console.error('versionCode는 현재 버전보다 커야 합니다.');
  process.exit(2);
}
console.log(JSON.stringify({
  versionCode, versionName, sha256, sizeBytes, required,
  minRequiredVersionCode: required ? versionCode : minimum,
  publishedAt: new Date().toISOString(),
  fileName: 'omf-mes-mobile-' + versionCode + '.apk',
}));
NODE
}

publish_in_container() {
  local root="$1" release="$2" stage="$3" version="$4" expected_hash="$5"
  local manifest actual_hash
  cd "$root"
  umask 077
  # 두 색이 같은 볼륨을 쓰므로 반영 직전 버전 검사와 파일 교체를 함께 잠근다.
  exec 9>.publish.lock
  flock 9
  manifest=$(next_manifest "$root" "$release")
  actual_hash=$(sha256sum < "$stage/apk")
  [[ "${actual_hash%% *}" == "$expected_hash" ]] || die '컨테이너 APK SHA-256 불일치'

  local file="omf-mes-mobile-$version.apk"
  chmod 0600 "$stage/apk"
  printf '%s\n' "$manifest" > "$stage/latest.json.tmp"
  mv -fT -- "$stage/apk" "$file"
  if ! mv -fT -- "$stage/latest.json.tmp" latest.json; then
    rm -f -- "$file"
    return 1
  fi

  printf '%s\n' omf-mes-mobile-*.apk |
    awk '/^omf-mes-mobile-[0-9]+[.]apk$/' |
    sort -t- -k4,4nr |
    awk -F- -v current="$version" '$4+0 > current || ++kept > 3' |
    xargs -r rm -f --
  printf '모바일 릴리스 반영 완료 (versionCode %s)\n' "$version"
}

on_host() (
  set -euo pipefail
  action="$1"
  shift
  case "$action" in
    check) docker ps >/dev/null 2>&1 || die 'docker 권한 없음'; return ;;
    make-temp) mktemp -d /tmp/omf-mobile-release.XXXXXXXX; return ;;
    clean-temp) rm -f -- "$1/apk"; rmdir -- "$1"; return ;;
  esac

  mode="$1" repo="$2" release="$3"
  root=/var/lib/omf-mes/mobile-releases
  if [[ "$mode" == local ]]; then
    cd "$repo"
    compose=(docker compose -f docker-compose.yml --profile ota)
    service=api
  else
    app_dir=$(docker ps --filter label=com.docker.compose.project=omf-mes \
      --filter label=com.docker.compose.service=proxy \
      --format '{{.Label "com.docker.compose.project.working_dir"}}')
    [[ "$app_dir" == /* && "$app_dir" != *$'\n'* ]] || die '운영 Compose 배포 디렉터리를 찾을 수 없습니다.'
    cd "$app_dir"
    export DOCKER_CONFIG="${DOCKER_CONFIG:-$app_dir/.docker}"
    compose=(docker compose -f docker-compose.prod.yml --env-file .env.prod)
    # deploy.sh와 같은 upstream 파일에서 켜진 색을 읽는다.
    service=$(grep -m1 -oE 'api-(blue|green):' proxy/active/upstream.conf 2>/dev/null | sed 's/:$//' || true)
    [[ "$service" == api-blue || "$service" == api-green ]] || die '활성 api 색을 확인할 수 없습니다.'
  fi

  cid=$("${compose[@]}" ps -q "$service")
  [[ -n "$cid" ]] || die 'api 컨테이너 없음'
  in_api=("${compose[@]}" exec -T "$service")
  "${in_api[@]}" sh -ec '[ "$MOBILE_RELEASE_STORAGE_ROOT" = "$1" ] && mountpoint -q "$1"' sh "$root" ||
    die 'api 컨테이너에 모바일 릴리스 볼륨이 연결되지 않았습니다.'

  if [[ "$action" == inspect ]]; then
    printf '대상 api %s\n' "$service" >&2
    {
      declare -f next_manifest
      printf 'next_manifest "$@"\n'
    } | "${in_api[@]}" bash -s -- "$root" "$release"
    return
  fi

  apk="$4" version="$5" expected_hash="$6"
  stage=$("${in_api[@]}" mktemp -d "$root/.upload.XXXXXXXX")
  trap '"${in_api[@]}" rm -rf -- "$stage" || true' EXIT
  "${in_api[@]}" sh -c 'umask 077; cat > "$1"' sh "$stage/apk" < "$apk"
  {
    declare -f die next_manifest publish_in_container
    printf 'set -euo pipefail\npublish_in_container "$@"\n'
  } | "${in_api[@]}" bash -s -- "$root" "$release" "$stage" "$version" "$expected_hash"
)

run_on_host() {
  if [[ "$mode" == local ]]; then
    on_host "$@"
  else
    {
      declare -f die next_manifest publish_in_container on_host
      printf 'on_host'
      printf ' %q' "$@"
      printf '\n'
    } | ssh -T -- "$target" 'bash -s'
  fi
}

usage() { die '사용법: deploy/mobile-release.sh <apk> <release.json> (<ssh-대상> | --local) [--dry-run] [--yes]'; }

[[ $# -ge 3 && $# -le 5 ]] || usage
apk="$1" release_json="$2" target="$3"
shift 3
dry_run=false
yes=false
for flag in "$@"; do
  case "$flag" in
    --dry-run) dry_run=true ;;
    --yes) yes=true ;;
    *) usage ;;
  esac
done
mode=ssh
case "$target" in
  --local) mode=local ;;
  ''|-*) die 'SSH 대상을 지정하세요.' ;;
esac
if [[ "$dry_run" == false && "$yes" == false && ! -t 0 ]]; then
  die '표준입력이 터미널이 아닙니다. 반영하려면 --yes를 지정하세요.'
fi
run_on_host check

repo=
if [[ "$mode" == local ]]; then
  repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
fi
[[ -f "$apk" && -f "$release_json" ]] || die 'APK와 release.json 파일을 확인하세요.'
[[ "$apk" == /* ]] || apk="$PWD/$apk"
release=$(node - "$apk" "$release_json" <<'NODE'
const { createHash } = require('node:crypto');
const { createReadStream, readFileSync, statSync } = require('node:fs');
const [apk, manifestPath] = process.argv.slice(2);

async function validate() {
  let release;
  try {
    release = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('release.json을 읽을 수 없습니다.');
  }
  const { versionCode, versionName, sha256, sizeBytes, required } = release ?? {};
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 ||
      typeof versionName !== 'string' || typeof required !== 'boolean' ||
      !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 ||
      typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('release.json 형식 오류');
  }
  if (statSync(apk).size !== sizeBytes) throw new Error('APK 크기 불일치');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(apk)) hash.update(chunk);
  if (hash.digest('hex') !== sha256) throw new Error('APK SHA-256 불일치');
  console.log(JSON.stringify({ versionCode, versionName, sha256, sizeBytes, required }));
}
validate().catch((error) => {
  console.error('릴리스 검증 실패 · ' + error.message);
  process.exitCode = 1;
});
NODE
)

# 버전과 필수 갱신 기준을 업로드 전에 확인한다.
preview=$(run_on_host inspect "$mode" "$repo" "$release")
if [[ "$dry_run" == true ]]; then
  printf '%s\n' 'dry-run 검증 완료' "$preview"
  exit 0
fi

read -r version expected_hash required < <(node -e '
  const { versionCode, sha256, required } = JSON.parse(process.argv[1]);
  console.log(versionCode, sha256, required);
' "$preview")
printf '반영 대상 %s · versionCode %s · required %s\n' "$target" "$version" "$required" >&2
if [[ "$yes" == false ]]; then
  printf '모바일 릴리스를 반영하시겠습니까? [y/N] ' >&2
  if ! IFS= read -r answer || [[ "$answer" != y ]]; then
    die '모바일 릴리스 반영을 취소했습니다.'
  fi
fi
if [[ "$mode" == ssh ]]; then
  remote_dir=$(run_on_host make-temp)
  [[ "$remote_dir" =~ ^/tmp/omf-mobile-release\.[a-zA-Z0-9]{8}$ ]] || die '서버 임시 경로를 확인할 수 없습니다.'
  trap 'run_on_host clean-temp "$remote_dir" || true' EXIT
  scp -- "$apk" "$target:$remote_dir/apk"
  apk="$remote_dir/apk"
fi
run_on_host publish "$mode" "$repo" "$release" "$apk" "$version" "$expected_hash"
