import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';

/**
 * 문서 유형 → 기본 접두어. 규칙이 등재되면 이 표를 안 본다.
 * 없는 유형은 던진다 — 접두어를 지어내지 않는다.
 */
const DEFAULT_PREFIX: Record<string, string> = {
  PURCHASE_ORDER: 'PO',
  GOODS_RECEIPT: 'GR',
  PUTAWAY_TASK: 'PT',
  NOTICE: 'NTC',
  APPROVAL_REQUEST: 'AP',
  INBOUND_RECEIPT: 'IR',
  /** 규칙 미등재 — 입하 LOT `IL-{YYYYMMDD}-{SEQ4}`(16자, ERP `POP_INF_KEY` 25자 안 · 피처 005 R-2). */
  INBOUND_LOT: 'IL',
  /** 규칙 미등재 — `GI-{YYYYMMDD}-{SEQ4}`(`plan-api.md` 1090행 · 계약 example `GI-2026-000402` 는 형식만). */
  GOODS_ISSUE: 'GI',
  /** 규칙 미등재 — 형식 확정은 문의 14 표에 두 행을 더해 받는다(I-6 §2-7). */
  WORK_ORDER: 'WO',
  /** 규칙 미등재 — `PP-{YYYYMMDD}-{SEQ4}`. 기간 키는 `planDate`(I-24 §3-5). */
  PRODUCTION_PLAN: 'PP',
  MATERIAL_ISSUE_REQUEST: 'MIR',
  /** 규칙 미등재 — `PK-{YYYYMMDD}-{SEQ4}`. 출고요청이 피킹 지시를 만들 때 쓴다(P-12). */
  PICKING_ORDER: 'PK',
  /** 규칙 미등재 — `SR-{YYYYMMDD}-{SEQ4}`(`plan-api.md` 1093행 · 계약 example `SR-2026-000077` 는 형식만 · I-9 §3-7). */
  SHOPFLOOR_RECEIPT: 'SR',
  /** 규칙 미등재 — `MC-{YYYYMMDD}-{SEQ4}` · 계약 example 은 자리채움 · I-10 §3-11. */
  MATERIAL_CONSUMPTION: 'MC',
  /** 규칙 미등재 — `MR-{YYYYMMDD}-{SEQ4}`(계약 example `"값"` 뿐 · 기간 축은 서버 시각 UTC 날짜 · I-10 §4-6). */
  MATERIAL_RETURN: 'MR',
  /**
   * 규칙 미등재 — `IRS-{YYYYMMDD}-{SEQ4}` · 기간 축은 `inspectedAt` 의 UTC 날짜(I-19 §1-5·§5-3).
   * ⚠ 계약 example `IRS-2026-0812-0412-1` 은 조각이 넷이라 형식이 다르다 — 형식 확정은 문의 대상이고
   *   여기서는 저장소 기본 패턴을 따른다. ⛔ 의뢰 번호(`IR`)를 더하지 않는다 — 의뢰를 만드는
   *   오퍼레이션이 계약에 0건이고 `IR` 은 이미 `INBOUND_RECEIPT` 가 쓴다.
   */
  INSPECTION_RESULT: 'IRS',
  INSPECTION_REQUEST: 'IRQ',
  /** 규칙 미등재 — 검사 기준 · 검사표 기준 코드를 비우고 등록하면 붙는다(omf-all-around#262). */
  INSPECTION_PLAN: 'QP',
  INSPECTION_SHEET_TEMPLATE: 'QS',
  /** 규칙 미등재 — `ST-{YYYYMMDD}-{SEQ4}`. 계약 example `ST-2026-000260` 은 접두어만 준다(I-13 §4-3). */
  STOCK_TRANSFER: 'ST',
  /** 규칙 미등재 — `IA-{YYYYMMDD}-{SEQ4}` · 계약 example `IA-2026-000031` 은 형식만 준다.
   *  기간 축은 서버 시각 UTC 날짜다 — 본문에 날짜 칸이 0개다(I-14 §5-2 · 결정 — 통보 135). */
  INVENTORY_ADJUSTMENT: 'IA',
  /** 규칙 미등재 — `IC-{YYYYMMDD}-{SEQ4}` · 기간 축은 요청 plannedDate, 공장 축은 창고에서 푼다(통보 272). */
  INVENTORY_COUNT: 'IC',
  /** 규칙 미등재 — `HU-{YYYYMMDD}-{SEQ4}` · 계약 example `HU-2026-000058` 은 형식만 준다.
   *  기간 축은 «서버 시각 UTC 날짜» — `HandlingUnitCreate` 에 날짜 칸이 0개다(통보 144ⓒ).
   *  `plantId` 는 null — `inventory.handling_unit` 에 공장 축이 0개다(I-16 §4-2). */
  HANDLING_UNIT: 'HU',
  /** 결정 — 통보 098: 설비 점검 번호는 공장별 EQI 기본 접두어를 쓴다. */
  EQUIPMENT_INSPECTION: 'EQI',
  /** 결정 — 통보 098: 설비 고장 번호는 공장별 MLF 기본 접두어를 쓴다. */
  BREAKDOWN: 'MLF',
  /** 결정 — I-31 C0: 보전 지시는 대상 공장별 MO 기본 접두어를 쓴다. */
  MAINTENANCE_ORDER: 'MO',
  /** 규칙 미등재 — `OH-{YYYYMMDD}-{SEQ4}` · 기간 축은 `handedOverAt` 의 UTC 날짜(I-25 §0 자리 2 ⓑ). */
  OPERATION_HANDOVER: 'OH',
  /**
   * 규칙 미등재 — `NC-{YYYYMMDD}-{SEQ4}` · 근거는 `W-03-10:56·58` 목업의 `NC-…0042` 다.
   * `plantId` 는 null — `quality.nonconformance` 에 공장 축이 0개다(I-21 §3-1).
   */
  NONCONFORMANCE: 'NC',
  // 특채(omf-all-around#84 · 장부 P-79) — `NC`(부적합)와 갈리게 세 글자다.
  CONCESSION: 'CNC',
  /**
   * 규칙 미등재 — `SR-{YYYYMMDD}-{SEQ4}` · 계약 example `SR-2026-0813-0108` 이 접두어를 준다.
   * ⚠⚠ **`SHOPFLOOR_RECEIPT` 와 접두어가 겹친다**(결정 — 통보 191) — 두 계약 example 이 둘 다
   * `SR-` 다. 카운터는 문서 유형별이라 같은 날 첫 건이면 `SR-{YYYYMMDD}-0001` 이 두 표에 하나씩
   * 선다. DB 는 안 막는다(`business_no_t` UNIQUE 가 표마다다) — 막히는 것은 사람이다.
   * ⛔ 이미 배포된 01(I-9)의 접두어를 바꾸지 않는다 — 발번된 번호와 새 번호의 규칙이 갈린다.
   */
  SHIPMENT_REQUEST: 'SR',
  /** 규칙 미등재 — `RS-{YYYYMMDD}-{SEQ4}` · 01 계약 `InventoryReservation.reservationNo.example`
   *  = `RS-2026-000144` 가 근거다(형식은 저장소 기본 패턴). ⚠ `:pick` 은 409 가 정상 거부라
   *  소진율이 높다 — 죽는 요청마다 번호가 탄다(결번 허용 · I-2 R-2). */
  INVENTORY_RESERVATION: 'RS',
  /** 결정 — 통보 106: 제품 개체는 전역 일련번호 `SN-{YYYYMMDD}-{SEQ4}` 를 쓴다. */
  SERIAL_NUMBER: 'SN',
  /** 규칙 미등재 — `RC-{YYYYMMDD}-{SEQ4}`. ⭐ 기간 축은 «본문 businessDate» 다(I-17 §6). */
  RECYCLE_ENTRY: 'RC',
  // 재고 직접 등록(omf-all-around#376).
  STOCK_DIRECT_REGISTRATION: 'SDR',
  /**
   * 규칙 미등재 — `SH-{YYYYMMDD}-{SEQ4}`.
   * ⚠ 계약 example `SH-2026-0813-0031` 은 형식이 다르다(`-{YYYY}-{MMDD}-`). 저장소 기본 패턴을
   * 쓴다 — 형제 `STOCK_TRANSFER` 가 계약 example `ST-2026-000260` 과 갈린 채 이미 병합됐다(I-13).
   * ⛔ `SHIPMENT_REQUEST`(`SR`)와 겹치지 않는 두 글자다 — `SHOPFLOOR_RECEIPT` 충돌(통보 191)을
   * 한 번 더 만들지 않는다.
   */
  SHIPMENT: 'SH',
  /**
   * 규칙 미등재 — `SU-{YYYYMMDD}-{SEQ4}`(SHIP-UNIT-01).
   * ⭐ 이 번호가 **납품 라벨 번호로 그대로 쓰인다** — 출하 단위 : 납품 라벨이 1:1 이라 별도
   * 번호를 두지 않는다. 배분의 `delivery_label_no`(`DL-…`)를 대신한다.
   * ⛔ 그 옛 채번은 일자 키가 **KST** 였고 공용 서비스를 거치지 않았다(`document-issue-delivery.ts`).
   * 이 자리로 옮기면서 그 예외가 사라진다 — 기간 축은 다른 형제와 같이 서버 UTC 날짜다.
   * ⚠ `SU` 는 실측으로 비어 있었다(겹친 것은 `SR` 뿐 · 통보 191).
   */
  SHIPPING_UNIT: 'SU',
};

/** 규칙이 없는 문서 유형의 기본 패턴은 `{PREFIX}-{YYYYMMDD}-{SEQ4}` 다(`plan.md` §0 #3) —
 * 접두어는 «등재할 때» 풀어 넣으므로 여기 남는 것은 그 뒤 조각이다. */
const DEFAULT_PATTERN_SUFFIX = '-{YYYYMMDD}-{SEQ4}';

/** 값 목록이 없다 — 시드된 유일한 값이 이것이고, 그 밖은 던진다(I-2.md §7-2). */
const DAILY = 'DAILY';
const MAX_BATCH_SIZE = 1000;

interface RuleRow {
  numbering_rule_id: bigint;
  pattern: string;
  reset_cycle_code: string;
  is_active: boolean;
}

/**
 * 전표 번호 한 자리. 32 전표가 이것만 부른다(`plan-api.md` §5.5 표).
 * ⛔ **Prisma 를 받는다** — 다른 코어와 달리 호출자의 `tx` 로 돌지 않는다.
 */
@Injectable()
export class NumberingService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 전표 번호 한 건. 규칙(`app.numbering_rule`)이 있으면 그 패턴, 없으면 기본 패턴.
   * 같은 (규칙, 기간)에서 둘이 동시에 불러도 값이 겹치지 않는다 — 카운터를 한 문장으로
   * 올린다.
   *
   * ⛔ `tx` 를 받지 않는다 — 안에서 올리면 ① 롤백이 번호를 되돌려 호출자의 재시도가
   *   «같은 번호»를 다시 뽑고 ② 카운터 행 잠금이 전표 커밋까지 가서 같은 (유형·영업일)이
   *   직렬화된다. 대가는 결번인데, 계약이 번호의 연속을 요구하지 않는다(I-2.md R-2).
   *
   * ⛔ **`$transaction` 을 «열기 전»에 부른다** — 열린 트랜잭션 «안»에서 부르면 그 요청이
   *   커넥션을 둘 쥐게 되고, 동시 요청이 풀(기본 `cpu×2+1`)에 이르면 서로를 기다려
   *   `P2024` 로 죽는다. 받은 «문자열»만 트랜잭션에 넘긴다.
   *
   * @param periodDate 리셋 주기 키를 만드는 날짜(`YYYY-MM-DD`). ⛔ 서버가 「오늘」로 다시
   *   잡지 않는다 — 호출자가 이미 가진 날짜를 그대로 준다(입고는 businessDate, P/O 는
   *   orderDate). 공유계약 C-8 「business_date 는 클라이언트가 보낸다」와 같은 이유.
   * @param plantId 공장 지정 규칙이 있으면 그것이 전역 규칙을 이긴다.
   */
  async next(documentTypeCode: string, plantId: bigint | null, periodDate: string): Promise<string> {
    return (await this.nextMany(documentTypeCode, plantId, periodDate, 1))[0];
  }

  /**
   * 한 요청에 쓸 연속 번호를 한 번에 예약한다. 예약 뒤 업무가 실패하면 번호는 결번으로 남지만,
   * 같은 배치 안에서는 다른 호출이 끼어들지 않는다(결정 — 통보 106).
   */
  async nextMany(
    documentTypeCode: string,
    plantId: bigint | null,
    periodDate: string,
    quantity: number,
  ): Promise<string[]> {
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_BATCH_SIZE) {
      throw new Error(`묶음 채번 수량은 1~${MAX_BATCH_SIZE}의 정수여야 한다: ${quantity}`);
    }
    const rule = await this.rule(documentTypeCode, plantId);
    if (rule.reset_cycle_code !== DAILY) {
      throw new Error(
        `채번 리셋 주기를 풀 수 없다: ${documentTypeCode} / ${rule.reset_cycle_code} — ` +
          `값 목록이 없어 ${DAILY} 만 푼다 (공유계약 F-6)`,
      );
    }
    const periodKey = periodDate.replace(/-/g, '');
    const increment = BigInt(quantity);
    const counter = await this.prisma.$queryRaw<{ last_value: bigint }[]>`
      INSERT INTO app.numbering_counter (numbering_rule_id, period_key, last_value)
           VALUES (${rule.numbering_rule_id}, ${periodKey}, ${increment})
      ON CONFLICT ON CONSTRAINT uq_numbering_counter
        DO UPDATE SET last_value = app.numbering_counter.last_value + EXCLUDED.last_value,
                      updated_at = clock_timestamp()
        RETURNING last_value`;
    const first = counter[0].last_value - increment + 1n;
    return Array.from({ length: quantity }, (_, index) =>
      render(rule.pattern, documentTypeCode, periodKey, first + BigInt(index)),
    );
  }

  /**
   * ⛔ `is_active` 를 조회 `WHERE` 에 넣지 않는다 — `uq_numbering_rule` 에 그 칸이 없어
   * 비활성 행이 하나 있으면 조회는 실패하고 자동 생성은 유일 충돌로 막혀 그 문서 유형이
   * 영영 번호를 못 받는다(I-2.md R-3). 대신 찾은 행이 비활성이면 던진다.
   */
  private async rule(documentTypeCode: string, plantId: bigint | null): Promise<RuleRow> {
    const found = await this.prisma.numbering_rule.findMany({
      where: {
        document_type_code: documentTypeCode,
        lot_type_code: null,
        OR: [{ plant_id: plantId }, { plant_id: null }],
      },
    });
    // 공장 지정본이 전역본을 이긴다(결재선 선택과 같은 층 규칙).
    const specific = found.filter((row) => row.plant_id !== null);
    const rule = (specific.length > 0 ? specific : found)[0];
    if (rule) {
      if (!rule.is_active) {
        throw new Error(`채번 규칙이 비활성이다: ${documentTypeCode} — 되살리거나 지워야 한다 (I-2.md R-3)`);
      }
      return rule;
    }

    // ⛔ `DO NOTHING` 은 충돌 시 `RETURNING` 이 0행이라 재-SELECT 를 부른다. `updated_at`
    //    만 건드려 «항상 한 행을 돌려받는다». `is_active` 를 여기서 되살리지 않는다 —
    //    운영자가 내린 플래그를 켜는 것은 도출이 아니라 상태 쓰기다.
    // ⚠ `uq_numbering_rule` 은 제약이 아니라 **표현식 UNIQUE INDEX** 라 `ON CONSTRAINT`
    //    를 못 쓰고 표현식으로 추론한다(baseline:2595).
    const pattern = prefixOf(documentTypeCode) + DEFAULT_PATTERN_SUFFIX;
    const created = await this.prisma.$queryRaw<RuleRow[]>`
      INSERT INTO app.numbering_rule (document_type_code, pattern, reset_cycle_code)
           VALUES (${documentTypeCode}, ${pattern}, ${DAILY})
      ON CONFLICT (document_type_code, COALESCE(plant_id, 0), COALESCE(lot_type_code, ''))
        DO UPDATE SET updated_at = clock_timestamp()
        RETURNING numbering_rule_id, pattern, reset_cycle_code, is_active`;
    return created[0];
  }
}

/**
 * ⛔ **실측한 토큰만** 푼다. 모르는 토큰을 리터럴로 남기지 않는다 — 그러면 `{PLANT}` 가
 * 번호에 그대로 박힌 전표가 생기고 그건 데이터로 남아 되돌리기 비싸다. 던지면 규칙을
 * 넣은 사람이 즉시 안다(공유계약 F-6).
 */
function render(pattern: string, documentTypeCode: string, day: string, value: bigint): string {
  // ⛔ 토큰 안을 `[^}]+` 로 «넓게» 잡는다 — `[A-Za-z0-9]+` 면 `{PLANT_CODE}` 처럼 `_` 든
  //    토큰이 매치되지 않아 중괄호째 번호에 박힌다. 코드값 관례가 전부 SNAKE_CASE 다.
  return pattern.replace(/\{([^}]+)\}/g, (token, name: string) => {
    if (name === 'YYYYMMDD') return day;
    if (name === 'YYMMDD') return day.slice(2);
    // 자리를 넘으면 그대로 늘어난다 — 잘라 내면 번호가 겹친다.
    const seq = /^SEQ(\d+)$/.exec(name);
    if (seq) return String(value).padStart(Number(seq[1]), '0');
    throw new Error(
      `채번 패턴의 토큰을 풀 수 없다: ${token} (${documentTypeCode} / ${pattern}) — ` +
        '푸는 토큰은 {SEQn}·{YYMMDD}·{YYYYMMDD} 뿐이다 (공유계약 F-6)',
    );
  });
}

function prefixOf(documentTypeCode: string): string {
  const prefix = DEFAULT_PREFIX[documentTypeCode];
  if (!prefix) {
    throw new Error(
      `기본 접두어를 모르는 문서 유형이다: ${documentTypeCode} — 채번 규칙을 등재하거나 ` +
        'numbering.service.ts 의 DEFAULT_PREFIX 에 더한다 (지어내지 않는다)',
    );
  }
  return prefix;
}
