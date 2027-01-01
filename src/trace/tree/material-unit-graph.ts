import { GraphStep, TraceGraphResult, followGraph } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import type { TraceEdge, TraceNodeBody, TraceOtherNode } from './forward-expand';
import { MaterialUnit, materialUnit, unitKeysOf } from './material-unit';
import { TraceLotNode } from './trace-node-facts';
import type { TraceGraph, TraceNode } from './trace-tree.service';

/** 자재 LOT 여럿을 합친 계보 항목 — LOT 칸은 대표 LOT 것이고 수량은 원래 LOT 수량의 합이다. */
export type MaterialUnitNode = Omit<TraceLotNode, 'kind' | 'split' | 'producedAt'> & { kind: 'MATERIAL_UNIT'; materialUnit: MaterialUnit };

type Expand = (frontier: string[]) => Promise<GraphStep<TraceOtherNode, TraceEdge>>;
const isLot = (key: string) => key.startsWith('L:');
/** LOT 키 → 접은 그래프의 항목 키. 자재가 아니면 그대로다. */
export const unitNodeKey = (key: string, unitOf: ReadonlyMap<string, string>): string => (unitOf.has(key) ? `U:${unitOf.get(key) as string}` : key);

/** 봉지 그대로 따라가면서 자재 LOT 의 묶음 키를 모은다. LOT 상한은 묶음을 하나로 센다 — 입하 하나에 봉지가 수백 개다. */
export async function followUnits(prisma: PrismaService, roots: readonly string[], expand: Expand): Promise<{
  graph: TraceGraphResult<TraceOtherNode, TraceEdge>; unitOf: Map<string, string>;
}> {
  const unitOf = new Map<string, string>();
  const resolve = async (keys: readonly string[]) => {
    const found = await unitKeysOf(prisma, keys.filter((key) => isLot(key) && !unitOf.has(key)).map((key) => BigInt(key.slice(2))));
    for (const [lotId, unitKey] of found) unitOf.set(`L:${lotId}`, unitKey);
  };
  await resolve(roots);
  const graph = await followGraph({
    roots,
    expand: async (frontier) => {
      const step = await expand(frontier);
      await resolve(step.reached);
      return step;
    },
    countLots: (keys) => new Set([...keys].map((key) => unitOf.get(key) ?? key)).size,
  });
  return { graph, unitOf };
}

/**
 * 봉지 계보를 묶음 계보로 접는다 — 같은 묶음의 자재 LOT 은 한 항목, 그 사이 분할 줄은 빠지고, 투입·재고 줄은 합친다.
 * 생산·반제품 LOT 은 건드리지 않는다.
 */
export function collapseUnits(graph: TraceGraph, unitOf: ReadonlyMap<string, string>, numbers: ReadonlyMap<string, string>, held: ReadonlySet<number>): TraceGraph {
  const lots = new Map(graph.nodes.filter((node) => unitOf.has(node.nodeKey)).map((node) => [node.nodeKey, node as TraceLotNode]));
  const children = new Set(graph.edges.flatMap((edge) => (edge.kind === 'SPLIT' ? [edge.to] : edge.kind === 'SPLIT_FROM' ? [edge.from] : [])));
  const consumed = new Set(graph.edges.filter((edge) => edge.kind === 'CONSUMED').map((edge) => edge.to));
  const stockKeys = new Map(graph.edges.filter((edge) => edge.kind === 'STOCKED' && unitOf.has(edge.from))
    .map((edge) => [edge.to, `K:${unitOf.get(edge.from) as string}:${edge.to.split(':')[2]}`]));
  const keyOf = (key: string): string => stockKeys.get(key) ?? unitNodeKey(key, unitOf);
  const unitFrom = (unitKey: string, members: readonly TraceLotNode[]) => materialUnit(unitKey, numbers.get(unitKey) ?? '', members.map((node) => ({ ...node.lot, held: held.has(node.lot.lotId) })));

  const membersOf = new Map<string, TraceLotNode[]>();
  for (const [key, node] of lots) push(membersOf, unitOf.get(key) as string, node);

  const nodes = new Map<string, TraceNode>();
  for (const node of graph.nodes) {
    const key = keyOf(node.nodeKey);
    const before = nodes.get(key);
    if (unitOf.has(node.nodeKey)) {
      if (before === undefined) nodes.set(key, unitNode(key, membersOf.get(unitOf.get(node.nodeKey) as string) as TraceLotNode[]));
    } else if (before === undefined) nodes.set(key, key === node.nodeKey ? node : { ...node, nodeKey: key });
    else nodes.set(key, { ...before, qty: Number(before.qty) + Number((node as TraceNodeBody).qty) } as TraceNode);
  }

  const groups = new Map<string, { edge: TraceEdge; raw: TraceEdge[] }>();
  for (const edge of graph.edges) {
    const moved = { ...edge, from: keyOf(edge.from), to: keyOf(edge.to) };
    if (moved.from === moved.to) continue;
    const id = `${moved.from}|${moved.to}|${moved.kind}`;
    const group = groups.get(id);
    if (group === undefined) groups.set(id, { edge: moved, raw: [edge] });
    else group.raw.push(edge);
  }
  const edges = [...groups.values()].map(({ edge, raw }) => {
    const materials = raw.flatMap((one) => lots.get(one.from) ?? lots.get(one.to) ?? []);
    if (materials.length === 0) return edge;
    const merged = mergeEdges(edge, raw);
    return edge.kind !== 'CONSUMED' ? merged : { ...merged, materialUnit: unitFrom(unitOf.get(materials[0].nodeKey) as string, materials) };
  });
  const lotCount = [...nodes.keys()].filter((key) => isLot(key) || key.startsWith('U:')).length;
  return { root: keyOf(graph.root), nodes: [...nodes.values()], edges, limit: { ...graph.limit, lotCount } };

  function unitNode(nodeKey: string, members: TraceLotNode[]): MaterialUnitNode {
    const roots = members.filter((node) => !children.has(node.nodeKey));
    const lead = [...(roots.length > 0 ? roots : members)].sort((a, b) => a.lot.lotId - b.lot.lotId)[0];
    // 역방향은 투입한 LOT 만 센다 — 따라 올라간 원래 LOT 은 투입한 봉지가 아니다.
    const used = members.filter((node) => consumed.has(node.nodeKey));
    return {
      nodeKey, kind: 'MATERIAL_UNIT', lot: lead.lot, item: lead.item, qty: sum(roots.map((node) => node.qty)), uomCode: lead.uomCode,
      ...(lead.material === undefined ? {} : { material: lead.material }),
      materialUnit: unitFrom(nodeKey.slice(2), used.length > 0 ? used : members),
    };
  }
}

/** 봉지마다 하나이던 줄을 하나로 — 수량은 합, 시각은 처음·마지막. 기록과 추정이 섞이면 추정으로 적는다. */
function mergeEdges(edge: TraceEdge, raw: readonly TraceEdge[]): TraceEdge {
  const total = (pick: (one: TraceEdge) => number | null | undefined) => {
    const values = raw.map(pick).filter((value): value is number => value !== null && value !== undefined);
    return values.length === 0 ? null : sum(values);
  };
  const first = raw.flatMap((one) => one.firstAt ?? []).sort()[0];
  const last = raw.flatMap((one) => one.lastAt ?? []).sort().at(-1);
  const match = raw.find((one) => one.materialQty !== null && one.materialQty !== undefined);
  return {
    ...edge, qty: total((one) => one.qty), basis: raw.find((one) => one.basis !== 'RECORDED')?.basis ?? 'RECORDED',
    ...(first === undefined ? {} : { firstAt: first }), ...(last === undefined ? {} : { lastAt: last }),
    ...(edge.materialQty === undefined ? {} : {
      materialQty: total((one) => one.materialQty), materialUomCode: match?.materialUomCode ?? null, allocationMethodCode: match?.allocationMethodCode ?? null,
    }),
  };
}

/** 소수 여섯 자리까지 — 봉지 수백 개를 더하며 생기는 부동소수 오차를 지운다(DB 수량 자릿수와 같다). */
const sum = (values: readonly number[]): number => Number(values.reduce((total, value) => total + value, 0).toFixed(6));

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}
