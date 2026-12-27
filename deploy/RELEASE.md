# 하노이 현장 배포 절차

하노이 공장은 **3교대 24시간 가동**입니다. 무중단 창이 없으므로 현장 배포는 자동화하지 않고, 합의된 시각에 사람이 실행합니다.

## 두 서버의 역할

| | 개발 서버 (한국) | 하노이 운영 서버 |
|---|---|---|
| 배포 경로 | `/opt/omf-mes` | `/opt/omf-mes` |
| `IMAGE_TAG` | `main` | `stable` |
| `LOG_TZ` | `Asia/Seoul` | `Asia/Ho_Chi_Minh` |
| 배포 시점 | main 머지 후 self-hosted runner 가 자동 | 합의된 창에 수동 |
| 반영 대상 | main 브랜치 최신 코드 | `git tag` 로 릴리스한 버전 |
| 목적 | 통합 검증 | 현장 가동 |

`.env.prod` 두 줄 차이입니다. 컨테이너 타임존은 양쪽 모두 UTC 이고, `LOG_TZ` 는 배포 로그를 읽는 사람을 위한 표기용입니다.

## 다운타임

배포는 블루-그린입니다(`docs/deployment.md` 「블루-그린 배포」). 새 쪽 api 가 뜨는 동안 켜진 쪽이
계속 받으므로 **평소 배포는 끊기지 않습니다.**

| 배포 | 끊김 (2026-09-14 실측) |
|---|---|
| 평소 | 없음 — 개발 서버 16,330건 중 실패 0. 리허설에서 reload 순간 keep-alive 경합으로 드물게 한 건(약 15만 건 중 1) |
| **블루-그린 첫 전환**(옛 단일 api → proxy) | 1초 안 — 리허설 95ms. 개발 서버는 nginx 이미지를 늦게 받아 약 6초였고, 지금은 미리 받는다. 하노이는 옛 api 없이 첫 설치부터 블루-그린이라 해당 없음 |
| proxy 정의(이미지·포트·마운트)를 바꾼 배포 | proxy 재생성 몇 초 |
| 파괴적 마이그레이션 | 끊기지는 않지만 새 쪽 기동~드레인 사이 **옛 코드 요청이 실패할 수 있음** — 아래 규칙으로 나눕니다 |
| **postgres 설정**(`command`·`logging`)을 바꾼 배포 | DB 재시작 동안 **모든 요청 실패** — 아래 「postgres 설정 바꾸기」 |

배포 자체는 pull·migrate·새 쪽 부팅으로 1분 안팎 걸립니다. 끊기는 짧은 순간의 요청은 POP 단말이 재시도해야
흡수됩니다 — 마이그레이션 이력에 `work_session_idempotency_key` 가 있으니 **단말 재시도 동작을 확인하세요.**

## 배포 창 고르기

위 표에서 끊김이 있는 배포(첫 전환·proxy 변경·파괴적 마이그레이션)일 때 창을 고릅니다.
3교대라면 교대 전환 시점에 라인이 잠시 멈추는 구간이 있습니다. 그때가 POP 사용이 가장 적습니다.

```
예) 06:00 / 14:00 / 22:00 교대 전환
    → 전환 직전 5~10분 또는 전환 직후 라인 준비 시간
```

현장 관리자와 **어느 교대 경계를 쓸지 미리 합의해 두세요.** 매번 협의하면 배포가 미뤄지고, 미뤄진 변경이 쌓이면 한 번에 큰 배포가 되어 위험이 커집니다. 격주 목요일 22:00 전환 같은 고정 슬롯을 정해두는 편이 낫습니다.

---

## 릴리스 절차

### 0. 최초 구축 — **한 번만** 돈다 (아직 안 했다)

2026-09-10 확인: **하노이에는 DB 가 아직 없다.** 아래는 그 첫 설치 절차이고, 두 번째부터는 §1 로 간다.

⭐ **이미 데이터가 든 DB 에 올리는 것이 아니라 «빈 DB»에 처음 얹는 것**이라, 「기존 행이 새 제약을
어긴다」는 부류의 사고가 원리상 0 이다. 별도 수기 SQL·백필·`NOT VALID` 가 필요 없다.

**검증**: 빈 DB 에 마이그레이션 **79개**를 처음부터 적용해 보았다(2026-09-10 · PostgreSQL 16).
`All migrations have been successfully applied` · 드리프트 **0** · 시드 완주 · 서버 부팅 · `admin` 로그인 200.

```bash
cd /opt/omf-mes
./deploy.sh                    # postgres → migrate(79개) → api-blue → proxy
curl -s localhost:3100/api/health     # {"status":"ok","db":"up"}
```

#### ⛔ 여기서 멈추면 안 된다 — **시드는 «자동으로» 안 돈다**

`docker-compose.prod.yml` 에는 `migrate` 서비스만 있고 **seed 서비스가 없다.** `deploy.sh` 도
시드를 부르지 않는다. 그래서 위까지만 하면 **표는 다 섰는데 행이 거의 없다**:

| | 코드 그룹 | 코드 값 |
|---|:-:|:-:|
| `migrate deploy` **만** | **2** | **18** |
| `db seed` 까지 | **109** | **377** |

⇒ 시드를 빼면 **화면 드롭다운이 전부 비고**, 코드값을 검사하는 오퍼레이션이 **전건 400** 이다.
게다가 계정이 0개라 **아무도 로그인할 수 없다.**

`install-deploy.sh`는 8자 이상의 관리자 비밀번호를 두 번 입력받아 `.env.prod`의
`ADMIN_INITIAL_PASSWORD`에 평문으로 보관한다. 최초 `admin`은 이 값으로 만들어지며 첫 로그인
비밀번호 변경을 강제하지 않는다.

하노이 최초 설치에서는 고객 기초데이터 스크립트를 쓴다. 이 스크립트가 먼저 표준 애플리케이션
시드(`node dist/seed.js`)를 실행한 뒤, 정적 SQL에 포함된 조직·ERP 기준정보를 적재한다.

```bash
./seed/load-mes-initial-data.sh --dry-run
./seed/load-mes-initial-data.sh
```

관리자 초기 비밀번호는 `install-deploy.sh`가 `.env.prod`에 기록한
`ADMIN_INITIAL_PASSWORD`를 사용한다. 고객 검토가 필요한 임시값과 적재 건수는
`seed/README.md`에 있다.

⛔ **`prisma db seed` 를 쓰지 마라.** `prisma.config.ts` 가 `NODE_ENV` 로 갈리는데 `migrate`
서비스에는 그 값이 없어 `ts-node prisma/seed.ts` 로 빠지고, **운영 이미지에는 ts-node 도
`prisma/seed.ts` 도 없다**(런타임 스테이지가 안 복사한다) ⇒ `spawn ts-node ENOENT`.
`node dist/seed.js` 를 직접 부르면 그 갈림을 지나가지 않는다.

시드는 `upsert` 라 **여러 번 돌려도 안전하다.**

#### 그 다음 — 사람이 해야 하는 것 셋

**① 역할별 권한을 준다.** 시드는 `ROLE_SYS_ADMIN` 에만 권한 3개(`W-CO-01`·`W-CO-02`·`W-CO-10`)를
주고 **나머지 세 역할은 권한 0 으로 둔다** — 설계 확정(2026-09-01)대로 **고객이 `W-CO-02` 에서
정하는 것**이기 때문이다. `admin` 으로 로그인해 `W-CO-02` 에서 부여한다.
⚠ 이걸 안 하면 **관리자 말고는 아무도 아무것도 못 한다.**

**② 값이 비어 있는 코드 그룹을 채운다.** 시드가 그룹은 세우고 **값을 0개로 둔 것이 10개**다
(설계팀 회신 대기분 — 전달분 §7-2):

```
DEFECT_RESPONSIBILITY_TYPE   JUDGMENT_TYPE                  LATE_ENTRY_REASON
MAINTENANCE_RESULT_LINE_RESULT  MATERIAL_CHANGE_REASON      PRODUCTION_RESULT_CORRECT_REASON
REINSPECTION_REASON          STOCK_REINSTATEMENT_REASON     STOCK_TRANSFER_REASON
WORK_ORDER_HOLD_REASON
```

⚠ 그리고 **`QUALITY_STATUS` 는 그룹 자체가 없다.** 그 값을 쓰는 화면은 열리지 않는다.

```bash
# 오픈 전 확인 — 빈 그룹이 몇 개인가
docker compose -f docker-compose.prod.yml --env-file .env.prod exec postgres \
  psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc \
  "SELECT g.group_code FROM mdm.code_group g
     LEFT JOIN mdm.code_value v ON v.code_group_id=g.code_group_id AND v.is_active
    WHERE g.is_active GROUP BY g.group_code HAVING count(v.code)=0 ORDER BY 1"
```

**③ `CORS_ORIGINS` 가 비어 있지 않은지 본다.** `install-deploy.sh` 는 `*`(어떤 오리진이든)로
써 넣으므로 대개 그대로 두면 된다. **비어 있으면 CORS 가 꺼진 채 뜨고 브라우저에서 부르는 화면이
전부 막힌다**(#612).

```bash
grep '^CORS_ORIGINS=' /opt/omf-mes/.env.prod      # CORS_ORIGINS=*
```

주소가 확정되면 목록으로 좁힌다 — **재배포 없이 값만 바꾸고 다시 띄우면 된다.**

```bash
# 오리진이다 — 스킴+호스트+포트. 끝에 / 를 붙이지 않는다. 여러 개면 쉼표.
vi /opt/omf-mes/.env.prod        # CORS_ORIGINS=http://mes.crefle.ai,http://192.168.1.50:5173
/opt/omf-mes/deploy.sh
```

⛔⛔ **TLS 를 앞에 두고 `SameSite=None` 으로 가려면 그 «전에» `*` 를 목록으로 좁혀야 한다**(#621).
지금 `*` 가 안전한 것은 쿠키가 `SameSite=Lax` 라 교차 사이트 요청에 안 실리기 때문이다.
⚠ 그때 `http` 와 `https` 가 다른 오리진이라는 점도 함께 걸린다.

---

### 1. 개발 서버에서 검증

main 에 머지된 코드는 이미지 빌드가 끝나는 대로 개발 서버에 자동 반영됩니다(수 분). **최소 하루는 개발 서버에서 돌려보세요.**

```bash
# 개발 서버
cat /opt/omf-mes/DEPLOYED
curl -s localhost:3100/api/health
```

### 2. 릴리스 태그

```bash
cd ~/work/omf-mes-server
git switch main && git pull
git tag v1.2.0
git push origin v1.2.0
```

Actions 가 돌고 Harbor 에 `v1.2.0` 과 `stable` 이 생깁니다.

**확인**: Harbor → `mes` → `mes/backend` → Artifacts 에 두 태그.

### 3. 스키마 변경 여부 확인

```bash
git diff v1.1.0..v1.2.0 --stat -- prisma/migrations/
```

**새 마이그레이션이 있다면** 아래를 추가로 하세요.

- 마이그레이션 SQL 을 직접 읽고 파괴적 변경(컬럼/테이블 삭제, 타입 변경, NOT NULL 추가)이 있는지 확인
- 파괴적 변경이 있으면 **이번 배포는 롤백이 불가능합니다.** `prisma migrate deploy` 는 forward-only 이고, 이미지를 되돌려도 스키마는 되돌아가지 않습니다
- 배포 직전 DB 백업:

```bash
cd /opt/omf-mes
mkdir -p backup
docker compose -f docker-compose.prod.yml --env-file .env.prod \
  exec -T postgres pg_dump -U omf -d omf_mes -Fc \
  > backup/$(date -u +%Y%m%dT%H%M%SZ)-before-v1.2.0.dump
ls -lh backup/
```

**첨부 파일도 함께 뜹니다.** 첨부(창고 도면·공지 첨부·고장 사진)는 DB 밖 이름 있는 볼륨
`omf-mes_attachments` 에 있어 `pg_dump` 에 들지 않습니다. **DB 를 먼저, 볼륨을 다음에** 뜹니다 — 파일은
DB 행보다 먼저 쓰이므로, 이 순서면 덤프에 있는 모든 첨부 행의 파일이 tar 에 들어 있습니다.
켜진 api 컨테이너 안에서 받으므로 sudo 도, 별도 이미지도 필요 없습니다.

```bash
C="docker compose -f docker-compose.prod.yml --env-file .env.prod"
ACTIVE=$(sed -n 's/^active_color=//p' DEPLOYED)
$C exec -T "api-$ACTIVE" tar -C /var/lib/omf-mes/attachments -cf - . \
  | gzip > backup/$(date -u +%Y%m%dT%H%M%SZ)-attachments.tar.gz

# 복원
gunzip -c backup/<파일>-attachments.tar.gz | $C exec -T "api-$ACTIVE" tar -C /var/lib/omf-mes/attachments -xf -
```

### 4. 현장 협의

배포 창을 확정하고 현장에 공지합니다. **작업자가 "서버가 안 된다"고 놀라지 않도록** 미리 알리는 것이 중요합니다.

### 5. 배포

```bash
cd /opt/omf-mes
./rollback.sh v1.2.0
```

> 스크립트 이름이 `rollback.sh` 지만 하는 일은 "`IMAGE_TAG` 를 지정한 값으로 바꾸고 배포"입니다. 특정 버전으로 올릴 때도 이걸 씁니다.
>
> `.env.prod` 의 `IMAGE_TAG=stable` 을 그대로 두고 `./deploy.sh` 만 실행해도 됩니다 — `stable` 이 방금 만든 `v1.2.0` 을 가리키니까요. 다만 **버전을 명시적으로 박아두는 편이 낫습니다.** 나중에 `cat DEPLOYED` 로 "지금 뭐가 돌고 있나"를 봤을 때 `stable` 보다 `v1.2.0` 이 훨씬 유용합니다.

**확인**: 마지막 줄 `===== 배포 완료 =====`

### 6. 동작 확인

```bash
curl -s localhost:3100/api/health
cat /opt/omf-mes/DEPLOYED
```

`git_revision` 이 릴리스 태그의 커밋과 같은지 확인하세요. `image_tag` 만 보면 안 됩니다 — `stable` 은 가변 태그라 무엇을 가리키는지 기록으로 남지 않습니다.

```bash
git rev-list -n1 v1.2.0        # 이 값과 DEPLOYED 의 git_revision 이 같아야 한다
```

**브라우저가 부를 수 있는지도 확인하세요.** 헬스체크는 같은 기계에서 `curl` 로 부르므로 CORS 가
꺼져 있어도 통과합니다 — 화면이 막힌 것은 거기서 안 드러납니다.

```bash
curl -i -X OPTIONS localhost:3100/api/mdm/workers \
  -H 'Origin: http://<관리웹 오리진>' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization'
```

`204` 와 `Access-Control-Allow-Origin` 이 나와야 합니다. **`404` 면 CORS 가 꺼진 것**입니다 —
`.env.prod` 의 `CORS_ORIGINS` 를 보세요(0번 ③). 기동 로그 끝에서도 같은 것을 볼 수 있습니다.

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod logs api-blue api-green | grep CORS
# "CORS 꺼짐" 이면 목록이 비어 있다는 뜻입니다.
```

그리고 **POP 단말 1대에서 실제 트랜잭션을 한 번 돌려보세요.** 헬스체크는 `SELECT 1` 만 하므로 통과해도 업무 로직이 정상이라는 보장은 없습니다.

### 7. 실패 시 롤백

```bash
/opt/omf-mes/rollback.sh v1.1.0
curl -s localhost:3100/api/health
```

`deploy.sh` 는 새 쪽이 헬스체크를 통과하지 못하면 **전환하지 않습니다** — 켜진 쪽이 그대로 서비스합니다. 수동 롤백은 "떴지만 업무 로직이 잘못된" 경우에 쓰며, 이것도 블루-그린으로 끊김 없이 넘어갑니다. 1분도 못 기다릴 때 멈춰 둔 이전 쪽으로 바로 넘기는 법은 `docs/deployment.md` 「블루-그린 배포」에 있습니다.

스키마를 바꾼 릴리스를 되돌리는 경우, 구버전 코드가 신버전 스키마 위에서 돕니다. 컬럼 추가 정도면 대개 무사하지만 파괴적 변경이 있었다면 3번에서 뜬 백업으로 복구해야 합니다.

#### 월별 분할 마이그레이션이 잠금 대기로 실패했을 때 (`P3009`)

`20261213120000_monthly_partitions`(#1395 2-2a)는 재고 거래·거래 줄·W/O 마감 조정·감사 기록 네 표를 잠급니다.
잠금을 5초 안에 못 잡으면 실패하고, 끝날 때까지 재고 게시·감사 기록 쓰기가 기다립니다.

- **교대 전환 때 배포합니다**(위 「배포 창 고르기」). 게시가 적어야 잠금을 바로 잡습니다.
- 실패해도 한 트랜잭션이라 DB 는 이미 되돌아가 있고, 켜진 쪽이 그대로 서비스합니다.
- 다만 Prisma 가 「실패」로 적어 두어 **다음 배포의 migrate 가 `P3009` 로 막힙니다.** 「되돌림」으로 적은 뒤 다시 배포합니다.

```bash
C="docker compose -f docker-compose.prod.yml --env-file .env.prod"
T=v1.2.0                     # 배포하려던 태그 — 이 마이그레이션이 든 이미지로 돌린다
IMAGE_TAG=$T $C run --rm -T migrate node_modules/.bin/prisma migrate status      # 실패한 이름 확인(실패가 있으면 종료 코드 1)
IMAGE_TAG=$T $C run --rm -T migrate node_modules/.bin/prisma migrate resolve --rolled-back 20261213120000_monthly_partitions
./rollback.sh $T
```

그 뒤 월별 칸은 새벽 유지 작업이 3달 앞까지 만듭니다. api 로그에 `DEFAULT 칸 … 에 N행` 경고가 보이면 칸이 없는
먼 미래 날짜로 거래·감사 기록이 들어온 것입니다(`$C logs --since 24h api-blue api-green | grep '새벽 유지'`).

---

## 모바일 앱 올리기

- 담당자 Mac에 Node.js와 SSH/SCP를 준비합니다. 승인된 서명 APK와 같은 빌드에서 생성한 `release.json`을 준비합니다.
- 서버에는 모바일 릴리스 볼륨이 연결된 API가 떠 있어야 합니다. SSH 접속 계정에서 `docker ps`가 동작해야 합니다.
  SSH 대상은 명령 인자나 담당자의 `~/.ssh/config` 별칭으로 지정합니다.
- **하노이 운영 서버에 시험 APK를 올리지 않습니다.** 시험은 아래 로컬 절차로 진행합니다.

서버 저장소에서 먼저 `--dry-run`으로 APK 크기와 SHA-256, 현재 버전보다 높은 `versionCode`,
계산된 `minRequiredVersionCode`를 확인합니다. 검증에 성공하면 같은 인자에서 `--dry-run`을 빼고 실행합니다.
실제 반영은 대상·`versionCode`·`required`를 확인한 뒤 `y`를 입력해야 진행되며, 비대화형 실행에는 `--yes`가 필요합니다.

```bash
deploy/mobile-release.sh /path/to/app.apk /path/to/release.json '<SSH 대상>' --dry-run
deploy/mobile-release.sh /path/to/app.apk /path/to/release.json '<SSH 대상>'
```

필수 릴리스는 `release.json`의 `required`로 지정합니다. 선택 릴리스는 이전 필수 갱신 기준을 이어받습니다.
되돌리려면 옛 코드로 APK를 다시 빌드하고, 현재 배포된 값보다 높은 `versionCode`로 새 릴리스를 올립니다.

로컬 시험은 `JWT_SECRET`을 로컬 `.env` 또는 셸 환경에 설정한 뒤, 빈 모바일 릴리스 볼륨을 사용하는
로컬 Compose의 `api`를 띄워 실행합니다. 직접 로컬 릴리스를 확인할 때는 SSH 대상 자리에 `--local`을 씁니다.
기동 명령에 직접 값을 전달하려면 `JWT_SECRET=... docker compose --profile ota up -d api`처럼 `...`을 로컬 시험용 값으로 바꿉니다.

```bash
docker compose --profile ota run --rm --build api node_modules/.bin/prisma migrate deploy
docker compose --profile ota up -d api
bash deploy/mobile-release.test.sh
```

---

## POP 설치 파일 올리기

POP 은 `GET /app/pop-releases/latest` 의 `buildId` 가 자기 것과 다르면 「새 버전」 단추를 띄우고,
작업자가 누르면 설치 파일을 받아 조용히 설치합니다. 서버에는 공장마다 그 공장 서버를 가리키는 설치 파일을 올립니다.

- 설치 파일(`.exe`)과 같은 빌드에서 만든 `release.json`(`buildId` · `versionName` · `sha256` · `sizeBytes`)을 준비합니다.
- 서버에는 POP 릴리스 볼륨이 연결된 API 가 떠 있어야 합니다. 그 밖의 준비는 모바일 앱 올리기와 같습니다.
- 지금 올라가 있는 것과 같은 `buildId` 는 거절합니다(종료 코드 2). 되돌릴 때는 옛 빌드의 설치 파일과 `release.json` 을 다시 올립니다.
- 볼륨에는 지금 판과 그 앞 두 판의 설치 파일만 남습니다.

```bash
deploy/pop-release.sh /path/to/OMF-MES-POP.exe /path/to/release.json '<SSH 대상>' --dry-run
deploy/pop-release.sh /path/to/OMF-MES-POP.exe /path/to/release.json '<SSH 대상>'
```

로컬 시험은 모바일 앱과 같은 `ota` 프로필 api 에서 `bash deploy/pop-release.test.sh` 로 합니다.

---

## postgres 설정 바꾸기

`deploy.sh` 는 postgres 를 **다시 만들지 않습니다**. `docker-compose.prod.yml` 의 postgres
`command`·`logging` 을 바꾼 릴리스는 배포와 따로 postgres 를 한 번 다시 만들어야 설정이 먹습니다.

| 언제 | 메모리 설정(`shared_buffers`·`work_mem`·`shm_size`) 처음 넣을 때 · 2026-12-12 측정 설정(`pg_stat_statements`·느린 질의 기록 · #1395 0-1) 처음 넣을 때 · `jit=off`·`idle_in_transaction_session_timeout=60s`(#1395 1단계 A) 처음 넣을 때 |
|---|---|
| 끊김 | 다시 만들어 healthy 까지 약 6초(노트북 실측). 그 사이 API 는 503·오류를 내고, DB 가 돌아오면 **스스로 다시 붙습니다**(API 재시작 불필요 · 실측) |
| 창 | 공장이 24시간 돌므로 위 「배포 창 고르기」대로 교대 전환 시점에 합니다 |

```bash
cd /opt/services/omf-mes-server
# 새 docker-compose.prod.yml · top-queries.sh 를 이 디렉터리에 둔 뒤
docker compose -f docker-compose.prod.yml --env-file .env.prod config postgres | grep -A2 shared_preload   # 바뀐 설정 확인
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --no-deps --wait postgres            # postgres 만 다시 만든다
./top-queries.sh                                                                                         # 표가 나오면 끝
docker compose -f docker-compose.prod.yml --env-file .env.prod exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "SHOW jit"'   # off 면 1단계 A 설정도 먹은 것
```

**메모리 값 정하기** — 다시 만들기 «전에» 서버 메모리를 봅니다.

```bash
free -h     # total · available
```

`.env.prod` 에 적지 않으면 `shared_buffers` 는 1GB, `work_mem` 은 16MB 입니다. `available` 이 4GB 보다 적으면
`POSTGRES_SHARED_BUFFERS=256MB`·`POSTGRES_WORK_MEM=4MB` 로 낮춥니다. 메모리가 넉넉하면 `shared_buffers` 를 전체의 4분의 1까지
올릴 수 있습니다. 같은 서버에 다른 제품도 돌면 그 몫을 뺀 나머지로 셉니다. 다시 만든 뒤 확인합니다.

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "SHOW shared_buffers" -c "SHOW work_mem"; df -h /dev/shm | tail -1'
```

> ⛔ 서비스 이름(`postgres`)을 빼지 않습니다 — 맨손 `up -d` 는 블루·그린 둘 다 띄웁니다(CLAUDE.md).
> 데이터는 볼륨(`pgdata`)에 있어 다시 만들어도 남습니다.

**측정 보기** — `./top-queries.sh`(총 시간 순) · `mean`(평균 순) · `calls`(호출 수 순) · `--reset`(0 으로 — 고치기 전후 견줄 때).
0.5초 넘은 질의는 `docker compose ... logs postgres | grep duration:` 으로 봅니다(값은 앞 100자만 남깁니다).

**API 요청 시간**(#1395 0-2) — api 로그에 JSON 한 줄씩 남습니다. 끄려면 `.env.prod` 에 `REQUEST_LOG=off`.

```bash
C="docker compose -f docker-compose.prod.yml --env-file .env.prod"
$C logs --since 1h api-blue api-green | grep '"type":"http_minute"'   # 경로별 1분 요약: count·errors·p50·p95·max(ms)
$C logs --since 1h api-blue api-green | grep '"type":"http_slow"'     # 1초 넘은·5xx·끊긴(499) 요청 한 줄씩
$C logs --since 1h api-blue api-green | grep '"type":"db_wait"'       # DB 연결을 기다린 시간 1분 요약(ms)
```

`db_wait` 의 `p95` 는 평소 몇 ms 입니다. 수백 ms 로 오르거나 `waiting` 이 이어서 `true` 면 DB 연결 20개가 모자란 것입니다. `loopMs` 가 같이 크면 연결이 아니라 api 의 계산이 밀린 것입니다.

---

## 마이그레이션 작성 규칙 (권장)

롤백 사고의 대부분은 이 규칙 하나로 사라집니다.

**컬럼·테이블 삭제는 두 릴리스로 나눈다.**

```
v1.2.0  코드에서 해당 컬럼 사용을 제거 (컬럼은 그대로 둔다)
        → 이 시점에 롤백해도 안전하다
v1.3.0  컬럼을 삭제
        → v1.2.0 이 이미 그 컬럼을 안 쓰므로 v1.2.0 으로 롤백 가능
```

한 릴리스에서 "사용 제거 + 삭제"를 동시에 하면 그 배포는 되돌릴 수 없는 배포가 됩니다.

**블루-그린이라 하나 더 — 옛 코드가 깨지는 변경도 나눈다.** 새 쪽이 뜨고 이전 쪽이 드레인될 때까지
(수십 초) **옛 코드가 새 스키마 위에서 요청을 받습니다.**

| 변경 | 나누는 법 |
|---|---|
| 컬럼 이름 변경 | 새 컬럼 추가·코드가 양쪽에 씀 → 다음 릴리스에서 옛 컬럼 삭제 |
| 기본값 없는 `NOT NULL` 추가 | nullable 로 추가·코드가 채움 → 다음 릴리스에서 `NOT NULL` |
