#!/usr/bin/env bash
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }

next_manifest() {
  node - "$@" <<'NODE'
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const [root, release] = process.argv.slice(2);
const { buildId, versionName, sha256, sizeBytes } = JSON.parse(release);

let current = null;
try {
  current = JSON.parse(readFileSync(join(root, 'latest.json'), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') {
    console.error('latest.json을 읽을 수 없습니다.');
    process.exit(1);
  }
}
console.error('현재 buildId ' + (current?.buildId ?? '없음'));
// POP 은 buildId 가 자기 것과 «다르면» 새 판으로 본다. 같은 값을 다시 올리면 아무 단말도 받지 않는다.
if (current?.buildId === buildId) {
  console.error('지금 올라가 있는 buildId와 같습니다.');
  process.exit(2);
}
console.log(JSON.stringify({
  buildId, versionName, sha256, sizeBytes,
  publishedAt: new Date().toISOString(),
  fileName: 'omf-mes-pop-' + buildId + '.exe',
}));
NODE
}

publish_in_container() {
  local root="$1" release="$2" stage="$3" build_id="$4" expected_hash="$5"
  local manifest actual_hash
  cd "$root"
  umask 077
  # 두 색이 같은 볼륨을 쓰므로 반영 직전 판 검사와 파일 교체를 함께 잠근다.
  exec 9>.publish.lock
  flock 9
  manifest=$(next_manifest "$root" "$release")
  actual_hash=$(sha256sum < "$stage/installer")
  [[ "${actual_hash%% *}" == "$expected_hash" ]] || die '컨테이너 설치 파일 SHA-256 불일치'

  local file="omf-mes-pop-$build_id.exe"
  chmod 0600 "$stage/installer"
  printf '%s\n' "$manifest" > "$stage/latest.json.tmp"
  mv -fT -- "$stage/installer" "$file"
  if ! mv -fT -- "$stage/latest.json.tmp" latest.json; then
    rm -f -- "$file"
    return 1
  fi

  # 지금 판과 그 앞 두 판(올린 시각 순)만 남긴다. 되돌릴 때는 남은 파일이 아니라 옛 빌드를 다시 올린다.
  ls -t -- omf-mes-pop-*.exe |
    awk -v current="$file" '/^omf-mes-pop-[0-9A-Za-z._-]+[.]exe$/ && $0 != current && ++kept > 2' |
    xargs -r rm -f --
  printf 'POP 릴리스 반영 완료 (buildId %s)\n' "$build_id"
}

on_host() (
  set -euo pipefail
  action="$1"
  shift
  case "$action" in
    check) docker ps >/dev/null 2>&1 || die 'docker 권한 없음'; return ;;
    make-temp) mktemp -d /tmp/omf-pop-release.XXXXXXXX; return ;;
    clean-temp) rm -f -- "$1/installer"; rmdir -- "$1"; return ;;
  esac

  mode="$1" repo="$2" release="$3"
  root=/var/lib/omf-mes/pop-releases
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
  "${in_api[@]}" sh -ec '[ "$POP_RELEASE_STORAGE_ROOT" = "$1" ] && mountpoint -q "$1"' sh "$root" ||
    die 'api 컨테이너에 POP 릴리스 볼륨이 연결되지 않았습니다.'

  if [[ "$action" == inspect ]]; then
    printf '대상 api %s\n' "$service" >&2
    {
      declare -f next_manifest
      printf 'next_manifest "$@"\n'
    } | "${in_api[@]}" bash -s -- "$root" "$release"
    return
  fi

  installer="$4" build_id="$5" expected_hash="$6"
  stage=$("${in_api[@]}" mktemp -d "$root/.upload.XXXXXXXX")
  trap '"${in_api[@]}" rm -rf -- "$stage" || true' EXIT
  "${in_api[@]}" sh -c 'umask 077; cat > "$1"' sh "$stage/installer" < "$installer"
  {
    declare -f die next_manifest publish_in_container
    printf 'set -euo pipefail\npublish_in_container "$@"\n'
  } | "${in_api[@]}" bash -s -- "$root" "$release" "$stage" "$build_id" "$expected_hash"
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

usage() { die '사용법: deploy/pop-release.sh <설치파일.exe> <release.json> (<ssh-대상> | --local) [--dry-run] [--yes]'; }

[[ $# -ge 3 && $# -le 5 ]] || usage
installer="$1" release_json="$2" target="$3"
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
[[ -f "$installer" && -f "$release_json" ]] || die '설치 파일과 release.json 파일을 확인하세요.'
[[ "$installer" == /* ]] || installer="$PWD/$installer"
release=$(node - "$installer" "$release_json" <<'NODE'
const { createHash } = require('node:crypto');
const { createReadStream, readFileSync, statSync } = require('node:fs');
const [installer, manifestPath] = process.argv.slice(2);

async function validate() {
  let release;
  try {
    release = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('release.json을 읽을 수 없습니다.');
  }
  const { buildId, versionName, sha256, sizeBytes } = release ?? {};
  if (typeof buildId !== 'string' || !/^[0-9A-Za-z._-]{1,64}$/.test(buildId) ||
      typeof versionName !== 'string' ||
      !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 ||
      typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('release.json 형식 오류');
  }
  if (statSync(installer).size !== sizeBytes) throw new Error('설치 파일 크기 불일치');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(installer)) hash.update(chunk);
  if (hash.digest('hex') !== sha256) throw new Error('설치 파일 SHA-256 불일치');
  console.log(JSON.stringify({ buildId, versionName, sha256, sizeBytes }));
}
validate().catch((error) => {
  console.error('릴리스 검증 실패 · ' + error.message);
  process.exitCode = 1;
});
NODE
)

# 같은 buildId 를 다시 올리는지 업로드 전에 확인한다.
preview=$(run_on_host inspect "$mode" "$repo" "$release")
if [[ "$dry_run" == true ]]; then
  printf '%s\n' 'dry-run 검증 완료' "$preview"
  exit 0
fi

read -r build_id expected_hash < <(node -e '
  const { buildId, sha256 } = JSON.parse(process.argv[1]);
  console.log(buildId, sha256);
' "$preview")
printf '반영 대상 %s · buildId %s\n' "$target" "$build_id" >&2
if [[ "$yes" == false ]]; then
  printf 'POP 릴리스를 반영하시겠습니까? [y/N] ' >&2
  if ! IFS= read -r answer || [[ "$answer" != y ]]; then
    die 'POP 릴리스 반영을 취소했습니다.'
  fi
fi
if [[ "$mode" == ssh ]]; then
  remote_dir=$(run_on_host make-temp)
  [[ "$remote_dir" =~ ^/tmp/omf-pop-release\.[a-zA-Z0-9]{8}$ ]] || die '서버 임시 경로를 확인할 수 없습니다.'
  trap 'run_on_host clean-temp "$remote_dir" || true' EXIT
  scp -- "$installer" "$target:$remote_dir/installer"
  installer="$remote_dir/installer"
fi
run_on_host publish "$mode" "$repo" "$release" "$installer" "$build_id" "$expected_hash"
