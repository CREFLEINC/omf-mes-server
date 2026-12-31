import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { TerminalContext } from '../../auth/terminal-context';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { MATERIAL_SPLIT_SOURCES } from '../../core/lot';
import {
  contains, DirectLabelRow, directLabelRowsSql, directLabelView, DirectRegistrationLotView,
} from '../../inventory/direct-registration/direct-registration-lot-query.service';
import { addDays, localDate, zonedToUtc } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { BundleLabelRow, bundleLabelRowsSql, bundleLabelViews, GoodsIssueBundleView } from '../goods-issue-bundle/goods-issue-bundle-query.service';
import { cartsById, PickingCartView } from '../picking/picking-cart-view';
import { SplitLabelRow, splitLabelRowsSql, splitLabelViews, SplitMaterialLotView } from '../split-material-lot/split-material-lot-query.service';
import {
  anyLabels, bundlesWithLot, LabelKind, LabelKindFilter, LabelScope, labelsInState, labelsOfCode, LabelState, LabelWindow, printLabelKeysSql,
} from './print-label-keys';
import { splitFamilies } from './split-family';

export interface PrintLabelQuery {
  warehouseId?: number;
  labelState?: LabelState;
  kind?: LabelKind;
  dateFrom?: string; dateTo?: string;
  otherDateFrom?: string; otherDateTo?: string;
  batchNo?: string;
  q?: string; code?: string; lotIds?: number[];
  /** 함께 나눈 소포장을 한 줄로 묶는다. */
  groupSplits?: boolean;
  sort?: LabelSort;
  page?: number; size?: number;
}

type LabelSort = 'NEWEST' | 'OLDEST' | 'PLACE';
interface Layout { sort: LabelSort; grouped: boolean }

/** 계약 `PrintLabel` — split · bundle · cart · direct 중 kind 의 것만 차 있다. */
export interface PrintLabelView {
  kind: LabelKind;
  labelState: LabelState;
  split: SplitMaterialLotView | null;
  splitNo: number | null;
  siblingLotIds: number[];
  groupQty: number | null;
  bundle: GoodsIssueBundleView | null;
  cart: PickingCartView | null;
  direct: DirectRegistrationLotView | null;
}

export interface PrintLabelList extends PagedResponse<PrintLabelView> {
  kindCounts: { split: number; bundle: number; cart: number; direct: number };
  otherStateTotal: number | null;
}

interface KeyRow { split: bigint; bundle: bigint; cart: bigint; direct: bigint; total: bigint; kind: LabelKind | null; id: bigint | null; ids: bigint[] | null; qty: Prisma.Decimal | null; n: bigint | null }

/** 「발행함」의 기본 폭 — 분할 LOT 라벨 목록과 같다. */
const PRINTED_DEFAULT_DAYS = 7;
const BY_LOT_NO = Prisma.sql`length(lot_no), lot_no, id`;
const TIES = Prisma.sql`kind_order, line_order NULLS LAST, row_order, ${BY_LOT_NO}`;
const ORDERS: Record<LabelSort, Prisma.Sql> = {
  NEWEST: Prisma.sql`at DESC, ${TIES}`,
  OLDEST: Prisma.sql`at ASC, ${TIES}`,
  PLACE: Prisma.sql`place ASC NULLS LAST, ${TIES}`,
};

/** 창고 POP 의 라벨 목록 — 분할 LOT · 묶음 · 대차 · 직접 등록 라벨을 합쳐 거르고 쪽을 나눈다(사용자 승인 2026-12-26). */
@Injectable()
export class PrintLabelQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: PrintLabelQuery, terminal: TerminalContext, now = new Date()): Promise<PrintLabelList> {
    const page = pageRequest(query);
    const code = query.code?.trim() ?? '';
    const exact = code !== '' || query.lotIds !== undefined;
    const scope = await this.scope(exact ? { ...query, batchNo: undefined } : query, terminal);
    const layout: Layout = { sort: query.sort ?? 'NEWEST', grouped: query.groupSplits === true && !exact };
    const search = query.q?.trim() ?? '';
    const keys = (from: LabelKindFilter, hit: Prisma.Sql): Promise<KeyRow[]> => this.keys(scope, from, hit, layout, page);
    let found: KeyRow[];
    let otherStateTotal: number | null = null;
    if (query.lotIds !== undefined) found = await keys({ split: Prisma.sql`SELECT unnest(${query.lotIds.map(BigInt)}::bigint[]) AS lot_id` }, anyLabels);
    else if (code !== '') {
      found = await keys(labelsOfCode(code), anyLabels);
      if (Number(found[0].total) === 0) found = await keys(bundlesWithLot(code), anyLabels);
    } else {
      const state = query.labelState ?? 'UNPRINTED';
      const hit = Prisma.sql`${query.kind === undefined ? Prisma.sql`true` : Prisma.sql`kind = ${query.kind}`} AND ${search === '' ? Prisma.sql`true` : Prisma.sql`found_text ILIKE ${contains(search)}`}`;
      const timezone = await this.timezone(terminal.plantId);
      const other = state === 'UNPRINTED' ? 'PRINTED' : 'UNPRINTED';
      const [rows, others] = await Promise.all([
        keys(labelsInState(scope, state, windowOf(state, query.dateFrom, query.dateTo, timezone, now)), hit),
        search === '' ? null
          : this.keys(scope, labelsInState(scope, other, windowOf(other, query.otherDateFrom, query.otherDateTo, timezone, now)), hit, layout, { take: 0, skip: 0 }),
      ]);
      found = rows;
      otherStateTotal = others === null ? null : Number(others[0].total);
    }
    const [counts] = found;
    return {
      ...pagedResponse(await this.views(scope, found, layout.grouped), Number(counts.total), page),
      kindCounts: { split: Number(counts.split), bundle: Number(counts.bundle), cart: Number(counts.cart), direct: Number(counts.direct) },
      otherStateTotal,
    };
  }

  private keys(scope: LabelScope, from: LabelKindFilter, hit: Prisma.Sql, { sort, grouped }: Layout, page: { take: number; skip: number }): Promise<KeyRow[]> {
    return this.prisma.$queryRaw<KeyRow[]>`
      WITH label AS MATERIALIZED (${printLabelKeysSql(scope, from)}), hit AS (SELECT * FROM label WHERE ${hit}), line AS (
        SELECT kind, kind_order, ${sort === 'OLDEST' ? Prisma.sql`MIN(at)` : Prisma.sql`MAX(at)`} AS at, MIN(place) AS place, MIN(line_order) AS line_order, MIN(row_order) AS row_order,
               (array_agg(lot_no ORDER BY ${BY_LOT_NO}))[1] AS lot_no, (array_agg(id ORDER BY ${BY_LOT_NO}))[1] AS id, array_agg(id ORDER BY ${BY_LOT_NO}) AS ids, SUM(qty) AS qty
          FROM hit GROUP BY kind, kind_order, ${grouped ? Prisma.sql`COALESCE(group_key, id::text)` : Prisma.sql`id`})
      SELECT c.*, p.*
        FROM (SELECT COUNT(*) FILTER (WHERE kind = 'SPLIT') AS split, COUNT(*) FILTER (WHERE kind = 'BUNDLE') AS bundle,
                     COUNT(*) FILTER (WHERE kind = 'CART') AS cart, COUNT(*) FILTER (WHERE kind = 'DIRECT') AS direct, (SELECT COUNT(*) FROM line) AS total FROM label) c
        LEFT JOIN (SELECT kind, id, ids, qty, ROW_NUMBER() OVER (ORDER BY ${ORDERS[sort]}) AS n FROM line
                    ORDER BY n LIMIT ${page.take} OFFSET ${page.skip}) p ON true
       ORDER BY p.n`;
  }

  /** 단말이 여는 라벨 화면의 종류만 본다 — 분할 · 묶음 · 대차는 창고 단말, 직접 등록은 창고 단말이거나 라벨 공정 단말(`terminal.service.ts` 의 화면 규칙과 같다). */
  private async scope(query: PrintLabelQuery, terminal: TerminalContext): Promise<LabelScope> {
    const ownWarehouse = terminal.warehouseId ?? null;
    const canDirect = ownWarehouse !== null
      || await this.prisma.terminal_process.count({ where: { terminal_id: terminal.terminalId, can_print_label: true } }) > 0;
    return {
      plantId: terminal.plantId,
      warehouseId: ownWarehouse ?? (query.warehouseId === undefined ? null : BigInt(query.warehouseId)),
      kinds: [...(ownWarehouse === null ? [] : ['SPLIT', 'BUNDLE', 'CART'] as const), ...(canDirect ? ['DIRECT'] as const : [])],
      batchNo: query.batchNo?.trim() ?? '',
    };
  }

  private async views(scope: LabelScope, keys: readonly KeyRow[], grouped: boolean): Promise<PrintLabelView[]> {
    const idsOf = (kind: LabelKind): bigint[] => keys.flatMap((key) => (key.kind === kind && key.id !== null ? [key.id] : []));
    const numbered = keys.flatMap((key) => (key.kind === 'SPLIT' && key.ids?.length === 1 ? key.ids : []));
    const views = new Map((await Promise.all([this.splits(scope, idsOf('SPLIT'), numbered), this.bundles(scope, idsOf('BUNDLE')), this.carts(idsOf('CART')), this.directs(scope, idsOf('DIRECT'))]))
      .flatMap((each) => [...each]));
    return keys.flatMap((key) => {
      const view = views.get(`${key.kind}:${key.id}`);
      if (view === undefined) return [];
      if (!grouped || key.kind !== 'SPLIT' || key.ids === null) return [view];
      return [{ ...view, splitNo: key.ids.length > 1 ? null : view.splitNo, siblingLotIds: key.ids.map(Number), groupQty: Number(key.qty) }];
    });
  }

  private async splits(scope: LabelScope, ids: readonly bigint[], numbered: readonly bigint[]): Promise<[string, PrintLabelView][]> {
    if (ids.length === 0) return [];
    // 함께 나눈 봉지까지 읽는다 — 몇 번째 봉지인지는 쪽 밖이나 이미 찍은 봉지까지 세어야 바뀌지 않는다. 묶은 줄은 번호가 없어 읽지 않는다.
    const family = Prisma.sql`
      WITH root AS (SELECT unnest(ARRAY[l.lot_id, l.parent_lot_id]) AS lot_id FROM trace.lot l WHERE l.lot_id = ANY(${numbered}::bigint[]))
      SELECT unnest(${ids}::bigint[]) AS lot_id UNION SELECT lot_id FROM root WHERE lot_id IS NOT NULL
      UNION SELECT c.lot_id FROM trace.lot c JOIN root ON root.lot_id = c.parent_lot_id WHERE c.source_type_code IN (${Prisma.join(MATERIAL_SPLIT_SOURCES)})`;
    const all = await this.prisma.$queryRaw<SplitLabelRow[]>(splitLabelRowsSql(scope.plantId, warehouseIds(scope), null, family));
    const wanted = new Set(ids);
    const rows = all.filter((row) => wanted.has(row.lot_id));
    const families = splitFamilies(all);
    const views = await splitLabelViews(this.prisma, rows);
    return rows.map((row, index) => [`SPLIT:${row.lot_id}`, { ...blank('SPLIT', row.unprinted), split: views[index], ...families.get(row.lot_id) }]);
  }

  private async bundles(scope: LabelScope, ids: readonly bigint[]): Promise<[string, PrintLabelView][]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.$queryRaw<BundleLabelRow[]>`
      SELECT * FROM (${bundleLabelRowsSql(scope.plantId, warehouseIds(scope))}) b WHERE b.label_line_id = ANY(${ids}::bigint[])`;
    const views = await bundleLabelViews(this.prisma, rows);
    return rows.map((row, index) => [`BUNDLE:${row.label_line_id}`, { ...blank('BUNDLE', row.unprinted), bundle: views[index] }]);
  }

  private async carts(ids: readonly bigint[]): Promise<[string, PrintLabelView][]> {
    if (ids.length === 0) return [];
    return (await cartsById(this.prisma, ids)).map((cart) =>
      [`CART:${cart.pickingCartId}`, { ...blank('CART', cart.labelIssue === null || cart.labelIssue.lastPrintOutcomeCode === 'FAILED'), cart }]);
  }

  private async directs(scope: LabelScope, ids: readonly bigint[]): Promise<[string, PrintLabelView][]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.$queryRaw<DirectLabelRow[]>(directLabelRowsSql(scope.plantId, Prisma.sql`AND l.lot_id = ANY(${ids}::bigint[])`));
    return rows.map((row) => [`DIRECT:${row.lot_id}`, { ...blank('DIRECT', row.issue_count === null || row.last_outcome === 'FAILED'), direct: directLabelView(row) }]);
  }

  private async timezone(plantId: bigint): Promise<string> {
    return (await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } })).timezone_code;
  }
}

const warehouseIds = ({ warehouseId }: LabelScope): bigint[] => (warehouseId === null ? [] : [warehouseId]);

function blank(kind: LabelKind, unprinted: boolean): PrintLabelView {
  return { kind, labelState: unprinted ? 'UNPRINTED' : 'PRINTED', split: null, splitNo: null, siblingLotIds: [], groupQty: null, bundle: null, cart: null, direct: null };
}

/** 공장 현지 날짜(양 끝 포함) — 「발행함」은 찍은 만큼 쌓이므로 시작을 안 보내면 끝에서 7일이다. */
function windowOf(state: LabelState, from: string | undefined, to: string | undefined, timezone: string, now: Date): LabelWindow {
  const last = to ?? (state === 'PRINTED' ? localDate(now, timezone) : undefined);
  const first = from ?? (state === 'PRINTED' && last !== undefined ? addDays(last, 1 - PRINTED_DEFAULT_DAYS) : undefined);
  return {
    start: first === undefined ? null : zonedToUtc(first, '00:00:00', timezone),
    end: last === undefined ? null : zonedToUtc(addDays(last, 1), '00:00:00', timezone),
  };
}
