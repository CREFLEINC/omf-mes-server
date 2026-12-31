# MES 고객 기초데이터

배포와 마이그레이션이 끝난 빈 MES DB에 표준 애플리케이션 시드와 고객 기준정보를 한 번에 넣는다.
운영 서버에는 SQLite나 `sqlite3`가 필요하지 않다. `mes-initial-data.sql` 안에 원본 스냅샷이
포함된다.

## 실행

배포 디렉터리에서 다음 순서로 실행한다.

```bash
seed/load-mes-initial-data.sh --dry-run
seed/load-mes-initial-data.sh
```

`--dry-run`은 SQL 전체와 검증을 실행한 뒤 트랜잭션을 롤백한다. 실제 실행은 먼저 애플리케이션
표준 시드(`node dist/seed.js`)를 실행하고 고객 SQL을 커밋한다. 두 작업 모두 재실행 가능하다.

## 적재 범위

| 대상 | 건수 |
|---|---:|
| 법인 / 사업부 / 공장 | 1 / 1 / 2 |
| ERP 공통코드 그룹 / 값 | 8 / 244 |
| 부서 / 작업자 | 15 / 786 |
| ERP 거래처 / 역할 | 931 / 1,013 |
| 품목 | 9,269 |
| 창고 | 33 |
| BOM / 구성품 | 4,198 / 22,793 |
| OA 연동 설정 — 공정 `OA-ASSY` / PL13 운영 정책(자동 라우팅 공정 · 자재 차감 창고 S530) / PL13 시스템 작업자 `TRACKING-SYSTEM` | 1 / 2 / 1 |

`item_group_nm = Mold`인 품목도 일반 품목으로 들어가지만 `mdm.mold`는 만들지 않는다.

## 고객 검토가 필요한 임시값

- 조직: `SAMJIN_LND_VINA`, `VIETNAM`, `PL11 Parts Plant`, `PL13 OA Plant`
- 국가/타임존: `VN`, `Asia/Ho_Chi_Minh`
- 구성 순번 0이 있는 BOM 30개: 순서를 유지하도록 해당 BOM 구성 194행의 순번을 모두 +1

실제 실행 후 `erp_seed.seed_adjustment`에 원본값, 적재값, 사유가 남는다. 고객 확인이 끝나면
다음 명령으로 원본 스테이징만 제거할 수 있다.

```sql
DROP SCHEMA erp_seed CASCADE;
```

## 부품사업부 레진 IQC 기준

`mes-iqc-resin-standard.sql`은 기준서 SJS-QIQ-101 Rev1(2025-05-07)을 레진 품목의 IQC 기준으로 넣는다.
고객 기준정보라 **운영 DB에도 넣는다.** 기초데이터 위에 바로 얹히고 시나리오 시드와는 상관없다.

MES 기준은 품목 하나에 붙고 품목군 기준이 없다. 그래서 신코드 `0401` 레진 190개에 같은 기준을 하나씩 복사하고,
MFR 항목만 재질에 따라 다르게 넣는다.

| 대상 | 내용 |
|---|---|
| 단위 | `G/10MIN`(g/10min) — MFR 측정값 |
| 기준 헤더 | 품목마다 `IQC-<품목코드>`, IQC, 활성. 품목 화면이 만든 버전 없는 헤더가 있으면 그것을 쓴다 |
| 버전 | Rev1 CONFIRMED · 2025-05-07부 · LOT 단위 샘플 1kg(GR 품목은 1000) · Ac 0 / Re 1 · 안내 문구(한·베) |
| 검사 항목 | ① 외관 OK/NG ② MFR 측정값(하한) ③ 색상(색 이름 + OK/NG) ④ 입고 대장·성적서 OK/NG ⑤ RoHS OK/NG |
| 검사 대상 | 위 품목의 `inspection_required`를 켠다. 입하 때마다 IQC 의뢰가 생기고 판정 전까지 LOT은 검사 대기 상태다 |

| 재질 | 품목 수 | MFR 조건 | 하한 (g/10min) |
|---|---:|---|---:|
| PC | 75 | 300°C · 1,200g · 5s | 10 |
| PC/ABS | 11 | 250°C · 2,160g · 5s | 4 |
| ABS | 47 | 220°C · 10,000g · 5s | 10 |
| HIPS | 19 | 200°C · 5,000g · 5s | 4 |
| POM | 20 | 190°C · 2,160g · 5s | 6 |
| 그 밖 (PMMA·PA·PP·PBT·PPS·PPSU·TPE·POLYKETONE) | 18 | 기준서에 없음 — MFR 항목을 넣지 않는다 | – |

재질은 품목 코드 앞자리로 나눈다. 040101 안의 PC/ABS 11개만 ERP 규격(spec)을 보고 골랐다. 목록은 SQL에 코드로 고정돼 있다.

### 실행

```bash
SQL_FILE=seed/mes-iqc-resin-standard.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-iqc-resin-standard.sql seed/load-mes-initial-data.sh
```

- 레진 품목이나 표준 코드값이 없으면 사전 검사에서 멈추고 롤백한다.
- 다시 실행해도 안전하다. 이 시드가 넣은 기준은 `SEEDED`로 보고만 하고 다시 쓰지 않는다.
- 활성 IQC 기준이 이미 있는 품목은 건드리지 않고 `KEEP`으로 보고한다. 사람이 만든 기준, 「기본 생략」 헤더,
  기준이 둘 이상인 품목이 여기에 해당한다. 끝 보고의 목록을 보고 화면에서 정리한다.

### 알려진 한계

- 기준서의 MFR 합격선은 「초과」인데 MES는 하한을 포함해 판정한다. 측정값이 하한과 정확히 같으면 합격이다.
- 기준서와 체크시트가 다른 곳은 기준서를 따랐다. RoHS는 기준서가 「공급사 ICP 자료 참고」, 체크시트가 「XRF 시험」이다.
- MI 측정기는 설비 마스터에 없어서 MFR 항목의 기본 검사 설비가 비어 있다.
- 기준을 바꾸려면 품목마다 새 버전을 만들어야 한다. 이 시드는 Rev1만 넣는다.
- SQL로 넣으므로 API가 남기는 감사 기록(`audit_event`)이 없다.
- 옛 코드(30xxx, ERP 분류 `RESIN`) 71개는 넣지 않았다.

## 부품사업부 레진 LOT 기본값

`mes-resin-lot-default.sql`은 레진 품목의 자재 관리 LOT 기본값을 넣는다.
고객 기준정보라 **운영 DB에도 넣는다.** 기초데이터 위에 바로 얹힌다.

레진은 품목코드 `0401…` 또는 이름 `RESIN…` 이다. 모두 PL11 품목이다.

| 칸 | 값 |
|---|---|
| 보관 단위 | KG |
| LOT 기본크기 | 1000 |
| 포장 단위 | BAG |
| 포장 수 | 40 |

이미 만들어진 자재 LOT 은 바꾸지 않는다. 품목 기본값은 이후 P/O 몫 자동 생성부터 쓰인다.

### 실행

```bash
SQL_FILE=seed/mes-resin-lot-default.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-resin-lot-default.sql seed/load-mes-initial-data.sh
```

- 레진 품목이나 단위 KG 가 없으면 사전 검사에서 멈추고 롤백한다. BAG 가 없으면 만든다.
- 다시 실행해도 안전하다. 이미 같은 값인 품목은 건너뛴다.
- SQL로 넣으므로 API가 남기는 감사 기록(`audit_event`)이 없다.

## 불량코드 기준정보

`mes-defect-code-standard.sql`은 불량코드 대분류 8 · 상세 37과 공정 연결, 검사 기준의 불량코드 목록을 넣는다.
고객 기준정보라 **운영 DB에도 넣는다.** 선행은 마이그레이션 `20261209090000_inspection_plan_defect_code` 다.
목록은 화면이 고를 코드를 좁히는 데만 쓰고 저장은 막지 않는다(사용자 결정 2026-12-09).

| 대상 | 내용 |
|---|---|
| 불량코드 | 대분류 8(APP 외관 · MLD 성형 · DIM 형상·치수 · CON 오염·부식 · MAT 재질·부착 · ASM 조립·접합 · LOS 공정 손실 · ETC 기타), 상세 37(`APP-01` 꼴 · 한국어 · 베트남어 이름). 처분 유형은 건드리지 않는다 |
| 목록 밖 코드 | 불량 기록이 붙었으면 사용 중지, 아니면 공정 연결 · 기준 목록 줄과 함께 지운다 |
| 공정 연결 | 사출 14 · 조립·후가공 9. 검사 공정(IQC · OQC)에는 잇지 않는다 |
| 검사 기준 목록 | OQC 기준 전부에 12 · 검사표에 맞춘 품목의 IQC 기준에 자재 묶음 목록 |

| 자재 묶음 | 코드 | 맞춘 품목 |
|---|---:|---:|
| 금속 단자·핀·나사·스프링·인서트 | 11 | 144 |
| 원재료 수지 | 3 | 304 |
| 절연지·패드·테이프 · 사출 구매 부품 · 안테나 · 포장재 | 13 · 8 · 6 · 6 | 0 |

### 실행

```bash
SQL_FILE=seed/mes-defect-code-standard.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-defect-code-standard.sql seed/load-mes-initial-data.sh
```

- **공정 코드가 환경마다 다르다.** 파일 위 `seed_process_group` 을 그 DB 의 사출 · 조립 공정 코드로 고친 뒤 돌린다.
  한 묶음에 있는 공정이 하나도 없으면 사전 검사에서 멈추고 사용 중인 공정 목록을 보여 준다.
- 다시 실행해도 같은 결과다(두 번째 실행은 쓰기 0건). 이 목록의 코드는 이름 · 상위 · 공정 연결이 파일 값으로 돌아간다.
- 목록을 바꾼 검사 기준은 헤더 버전을 올린다 — 화면이 가진 ETag 로 옛 목록을 덮어쓰지 않게.

### 알려진 한계

- 검사표 182장에 품목 코드가 없다. 모델 번호 · 부품 종류 · 나라 · 방향이 모두 맞는 품목만 이었다(ADT 63장).
  ESL · 테이프 · 카톤 검사표와 절연지 · 패드는 이름이 맞는 구매 품목이 없어 잇지 않았다.
  못 맞춘 IQC 기준은 목록을 건드리지 않고 끝 보고에 남는다.
- 수지 검사표는 레진 원재료 전체에 쓰는 표라 신코드 0401 레진 190개(레진 IQC 기준과 같은 범위)와 그 옛 코드에 잇는다.
- 묶음은 검사표 외관 항목 글로 나눴다 — 원재료 수지 → 수지, 카톤 · 「dính dầu, không bụi」 → 포장재,
  diềm tape · rách · nhăn · không dính → 절연지, weld line → 사출 구매 부품, đứt dây → 안테나, 나머지 → 금속.
  카톤 검사표가 「rách」도 적어 포장재를 절연지보다 먼저 보고, PRS2 단자가 「thiếu nhựa」를 적어 수지는 「nguyên liệu nhựa」로만 본다.
- 가안이다 — LOS 3개, 무광택(APP-05) · 치수 불량(DIM-02)의 베트남어 이름, OQC 목록. DIM-02 의 「Lõm mặt」는 뜻 확인 전이다.
- SQL로 넣으므로 API가 남기는 감사 기록(`audit_event`)이 없다.

## PL11 생산라인 · 설비 · 금형

`mes-pl11-line-equipment-mold.sql`은 부품사업부 고객 자료(설비 리스트 · 설비 이력 리스트 · 금형 타발수 4개 ·
공정 Routing 정보, 2026-07)로 PL11의 라인 · 설비 · 금형을 넣는다. 고객 기준정보라 **운영 DB에도 넣는다.**
공정은 만들지 않는다.

| 대상 | 건수 | 내용 |
|---|---:|---|
| 작업구역 | 6 | `LINE-A`·`B`·`C`·`D`·`UPER`·`OA` — 설비 이력 리스트의 「라인 위치」 |
| 사출기 라인 | 73 | `INJ-01`~`INJ-78`(「사출 N호기」), 사출기마다 하나 · 상위는 그 사출기의 작업구역 |
| 조립 라인 | 4 | ERP 작업장 `WC200` ADT · `WC300` ESL · `WC800` CAM DECO · `WC910` ATM |
| 설비 | 85 | 코드는 자산코드. 사출기 73(사출 공정 · 자기 라인) · 에어 프레스 12(D 작업구역 6 · 고장 6은 라인 없이 사용 안 함) |
| 금형 | 968 | 코드는 Code No(한 코드에 여러 벌이면 `코드#차수`) · Cavity · 누적 타발수(2026-07-16) · 모두 운용 |

라인 구성은 사용자 결정(2026-12-11)이다. 계획은 맨 아래 라인에만 잡으므로 사출 계획은 사출기 라인에 잡는다.

### 실행

```bash
SQL_FILE=seed/mes-pl11-line-equipment-mold.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-pl11-line-equipment-mold.sql seed/load-mes-initial-data.sh
```

- **사출 공정 코드가 환경마다 다르다**(현장 `WC110` · 개발 서버 `INJ`). 파일 위 `seed_injection_process` 의 앞 순번부터
  이 DB 에 있는 첫 코드를 쓴다. 하나도 없으면 사전 검사에서 멈추고 이 DB 의 공정 목록을 보여 준다.
- 다시 실행해도 같은 결과다(두 번째 실행은 쓰기 0건). 코드가 이미 있는 행은 건드리지 않고, 파일과 다른 이름 · 상위 라인 ·
  소속 라인을 끝 보고에 보여 준다. 화면에서 고친 값을 덮지 않는다.

### 알려진 한계

- 넣지 않은 것: 매각 설비 7대, Code No 가 빈 금형 73벌, 코드와 차수가 같은 두 벌짜리 금형 2쌍(KM14036 #1 · MW61-00021C 1).
- Cavity 8X8(5벌) · 2X1X4(13벌)는 뜻이 애매해 1로 넣었다(사용자 결정). SQL 주석에 원본 표기가 있다 — 화면에서 고친다.
- 설비 사양 중 제조사 · S/N 등은 담을 칸이 없다. 사출기의 톤수 · 모델명은 아래 파일이 넣는다. 프레스의 형체력 · 모델은 SQL 주석에만 있다.
- OA 라인 사출기 2대(77 · 78호기)도 PL11 로 넣었다. 77호기 자산코드는 매각된 49호기와 같다.
- ADT 금형의 「폐기대상」 · 「노후」 · 등급은 담을 칸이 없다. 폐기된 것이 아니므로 운용으로 넣었다.
- 품목-금형 · 품목-설비 연결은 넣지 않는다.
- SQL로 넣으므로 API가 남기는 감사 기록(`audit_event`)이 없다.

### 사출기 톤수 · 모델명

`mes-pl11-injection-machine-spec.sql`은 「설비 이력 리스트」의 압착력 · model 로 PL11 사출기 73대의 톤수 · 모델명을 채운다.
설비가 이미 있는 DB 에는 이 파일만, 새 DB 에는 위 설비 시드 다음에 돌린다. 빈 칸만 채우므로 화면에서 고친 값을 덮지 않는다.

```bash
SQL_FILE=seed/mes-pl11-injection-machine-spec.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-pl11-injection-machine-spec.sql seed/load-mes-initial-data.sh
```

## 시나리오·교육용 데이터

서버를 새로 배포하고 DB 를 비운 뒤 시나리오 데이터까지 한 번에 세우는 절차는 `SCENARIO-SETUP.md` 에 있다.

`mes-scenario-data.sql`은 기초데이터 위에 시나리오 테스트와 현장 교육에 필요한 재고·P/O를 얹는다.
손으로 관리하는 정적 SQL이라 생성기 대상이 아니고, 설치 패키지에도 들어가지 않는다.
**운영(하노이) DB에는 넣지 않는다.**

| 대상 | 내용 |
|---|---|
| 위치 | `{창고 위치 코드}-S240-01` 자재창고 기본 위치 — S240에 활성 위치가 없을 때만 만든다. 창고를 만들 때 시스템 위치(적치 대기·창고 전체)가 생기므로 새 DB 에서는 만들지 않고 기초재고는 「창고 전체」에 선다 |
| 제품 재고 | 제품 10종 × LOT 1개(`SEED-S240-0001`~`0010`), 수량 120~910, 창고 S240 |
| 입고 전표 | `GR-SEED-0001` 제품입고(POSTED) 1건 — 위 재고의 원장·잔량이 이 전표에서 나온다 |
| 자재 P/O | `PO-SEED-0001`~`0005`, PL13, 건마다 원자재 1종(수량 150~480), 상태 REGISTERED |
| 제품 OQC 검사 기준 | 위 제품 10종 × `OQC-SEED-<품목코드>` Rev1 CONFIRMED(전수·생산 LOT 단위, 유효기간 열림) — 편성이 검사 의뢰를 자동으로 만들 때 요구한다 |
| 관리자 계정 준비 | `admin` 데이터 범위 1행(사업부 + PL13) · 작업자 `901463` 을 `admin` 의 검사자로 연결 — 출하 편성(403)·OQC 판정(400)이 이것 없이는 막힌다. 이미 있으면 건드리지 않는다 |

발주일과 영업일(`business_date`)은 적재 당일의 PL13 현지 날짜다. 입고예정일은 발주일 + 7일이다.
P/O 자재는 위 제품들의 BOM 구성품이라, 입하 → 생산 흐름을 한 묶음으로 교육할 수 있다.

### 실행

기초데이터 적재가 끝난 서버에서, 파일을 배포 디렉터리의 `seed/`로 복사한 뒤 기존 로더를 재사용한다.

```bash
SQL_FILE=seed/mes-scenario-data.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-scenario-data.sql seed/load-mes-initial-data.sh
```

- 기초데이터가 없으면 사전조건 검사에서 멈추고 롤백한다.
- 다시 실행해도 안전하다. `GR-SEED-0001`이 있으면 기초재고를 건너뛰고, 이미 있는 P/O 번호도 건너뛴다.
- 번호에 `SEED` 접두어를 써서 서버 채번과 겹치지 않으므로 채번 카운터는 건드리지 않는다.

### 알려진 한계

- 위치는 S240에만 만든다. 다른 창고는 여전히 위치가 0건이라 입고·이동 도착지로 쓸 수 없다.
- LOT 유통기한이 비어 있다. 최소 잔존기한이 걸린 출하요청에서는 피킹이 거절된다(400).
- LOT 원천 유형 `GOODS_RECEIPT`는 코드그룹 `LOT_SOURCE_TYPE`에 없는 값이다. 기초재고용 값이 없어서
  원천 식별자가 가리키는 입고 전표의 이름을 썼다.
- P/O에는 ERP 번호가 없다. 단말은 자기 공장의 P/O만 보므로 PL13 단말로 입하해야 한다.
- 관리자 계정의 기능 권한(W-04-01·02·03·04·12·W-01-13·W-01-07)은 이 파일이 아니라 표준 시드(`node dist/seed.js`)의
  ROLE_SYS_ADMIN 목록에 있다. 로더가 적용 때마다 먼저 돌리므로 따로 할 일은 없다.
- 검사자 연결은 계약에 화면·API 가 없어 SQL 로만 넣는다. `admin` 에 이미 다른 작업자가 연결돼 있으면 그대로 둔다.

## 시나리오 PLAN-WO-01 (계획 → W/O → 배포 → 피킹)

`mes-scenario-plan-wo-01.sql`은 ERP 생산오더를 받아 생산계획 → 작업지시 → 배포 → 피킹까지 도는
시나리오의 기준정보와 시작 데이터를 얹는다. 기초데이터 위에 바로 얹히고 `mes-scenario-data.sql`과는
독립이라 순서를 가리지 않는다(둘 다 넣어도 된다). **운영(하노이) DB에는 넣지 않는다.**

검증 대상인 업무 결과(생산계획·작업지시·자재 출고요청·피킹 지시·실적)는 만들지 않는다. 화면에서
만드는 것이 시나리오다.

### A. 완성형 — 받자마자 전개부터 피킹까지 돈다 (품목 `F534F50200`)

| 대상 | 내용 |
|---|---|
| 공정 | `INJ` 사출(MACHINING) · `ASM` 조립(ASSEMBLY) |
| 생산라인 | PL13 `LINE-A` |
| 설비 | `INJ-01`(INJECTION_MOLDING·INJ) · `ASM-01`(PRESS·ASM), 둘 다 IN_SERVICE·LINE-A |
| 창고 관리수준 | S220·S210·S551을 ZONE으로 올린다(이미 ZONE 이상이면 그대로 둔다) |
| 위치 | `S220-WIP` 재공 · `S210-FG` 제품 · `S551-SCRAP` 불량 · `S230-01` 자재 — 모두 DEFAULT, 앞에 그 창고의 창고 위치 코드가 붙는다(예 `K7QX-S230-01`) |
| 라우팅 | `RT-F534F50200-01` Rev1 CONFIRMED·기본(2026-09-01부) + 공정 2건 — op1 사출 C/T 30초, op2 조립 C/T 45초(산출 LOT 필수) |
| BOM 공정 매핑 | `A5C1M50101`→op1(실사용 INJ) · `F534202801`·`F534202802`→op2(실사용 ASM) |
| 시작 재고 | 구성품 3종 × 500 EA, `SEED-S230-A01`~`A03`, 위치 `{창고 위치 코드}-S230-01`, 입고 전표 `GR-SEED-0003` |
| ERP 생산오더 | `PO-ERP-PLANWO-01`~`03` — F534F50200 100 EA, RECEIVED, 납기 이달 말 |

배포가 자재 출고요청을 만들려면 BOM 구성품이 그 공정에 묶여 있어야 한다 — 위 매핑이 그 자리다.

### B. 연습형 — 마스터를 화면에서 직접 만든다

| 대상 | 내용 |
|---|---|
| ERP 생산오더 | `PO-ERP-PRACTICE-01`(F536A42301AP) · `-02`(11107-001WH0), 각 100 EA, RECEIVED |
| 시작 재고 | 두 품목의 BOM 구성품 5종 × 500 EA, `SEED-S230-B01`~`B05`, 입고 전표 `GR-SEED-0004` |

공정·라우팅·설비·위치·BOM 매핑은 넣지 않는다. 그것을 만드는 것이 연습 과제다.

### C. 4M 보조 (선택)

교대 `DAY`·`NIGHT`, 금형 `MOLD-01`(IN_SERVICE·MOLD).
`-v with_4m_extras=false`로 끄면 A·B만 넣는다.

### 실행

기초데이터 적재가 끝난 서버에서, 파일을 배포 디렉터리의 `seed/`로 복사한 뒤 기존 로더를 재사용한다.

```bash
SQL_FILE=seed/mes-scenario-plan-wo-01.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-scenario-plan-wo-01.sql seed/load-mes-initial-data.sh
```

- 기초데이터가 없거나 품목·BOM·코드값이 어긋나면 사전 검사에서 멈추고 롤백한다.
- 다시 실행해도 안전하다. 입고 전표 번호가 있으면 시작 재고를 건너뛰고, 코드가 겹치는 기준정보·생산오더도
  건너뛴다. 창고 관리수준과 BOM 공정 매핑은 같은 값을 다시 쓴다.
- 번호에 `SEED`·`PO-ERP` 접두어를 써서 서버 채번과 겹치지 않으므로 채번 카운터는 건드리지 않는다.
- id를 하드코딩하지 않는다 — 공장·창고·품목·공정을 전부 코드로 찾으므로 DB를 새로 만들어도 그대로 돈다.

### 알려진 한계

- 조립 공정에 맞는 설비 유형이 코드 사전에 없다(`EQUIPMENT_TYPE` = INJECTION_MOLDING·PRESS·WATER_HEATER).
  `ASM-01`은 PRESS로 넣는다. 고객이 유형을 늘리면 그 값으로 바꾼다.
- LOT 유통기한이 비어 있다. 최소 잔존기한이 걸린 흐름에서는 피킹이 거절된다(400).
- LOT 원천 유형 `GOODS_RECEIPT`는 코드그룹 `LOT_SOURCE_TYPE`에 없는 값이다 — `mes-scenario-data.sql`과
  같은 규약으로 원천 식별자가 가리키는 입고 전표의 이름을 썼다.
- 연습형(B)은 마스터가 없어 그대로는 전개되지 않는다. 그것이 연습 과제다.
- 재고 예약이 없어(P-12) 같은 LOT이 여러 피킹 지시에 중복 배정될 수 있다. 완성형 생산오더 3건을
  한꺼번에 전개하면 나타난다 — 시작 재고 500 EA는 100 EA짜리 3건을 덮는 양이다.

## 시나리오 PICK-ISSUE-01 → WIP-CHAIN-01 (출고 지시 실행 → 사출·조립 WIP 연계)

`mes-scenario-pick-wip-01.sql`은 모바일 피킹·출고 전기·생산창고 입고(PICK-ISSUE-01)와 POP 작업 시작 →
자재 투입 → 실적·생산 LOT 라벨·작업 완료 → 모바일 WIP 인계 → 조립(WIP-CHAIN-01)까지 도는 두 시나리오의
기준정보를 얹는다. **`mes-scenario-plan-wo-01.sql` 위에 얹는다** — 그 시드가 만든 공정·설비·라우팅·위치·
시작 재고·생산오더를 그대로 쓴다. **운영(하노이) DB에는 넣지 않는다.**

검증 대상인 업무 결과(계획·W/O·출고요청·피킹·출고·입고·세션·투입·실적·LOT·인계)는 만들지 않는다.
화면에서 만드는 것이 시나리오다.

| 대상 | 내용 |
|---|---|
| 라우팅 공정 선후행 | `RT-F534F50200-01` op1 사출 → op2 조립, FINISH_TO_START. 계획을 확정할 때 서버가 W/O 선후행으로 옮기고, 그것이 앞 공정 반제품을 받을 후행 W/O를 정한다 |
| 교대 | PL13 `DAY` 08:00~20:00 · `NIGHT` 20:00~08:00(자정 넘김). PLAN-WO-01 시드의 08~17 · 20~05를 하루를 덮도록 넓힌다(`-v full_day_shifts=false`면 시각은 두고 없는 행만 만든다) |
| 단말 | `SEED-MOB-01`(MOBILE) · `SEED-POP-INJ-01`(POP, 설비 INJ-01, 공정 INJ) · `SEED-POP-ASM-01`(POP, 설비 ASM-01, 공정 ASM). 모두 RUNNING, 미등록 |
| 단말-공정 매핑 | POP 단말마다 공정 하나 — 작업 시작·자재 투입·실적 입력·라벨 인쇄·작업 완료 허용, 검사 입력·투입 취소·자재 반납 불허 |

### 순서

1. 표준 시드 → `mes-initial-data.sql` → `mes-scenario-plan-wo-01.sql` → **이 파일**. 계획을 확정하기 **전**에 넣는다
   (선후행은 확정 시점에만 W/O로 옮겨진다).
2. W-CO-06에서 단말 3대의 토큰을 발급해 모바일 앱·POP에 등록한다. 토큰은 서버가 서명하므로 시드로 만들 수 없다.
   POP PC가 한 대면 사출을 마친 뒤 [단말 재등록]으로 조립 단말 토큰을 넣는다.
3. PLAN-WO-01: `PO-ERP-PLANWO-01` → 계획 → 확정(W/O 2건 + 선후행 1건) → 배포(출고요청·피킹 지시).
4. PICK-ISSUE-01: 모바일 M-01-08 피킹·출고 확정 → M-01-09 생산창고 입고 → W-01-13 · W-01-07 · W-02-10 확인.
5. WIP-CHAIN-01: POP(사출) 작업 시작 → 자재 투입 → 실적·LOT 라벨·완료 → POP(조립)
   작업 시작 → 사출 반제품 LOT 투입 → 실적·라벨·완료 → W-02-08 확인.

### 실행

```bash
SQL_FILE=seed/mes-scenario-pick-wip-01.sql seed/load-mes-initial-data.sh --dry-run
SQL_FILE=seed/mes-scenario-pick-wip-01.sql seed/load-mes-initial-data.sh
```

- PLAN-WO-01 시드가 없으면(라우팅·설비·공정 부재) 사전 검사에서 멈추고 롤백한다.
- 다시 실행해도 안전하다. 선후행·단말·매핑은 있으면 건너뛰고, 교대 시각은 같은 값이면 쓰지 않는다.
  재실행은 실 테이블 쓰기가 0건이다.
- 이 파일보다 먼저 확정한 계획의 W/O에는 선후행이 없다. 계획을 다시 확정하거나
  `-v backfill_wo_dependency=true`로 같은 계획 안의 W/O 쌍에 소급한다(검증 대상 데이터를 만지므로 기본 꺼짐).
- id를 하드코딩하지 않는다 — 공장·설비·공정·라우팅을 전부 코드로 찾는다.

### 알려진 한계

- 단말 등록 토큰은 SQL로 만들 수 없다(위 순서 2).
- 라벨 인쇄는 POP PC의 프린터를 쓴다(raw 미지원 셸이면 png로 협상). `app.printer`는 넣지 않는다.
- 조립 설비 `ASM-01`의 유형은 PLAN-WO-01 시드의 한계 그대로 PRESS다.
- 작업 세션의 교대는 「시작 시각 + 단말의 공장」으로 판정한다. DAY·NIGHT 밖의 활성 교대를 더 두면 겹침 판정
  (시작 시각이 앞선 것)이 이 시드의 가정과 달라질 수 있다.

## SQL 재생성

개발 PC에서 원본 SQLite가 바뀌었을 때만 실행한다.

```bash
python3 scripts/seed/generate_mes_initial_data.py \
  /path/to/gateway.sqlite3 \
  deploy/seed/mes-initial-data.sql
```

## 테스트 서버 생산 초기화 (#2199)

테스트 적용은 별도 운영 브랜치에서 담당자가 시각을 정한 뒤 진행한다. 앱과 배치를 멈추고
[시나리오 절차 2번](SCENARIO-SETUP.md)의 환경과 Compose 명령으로 먼저 백업한다.
백업 파일은 저장소 밖에 둔다. 기존 적재기는 적용 시 표준 시드를 다시 쓰므로 사용하지 않는다.

```bash
set -euo pipefail
umask 077
backup="$HOME/mes-before-reset-$(date +%Y%m%d-%H%M%S).dump"
$C exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$backup"
$C exec -T postgres pg_restore -l < "$backup" >/dev/null
seed/reset-production.sh --dry-run
```

건수와 백업을 검토한 뒤 같은 러너에서 `seed/reset-production.sh`로 적용한다.
dry-run도 동일한 삭제와 검증까지 수행하고 롤백한다. 실패하면 재시도 전에 원인을 확인한다.

### PR 설명 및 안전 검사 근거

[배포 구분](../../docs/deployment.md)에 따라 개발 전용 Actions 러너 이름과 `LOG_TZ=Asia/Seoul`을
함께 확인한다. 접속 대상이 잘못될 수 있어 SQL 첫 검사에서 DB 관리자가 **테스트 DB에만**
사전 등록한 DB 단위 설정 `omf.reset_test`가 `2199:<pg_control_system의 system_identifier>:<DB 이름>`과
일치해야 한다. 세션 변수는 인정하지 않는다. 표식이 없으면 중단한다. 러너나 SQL은 표식을 만들지 않는다.
운영 배포와 워크플로에는 연결하지 않는다.

작업지시 출고요청과 생산 창고 보충 출고요청(`REPLENISHMENT`, 직접·자동)을 함께 지운다.
요청 줄과 수요, 피킹, 예약, 생산 출고도 지운다. 자동 보충 실행 결과 중 삭제 대상 요청을
참조하는 줄만 지우며 실행 기록과 창고 설정·관리 품목·설정 변경 이력은 남긴다.

삭제 순서는 `reset-production.sql`의 mark 역순이며 결재 단계와 요청은 참조 문서 뒤에,
LOT은 잔량 정리 뒤에 지운다. 거래 원장의 삭제 방지 트리거와 마감 W/O 수정 방지 트리거만
트랜잭션 안에서 잠시 해제한다. 생산 입고나 자재 반납의 완료 적치에 거래 줄이 연결돼 있거나
삭제할 LOT에 남길 거래가 연결돼 있으면 중단한다.

기존 생산 거래에 더해 삭제할 생산·분할 LOT이 한 줄이라도 있는 거래는 유형과 원 문서 유무에
관계없이 통째로 지운다. `GOODS_RECEIPT`와 `STOCK_TRANSFER`는 삭제할 LOT에 닿지 않을 때만 남긴다.
이 두 유형이나 `STOCK_DIRECT_REGISTRATION`에 삭제할 LOT과 남길 LOT이 섞이면 거래 번호를 출력하고 중단한다.
원 출고 문서가 없는 `GOODS_ISSUE`도 분할 LOT에 닿으면 지우고, 부모 LOT의 자재창고 잔량은
남은 거래 합으로 복원한다. 부모 LOT의 initial_qty는 유지한다.
채번은 유지한다. 멱등 기록은 업무 키 또는 응답의 문서별 ID로 식별 가능한 행만 정리한다.

로컬에서는 마이그레이션과 표준 시드가 적용된 e2e 원본 DB의 연결을 닫고 저장소 루트에서
`bash deploy/seed/test-production-reset.sh`를 실행한다. e2e의 TEMPLATE 복제 방식으로 만든 임시 DB에서
표식 거부, 시나리오 시드, 계획과 W/O 및 투입 거래 생성, 롤백과 적용을 확인하고 복제본을 제거한다.
원본 DB는 `RESET_TEST_TEMPLATE`으로 지정한다(기본값 `omf_mes`). 예를 들어
`RESET_TEST_TEMPLATE=omf_mes_2199 bash deploy/seed/test-production-reset.sh`로 실행한다.
생산 LOT 입고·이동 삭제, 문서 없는 출고의 부모 잔량 복원, 혼합 입고 중단과 거래 번호도 확인한다.
