import { BpmnModdle } from 'bpmn-moddle';
import { layoutProcess } from 'bpmn-auto-layout';
import { InvalidDiagramError } from '../errors.js';

/**
 * Full BPMN auto layout (card D6, docs/spec/12 "Validation and layout").
 *
 * `bpmn-auto-layout` only places the first process (measured in card D5).
 * This module keeps the library for what it is good at — the horizontal
 * column order and the node sizes of one process — and adds everything the
 * library omits:
 *
 * - every process is laid out on its own through a single-process
 *   definitions document; columns (x) and sizes are read back;
 * - lanes become horizontal bands across the full pool width: a node lives
 *   in the band of its innermost lane and keeps its column, nodes that
 *   would overlap within a band are stacked into rows, nested lanes nest
 *   their bands inside the parent band, a node without a lane joins the
 *   first band (a boundary event follows its host);
 * - participants become pool boxes with the usual 30 px label strip,
 *   stacked vertically in collaboration order; a participant without a
 *   process stays a collapsed box of fixed height;
 * - sequence flows are re-routed orthogonally border-to-border and never
 *   through their own source or target shape, message flows run
 *   vertically between pools, text annotations are placed next to and
 *   data objects/stores below their associated element, each with an edge.
 *
 * The semantic part of the source is never touched — only a fresh BPMNDI
 * section is attached. Every step is a deterministic function of the
 * input, so the same source always yields byte-identical output. Elements
 * that still lack DI are rejected by the completeness check in `bpmn.ts`
 * with their ids (that check stays the final gate).
 */

/** Loose moddle element view (same deliberate narrowing as in `bpmn.ts`). */
interface M {
  $type?: string;
  id?: string;
  set(key: string, value: unknown): void;
  [key: string]: unknown;
}

interface Parsed {
  rootElement: M;
  elementsById: Record<string, M>;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Pt {
  x: number;
  y: number;
}

interface ShapePlan {
  el: M;
  box: Box;
  horizontal?: boolean;
  expanded?: boolean;
  attachedTo?: M;
}

interface EdgePlan {
  el: M;
  points: Pt[];
}

/** A lane band, or the anonymous content band of a pool without lanes. */
interface Band {
  lane?: M;
  nodes: M[];
  free: { attached: M; anchor: M; kind: 'annotation' | 'data' }[];
  children: Band[];
}

/** One scope level (a process or a sub-process): root band + lane bands. */
interface Level {
  root: Band;
  top: Band[];
}

interface LevelResult {
  relative: Map<M, Box>;
  /** Lane frames with their nesting depth (top-level lanes are 0). */
  lanes: { lane: M; box: Box; depth: number }[];
  height: number;
}

interface Container {
  participant?: M;
  process?: M;
  box: Box;
}

/** Geometry constants (px, chosen to match the bpmn-js look). */
const POOL_X = 40;
const FIRST_POOL_Y = 60;
const LABEL_W = 30;
const POOL_GAP_Y = 120;
const PAD_CONTENT_L = 50;
const PAD_CONTENT_R = 60;
const PAD_BAND_V = 20;
const SHELF_GAP_Y = 40;
const MIN_LANE_H = 100;
const MIN_POOL_H = 140;
const MIN_POOL_W = 240;
const COLLAPSED_POOL_W = 460;
const COLLAPSED_POOL_H = 100;
const KEEP_GAP_X = 60;
const ANN_GAP_X = 40;
const DATA_GAP_Y = 60;
/** Clearance between a route and an obstacle edge it slips past. */
const CHANNEL_GAP = 20;
const SUB_PAD_L = 20;
const SUB_PAD_R = 40;
const SUB_PAD_T = 50;
const SUB_PAD_B = 30;
const MIN_SUB_W = 180;
const MIN_SUB_H = 120;
const BACK_ROUTE_Y = 40;
const OVERLAP_EPS = 0.5;
const HIT_EPS = 2;

/** The schema is immutable once built; one instance serves every request. */
const moddle = new BpmnModdle();

function list(element: M, key: string): M[] {
  const value = element[key];
  return Array.isArray(value) ? (value as M[]) : [];
}

function ref(element: M, key: string): M | undefined {
  const value = element[key];
  return typeof value === 'object' && value !== null ? (value as M) : undefined;
}

const right = (b: Box): number => b.x + b.w;
const bottom = (b: Box): number => b.y + b.h;
const cx = (b: Box): number => b.x + b.w / 2;
const cy = (b: Box): number => b.y + b.h / 2;

function boxesOverlap(a: Box, b: Box): boolean {
  return (
    a.x + OVERLAP_EPS < b.x + b.w &&
    b.x + OVERLAP_EPS < a.x + a.w &&
    a.y + OVERLAP_EPS < b.y + b.h &&
    b.y + OVERLAP_EPS < a.y + a.h
  );
}

/** Default sizes for elements the base layout did not measure. */
function defaultSize(el: M): { w: number; h: number } {
  const type = el.$type ?? '';
  if (type === 'bpmn:DataObjectReference') return { w: 36, h: 50 };
  if (type === 'bpmn:DataStoreReference') return { w: 50, h: 50 };
  if (type === 'bpmn:TextAnnotation') return { w: 120, h: 80 };
  if (type.endsWith('Gateway')) return { w: 50, h: 50 };
  if (type.endsWith('Event')) return { w: 36, h: 36 };
  return { w: 100, h: 80 };
}

/**
 * Columns and sizes of one process from `bpmn-auto-layout`: the process is
 * wrapped into a single-process definitions document, laid out by the
 * library and its shape bounds are read back. The library's y values are
 * ignored on purpose — lanes decide the vertical position, not the library.
 */
async function baseLayout(process: M): Promise<Map<string, Box>> {
  const defs = moddle.create('bpmn:Definitions', {
    id: 'BpmnLayoutTmp',
    targetNamespace: 'http://bpmn.io/schema/bpmn',
    rootElements: [process],
  });
  const written = (await moddle.toXML(defs, { format: false })) as { xml?: string };
  const xml = written.xml ?? '';
  const coords = new Map<string, Box>();
  let laidOut: string;
  try {
    laidOut = await layoutProcess(xml);
  } catch {
    // Degenerate scopes (no flows at all) make the library fail; the
    // fallback sizes then carry the whole layout alone.
    return coords;
  }
  // Read the shape bounds straight from the library output. A regex over
  // the library's own serialisation is deliberate: at the 512 KB size cap a
  // full second moddle parse would eat a large share of the time limit,
  // and only these bounds are of interest.
  const shapePattern = /<bpmndi:BPMNShape\b([\s\S]*?)<\/bpmndi:BPMNShape>/g;
  for (const match of laidOut.matchAll(shapePattern)) {
    const body = match[1] ?? '';
    const target = /bpmnElement="([^"]+)"/.exec(body)?.[1];
    const bounds =
      /<dc:Bounds\b[^>]*x="(-?[\d.]+)"[^>]*y="(-?[\d.]+)"[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"/.exec(
        body,
      );
    if (target === undefined || bounds === null) continue;
    coords.set(target, {
      x: Number(bounds[1]),
      y: Number(bounds[2]),
      w: Number(bounds[3]),
      h: Number(bounds[4]),
    });
  }
  return coords;
}

/** Synthetic process holding exactly the children of a sub-process, so the
 * library computes columns for the embedded level as well. */
function innerProcess(subProcess: M, depth: number): M {
  return moddle.create('bpmn:Process', {
    id: `${subProcess.id ?? 'Sub'}_inner_${depth}`,
    isExecutable: false,
    flowElements: list(subProcess, 'flowElements'),
  });
}

function collectSubProcesses(scope: M, depth: number, into: { el: M; depth: number }[]): void {
  for (const el of list(scope, 'flowElements')) {
    if (el.$type === 'bpmn:SubProcess' && list(el, 'flowElements').length > 0) {
      into.push({ el, depth });
      collectSubProcesses(el, depth + 1, into);
    }
  }
}

function laneChildren(lane: M): M[] {
  const childSet = ref(lane, 'childLaneSet');
  return childSet === undefined ? [] : list(childSet, 'lanes');
}

function topLanes(scope: M): M[] {
  const out: M[] = [];
  for (const laneSet of list(scope, 'laneSets')) out.push(...list(laneSet, 'lanes'));
  return out;
}

const isAnnotation = (el: M): boolean => el.$type === 'bpmn:TextAnnotation';
const isDataNode = (el: M): boolean =>
  el.$type === 'bpmn:DataObjectReference' || el.$type === 'bpmn:DataStoreReference';

/** Lane assignment for one process: a node belongs to the innermost lane
 * listing it; children are visited before their parent lane so that the
 * innermost lane wins. */
function deepestLaneMap(scope: M): Map<M, M> {
  const map = new Map<M, M>();
  const visit = (lane: M): void => {
    for (const child of laneChildren(lane)) visit(child);
    for (const node of list(lane, 'flowNodeRef')) {
      if (node.$type !== undefined && !map.has(node)) map.set(node, lane);
    }
  };
  for (const lane of topLanes(scope)) visit(lane);
  return map;
}

/** Everything the band computation needs about one container process. */
class BandContext {
  readonly size = new Map<M, { w: number; h: number }>();
  readonly x = new Map<M, number>();
  readonly hostOfEvent = new Map<M, M>();
  readonly attached = new Map<M, M[]>();
  readonly inner = new Map<M, Level>();
  private fallbackX = 0;

  constructor(readonly coords: Map<string, Box>) {}

  measure(el: M): void {
    if (this.size.has(el)) return;
    const lib = el.id === undefined ? undefined : this.coords.get(el.id);
    this.size.set(el, lib === undefined ? defaultSize(el) : { w: lib.w, h: lib.h });
    if (lib !== undefined) this.x.set(el, lib.x);
    else {
      this.fallbackX += 200;
      this.x.set(el, this.fallbackX);
    }
  }
}

/** The counterpart of an annotation/data association and what it attaches. */
function anchorOf(association: M): { anchor: M; attached: M; kind: 'annotation' | 'data' } | null {
  const source = ref(association, 'sourceRef');
  const target = ref(association, 'targetRef');
  if (source === undefined || target === undefined) return null;
  const pick = (anchor: M, attached: M) =>
    isAnnotation(attached) || isDataNode(attached)
      ? {
          anchor,
          attached,
          kind: isAnnotation(attached) ? ('annotation' as const) : ('data' as const),
        }
      : null;
  return pick(source, target) ?? pick(target, source);
}

/** Build one scope level: lane bands, node assignment, sizes and the inner
 * levels of expanded sub-processes. `laneOf` is only consulted for the
 * top process level; embedded levels ignore lanes (documented decision). */
function buildLevel(scope: M, ctx: BandContext, laneOf: Map<M, M> | null, depth: number): Level {
  const root: Band = { nodes: [], free: [], children: [] };
  const bands = new Map<M, Band>();
  const makeBand = (lane: M): Band => {
    const band: Band = { lane, nodes: [], free: [], children: [] };
    bands.set(lane, band);
    for (const child of laneChildren(lane)) band.children.push(makeBand(child));
    return band;
  };
  const top = laneOf === null ? [] : topLanes(scope).map(makeBand);
  root.children = top;
  const bandOf = new Map<M, Band>();

  const boundaryEvents: M[] = [];
  for (const el of list(scope, 'flowElements')) {
    if (el.$type === 'bpmn:SequenceFlow' || isAnnotation(el) || isDataNode(el)) continue;
    if (el.$type === 'bpmn:BoundaryEvent') {
      boundaryEvents.push(el);
      continue;
    }
    const lane = laneOf?.get(el);
    const band = lane === undefined ? (top[0] ?? root) : (bands.get(lane) ?? top[0] ?? root);
    band.nodes.push(el);
    bandOf.set(el, band);
    if (el.$type === 'bpmn:SubProcess' && list(el, 'flowElements').length > 0) {
      const level = buildLevel(el, ctx, null, depth + 1);
      ctx.inner.set(el, level);
      const res = runLevel(level, ctx);
      const innerRight =
        res.relative.size === 0 ? 0 : Math.max(...[...res.relative.values()].map(right));
      ctx.size.set(el, {
        w: Math.max(innerRight + SUB_PAD_R, MIN_SUB_W),
        h: Math.max(res.height + SUB_PAD_T + SUB_PAD_B, MIN_SUB_H),
      });
      ctx.x.set(el, el.id === undefined ? 0 : (ctx.coords.get(el.id)?.x ?? 0));
    } else {
      ctx.measure(el);
    }
  }
  // Boundary events join the band of their host so they stay attached.
  for (const el of boundaryEvents) {
    const host = ref(el, 'attachedToRef');
    const band = host === undefined ? root : (bandOf.get(host) ?? root);
    band.nodes.push(el);
    bandOf.set(el, band);
    if (host !== undefined) {
      ctx.hostOfEvent.set(el, host);
      const events = ctx.attached.get(host) ?? [];
      events.push(el);
      ctx.attached.set(host, events);
    }
    ctx.measure(el);
  }
  // Annotations and data objects attach to the band of their counterpart.
  const freeNodes = [
    ...list(scope, 'flowElements').filter((el) => isAnnotation(el) || isDataNode(el)),
    ...list(scope, 'artifacts').filter(isAnnotation),
  ];
  for (const el of freeNodes) ctx.measure(el);
  for (const association of list(scope, 'artifacts')) {
    if (association.$type !== 'bpmn:Association' && association.$type !== 'bpmn:DataAssociation') {
      continue;
    }
    const linked = anchorOf(association);
    if (linked === null) continue;
    const band = bandOf.get(linked.anchor);
    if (band !== undefined) band.free.push(linked);
  }
  // Annotations and data objects without any association go into the
  // busiest band next to its rightmost node (they still need DI).
  const associated = new Set<M>();
  for (const free of [...bands.values(), root].flatMap((band) => band.free)) {
    associated.add(free.anchor);
    associated.add(free.attached);
  }
  const loose = freeNodes.filter((el) => !associated.has(el));
  if (loose.length > 0) {
    let anchor: M | undefined;
    let anchorX = Number.NEGATIVE_INFINITY;
    for (const band of [...bands.values(), root]) {
      for (const node of band.nodes) {
        if (ctx.hostOfEvent.has(node)) continue;
        const x = ctx.x.get(node) ?? 0;
        if (x >= anchorX) {
          anchorX = x;
          anchor = node;
        }
      }
    }
    const band = anchor === undefined ? undefined : bandOf.get(anchor);
    if (band !== undefined && anchor !== undefined) {
      for (const el of loose) {
        band.free.push({ attached: el, anchor, kind: isAnnotation(el) ? 'annotation' : 'data' });
      }
    }
  }
  return { root, top };
}

/** Row-stacking shelf packer for one band, in coordinates relative to the
 * pool content area. Pure: returns the placements and the band height. */
function computeBand(band: Band, ctx: BandContext, depth: number): LevelResult {
  const relative = new Map<M, Box>();
  const lanes: { lane: M; box: Box; depth: number }[] = [];
  const placeable = band.nodes.filter((el) => !ctx.hostOfEvent.has(el));
  const order = new Map<M, number>();
  band.nodes.forEach((el, index) => order.set(el, index));
  const sorted = [...placeable].sort(
    (a, b) =>
      (ctx.x.get(a) ?? 0) - (ctx.x.get(b) ?? 0) || (order.get(a) ?? 0) - (order.get(b) ?? 0),
  );
  const minLeft = sorted.length === 0 ? 0 : Math.min(...sorted.map((el) => ctx.x.get(el) ?? 0));
  const shelves: { top: number; bottom: number; right: number }[] = [];
  let contentBottom = PAD_BAND_V;
  for (const el of sorted) {
    const size = ctx.size.get(el) ?? defaultSize(el);
    const x = Math.round(PAD_CONTENT_L + depth * LABEL_W + ((ctx.x.get(el) ?? 0) - minLeft));
    let shelf = shelves.find((s) => s.right + KEEP_GAP_X <= x);
    if (shelf === undefined) {
      shelf = { top: contentBottom, bottom: contentBottom, right: x };
      shelves.push(shelf);
    }
    const box: Box = { x, y: shelf.top, w: size.w, h: size.h };
    relative.set(el, box);
    shelf.right = Math.max(shelf.right, right(box));
    shelf.bottom = Math.max(shelf.bottom, bottom(box));
    const events = ctx.attached.get(el) ?? [];
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i]!;
      const evSize = ctx.size.get(event) ?? defaultSize(event);
      const evBox: Box = {
        x: box.x + i * (evSize.w + 8),
        y: bottom(box),
        w: evSize.w,
        h: evSize.h,
      };
      relative.set(event, evBox);
      shelf.right = Math.max(shelf.right, right(evBox));
      shelf.bottom = Math.max(shelf.bottom, bottom(evBox));
    }
    contentBottom = Math.max(...shelves.map((s) => s.bottom)) + SHELF_GAP_Y;
  }
  // Free items (annotations, data objects) relative to their anchor.
  for (const free of band.free) {
    const anchor = relative.get(free.anchor);
    if (anchor === undefined) continue;
    const size = ctx.size.get(free.attached) ?? defaultSize(free.attached);
    const box: Box =
      free.kind === 'annotation'
        ? { x: right(anchor) + ANN_GAP_X, y: anchor.y, w: size.w, h: size.h }
        : {
            x: Math.round(cx(anchor) - size.w / 2),
            y: bottom(anchor) + DATA_GAP_Y,
            w: size.w,
            h: size.h,
          };
    for (let guard = 0; guard < 100; guard += 1) {
      const hits = [...relative.values()].filter((b) => boxesOverlap(b, box));
      if (hits.length === 0) break;
      box.y = Math.max(...hits.map(bottom)) + SHELF_GAP_Y;
    }
    relative.set(free.attached, box);
  }
  const ownBottom =
    relative.size === 0 ? 0 : Math.max(...[...relative.values()].map(bottom)) + PAD_BAND_V;
  let cursor = relative.size === 0 ? 0 : ownBottom;
  for (const child of band.children) {
    const childRes = computeBand(child, ctx, depth + 1);
    for (const [el, box] of childRes.relative) {
      relative.set(el, { ...box, y: box.y + cursor });
    }
    for (const entry of childRes.lanes) {
      lanes.push({ ...entry, box: { ...entry.box, y: entry.box.y + cursor } });
    }
    lanes.push({
      lane: child.lane!,
      box: { x: 0, y: cursor, w: 0, h: childRes.height },
      depth: depth + 1,
    });
    cursor += childRes.height;
  }
  const height = Math.max(cursor, band.lane === undefined ? 0 : MIN_LANE_H);
  return { relative, lanes, height };
}

/** Run a whole scope level: lane bands in order, or the anonymous band. */
function runLevel(level: Level, ctx: BandContext): LevelResult {
  const relative = new Map<M, Box>();
  const lanes: { lane: M; box: Box; depth: number }[] = [];
  let cursor = 0;
  if (level.top.length === 0) {
    const res = computeBand(level.root, ctx, 0);
    return { relative: res.relative, lanes: res.lanes, height: res.height };
  }
  for (const band of level.top) {
    const res = computeBand(band, ctx, 0);
    for (const [el, box] of res.relative) relative.set(el, { ...box, y: box.y + cursor });
    lanes.push({ lane: band.lane!, box: { x: 0, y: cursor, w: 0, h: res.height }, depth: 0 });
    for (const entry of res.lanes) lanes.push(entry);
    cursor += res.height;
  }
  return { relative, lanes, height: cursor };
}

/** Global state of one diagram: all placed boxes, shapes and edges. */
class Plan {
  readonly nodeBoxes = new Map<M, Box>();
  readonly ancestorChain = new Map<M, M[]>();
  readonly shapes: ShapePlan[] = [];
  readonly edges: EdgePlan[] = [];
  /** pool box per participant, and the container box per process node. */
  readonly containerOfNode = new Map<M, Container>();
  readonly poolOfParticipant = new Map<M, Box>();
  readonly containers: Container[] = [];

  /** A node box: participates in overlap checks and as an edge obstacle. */
  addShape(el: M, box: Box, opts: Partial<Omit<ShapePlan, 'el' | 'box'>> = {}): ShapePlan {
    const shape: ShapePlan = { el, box, ...opts };
    this.nodeBoxes.set(el, box);
    this.shapes.push(shape);
    return shape;
  }

  /** A pool or lane frame: DI only, never an obstacle for a route. */
  addFrameShape(el: M, box: Box): ShapePlan {
    const shape: ShapePlan = { el, box, horizontal: true };
    this.shapes.push(shape);
    return shape;
  }

  poolBoxes(): Box[] {
    return this.containers.map((c) => c.box);
  }

  /** Node boxes a route must not cross, except endpoints and containers. */
  obstacles(src: M, dst: M): Box[] {
    const skip = new Set<M>([src, dst]);
    for (const chain of [this.ancestorChain.get(src) ?? [], this.ancestorChain.get(dst) ?? []]) {
      for (const el of chain) skip.add(el);
    }
    const out: Box[] = [];
    for (const [el, box] of this.nodeBoxes) {
      if (!skip.has(el)) out.push(box);
    }
    return out;
  }
}

/** Place one container (participant + process or bare process). */
async function layoutContainer(plan: Plan, container: Container, poolY: number): Promise<void> {
  const process = container.process!;
  const subProcesses: { el: M; depth: number }[] = [];
  collectSubProcesses(process, 1, subProcesses);
  const coords = await baseLayout(process);
  for (const { el, depth } of subProcesses) {
    for (const [id, box] of await baseLayout(innerProcess(el, depth))) {
      if (!coords.has(id)) coords.set(id, box);
    }
  }
  const ctx = new BandContext(coords);
  const level = buildLevel(process, ctx, deepestLaneMap(process), 0);
  const res = runLevel(level, ctx);
  // Every nesting level spends one more label strip on the left.
  const maxDepth = res.lanes.reduce((max, entry) => Math.max(max, entry.depth), 0);
  const contentRight =
    res.relative.size === 0 ? 0 : Math.max(...[...res.relative.values()].map(right));
  const poolW = Math.max(
    (res.relative.size === 0 ? 0 : contentRight + maxDepth * LABEL_W) + PAD_CONTENT_R,
    MIN_POOL_W,
  );
  const hasContent = res.relative.size > 0 || list(process, 'flowElements').length > 0;
  const poolH = hasContent
    ? level.top.length === 0
      ? Math.max(res.height, MIN_POOL_H)
      : Math.max(res.height, MIN_LANE_H)
    : MIN_POOL_H;
  const poolBox: Box = { x: POOL_X, y: poolY, w: poolW, h: poolH };
  container.box = poolBox;
  plan.containers.push(container);
  if (container.participant !== undefined) {
    plan.addFrameShape(container.participant, poolBox);
    plan.poolOfParticipant.set(container.participant, poolBox);
  }
  for (const entry of res.lanes) {
    // A nested lane leaves room for every outer lane's label strip.
    plan.addFrameShape(entry.lane, {
      x: POOL_X + (entry.depth + 1) * LABEL_W,
      y: poolY + entry.box.y,
      w: poolW - (entry.depth + 1) * LABEL_W,
      h: entry.box.h,
    });
  }
  registerLevel(plan, level, res, ctx, poolBox, []);
}

/** Register all node shapes of one level (and recurse into sub-processes). */
function registerLevel(
  plan: Plan,
  level: Level,
  res: LevelResult,
  ctx: BandContext,
  origin: Box,
  chain: M[],
): void {
  const offsetX = origin.x + LABEL_W;
  const offsetY = origin.y;
  for (const [el, box] of res.relative) {
    const abs: Box = { x: offsetX + box.x, y: offsetY + box.y, w: box.w, h: box.h };
    const host = ctx.hostOfEvent.get(el);
    plan.addShape(el, abs, {
      attachedTo: host,
      expanded:
        el.$type === 'bpmn:SubProcess' && list(el, 'flowElements').length > 0 ? true : undefined,
    });
    plan.containerOfNode.set(el, plan.containers[plan.containers.length - 1]!);
    plan.ancestorChain.set(el, chain);
    const inner = ctx.inner.get(el);
    if (inner !== undefined) {
      const innerRes = runLevel(inner, ctx);
      registerLevel(
        plan,
        inner,
        innerRes,
        ctx,
        { x: abs.x + SUB_PAD_L - PAD_CONTENT_L, y: abs.y + SUB_PAD_T, w: abs.w, h: abs.h },
        [...chain, el],
      );
    }
  }
}

/* ------------------------------------------------------------------ edges */

function segmentHitsRect(p: Pt, q: Pt, r: Box): boolean {
  if (p.x === q.x) {
    const lo = Math.min(p.y, q.y);
    const hi = Math.max(p.y, q.y);
    return (
      p.x > r.x + HIT_EPS &&
      p.x < right(r) - HIT_EPS &&
      lo < bottom(r) - HIT_EPS &&
      hi > r.y + HIT_EPS
    );
  }
  if (p.y === q.y) {
    const lo = Math.min(p.x, q.x);
    const hi = Math.max(p.x, q.x);
    return (
      p.y > r.y + HIT_EPS &&
      p.y < bottom(r) - HIT_EPS &&
      lo < right(r) - HIT_EPS &&
      hi > r.x + HIT_EPS
    );
  }
  // Not axis-aligned (never produced here): conservative bounding check.
  const loX = Math.min(p.x, q.x);
  const hiX = Math.max(p.x, q.x);
  const loY = Math.min(p.y, q.y);
  const hiY = Math.max(p.y, q.y);
  return (
    hiX > r.x + HIT_EPS &&
    loX < right(r) - HIT_EPS &&
    hiY > r.y + HIT_EPS &&
    loY < bottom(r) - HIT_EPS
  );
}

function routeHits(points: Pt[], obstacles: Box[]): boolean {
  for (const box of obstacles) {
    for (let i = 0; i + 1 < points.length; i += 1) {
      if (segmentHitsRect(points[i]!, points[i + 1]!, box)) return true;
    }
  }
  return false;
}

/** Orthogonal candidate routes, tried in this order; the first one that
 * crosses no obstacle wins, the generic elbow is the last resort. */
function candidateRoutes(s: Box, t: Box): Pt[][] {
  const out: Pt[][] = [];
  if (Math.abs(cy(s) - cy(t)) < 1 && t.x >= right(s) - 2) {
    out.push([
      { x: right(s), y: cy(s) },
      { x: t.x, y: cy(t) },
    ]);
  }
  if (t.x >= right(s) - 2) {
    const mx = Math.round((right(s) + t.x) / 2);
    out.push([
      { x: right(s), y: cy(s) },
      { x: mx, y: cy(s) },
      { x: mx, y: cy(t) },
      { x: t.x, y: cy(t) },
    ]);
  }
  if (t.y >= bottom(s) - 2) {
    const my = Math.round((bottom(s) + t.y) / 2);
    out.push([
      { x: cx(s), y: bottom(s) },
      { x: cx(s), y: my },
      { x: cx(t), y: my },
      { x: cx(t), y: t.y },
    ]);
  }
  if (bottom(t) <= s.y + 2) {
    const my = Math.round((s.y + bottom(t)) / 2);
    out.push([
      { x: cx(s), y: s.y },
      { x: cx(s), y: my },
      { x: cx(t), y: my },
      { x: cx(t), y: bottom(t) },
    ]);
  }
  if (s.x >= right(t) - 2) {
    const overY = Math.min(s.y, t.y) - BACK_ROUTE_Y;
    out.push([
      { x: cx(s), y: s.y },
      { x: cx(s), y: overY },
      { x: cx(t), y: overY },
      { x: cx(t), y: t.y },
    ]);
    const underY = Math.max(bottom(s), bottom(t)) + BACK_ROUTE_Y;
    out.push([
      { x: cx(s), y: bottom(s) },
      { x: cx(s), y: underY },
      { x: cx(t), y: underY },
      { x: cx(t), y: bottom(t) },
    ]);
  }
  out.push([
    { x: cx(s), y: bottom(s) },
    { x: cx(s), y: cy(t) },
    { x: t.x, y: cy(t) },
  ]);
  out.push([
    { x: cx(s), y: s.y },
    { x: cx(s), y: cy(t) },
    { x: t.x, y: cy(t) },
  ]);
  out.push([
    { x: cx(s), y: bottom(s) },
    { x: cx(s), y: cy(t) },
    { x: right(t), y: cy(t) },
  ]);
  out.push([
    { x: right(s), y: cy(s) },
    { x: right(s) + 30, y: cy(s) },
    { x: right(s) + 30, y: cy(t) },
    { x: t.x, y: cy(t) },
  ]);
  return out;
}

function selectRoute(s: Box, t: Box, obstacles: Box[]): Pt[] {
  const candidates = candidateRoutes(s, t);
  for (const route of channelRoutes(s, t, obstacles)) {
    candidates.push(route);
  }
  for (const route of candidates) {
    if (!routeHits(route, obstacles)) return route;
  }
  return candidates[candidates.length - 1]!;
}

/** Free corridors beside every obstacle edge: when the plain elbows all
 * cross something, the route slips through the gap next to a box. */
function channelRoutes(s: Box, t: Box, obstacles: Box[]): Pt[][] {
  const out: Pt[][] = [];
  if (obstacles.length === 0 || obstacles.length > 80) return out;
  const xs = new Set<number>();
  const ys = new Set<number>();
  for (const o of obstacles) {
    xs.add(o.x - CHANNEL_GAP);
    xs.add(right(o) + CHANNEL_GAP);
    ys.add(o.y - CHANNEL_GAP);
    ys.add(bottom(o) + CHANNEL_GAP);
  }
  if (t.y >= bottom(s) - 2 || bottom(t) <= s.y + 2) {
    const down = t.y >= bottom(s) - 2;
    const exitY = down ? bottom(s) : s.y;
    const enterY = down ? t.y : bottom(t);
    const y1 = exitY + (down ? CHANNEL_GAP : -CHANNEL_GAP);
    const y2 = enterY - (down ? CHANNEL_GAP : -CHANNEL_GAP);
    if (down ? y1 <= y2 : y1 >= y2) {
      for (const x of xs) {
        out.push([
          { x: cx(s), y: exitY },
          { x: cx(s), y: y1 },
          { x, y: y1 },
          { x, y: y2 },
          { x: cx(t), y: y2 },
          { x: cx(t), y: enterY },
        ]);
      }
    }
  }
  if (t.x >= right(s) - 2 || s.x >= right(t) - 2) {
    const rightward = t.x >= right(s) - 2;
    const exitX = rightward ? right(s) : s.x;
    const enterX = rightward ? t.x : right(t);
    const x1 = exitX + (rightward ? CHANNEL_GAP : -CHANNEL_GAP);
    const x2 = enterX - (rightward ? CHANNEL_GAP : -CHANNEL_GAP);
    if (rightward ? x1 <= x2 : x1 >= x2) {
      for (const y of ys) {
        out.push([
          { x: exitX, y: cy(s) },
          { x: x1, y: cy(s) },
          { x: x1, y },
          { x: x2, y },
          { x: x2, y: cy(t) },
          { x: enterX, y: cy(t) },
        ]);
      }
    }
  }
  return out;
}

function collectSequenceFlows(scope: M, into: M[]): void {
  for (const el of list(scope, 'flowElements')) {
    if (el.$type === 'bpmn:SequenceFlow') into.push(el);
    if (el.$type === 'bpmn:SubProcess') collectSequenceFlows(el, into);
  }
}

function collectAssociations(scope: M, into: M[]): void {
  for (const el of list(scope, 'artifacts')) {
    if (el.$type === 'bpmn:Association' || el.$type === 'bpmn:DataAssociation') into.push(el);
  }
  for (const el of list(scope, 'flowElements')) {
    if (el.$type === 'bpmn:SubProcess') collectAssociations(el, into);
  }
}

/** A named gateway renders its label below the diamond (bpmn-js default),
 * so flows leaving or entering one prefer a side connection. */
function gatewaySide(el: M | undefined): boolean {
  return (
    el !== undefined &&
    (el['$type'] ?? '').endsWith('Gateway') &&
    typeof el['name'] === 'string' &&
    el['name'] !== ''
  );
}

function routeSequenceFlows(plan: Plan): void {
  for (const container of plan.containers) {
    if (container.process === undefined) continue;
    const flows: M[] = [];
    collectSequenceFlows(container.process, flows);
    for (const flow of flows) {
      const src = ref(flow, 'sourceRef');
      const dst = ref(flow, 'targetRef');
      const s = src === undefined ? undefined : plan.nodeBoxes.get(src);
      const t = dst === undefined ? undefined : plan.nodeBoxes.get(dst);
      if (s === undefined || t === undefined || src === undefined || dst === undefined) continue;
      const obstacles = plan.obstacles(src, dst);
      let points = selectRoute(s, t, obstacles);
      if (gatewaySide(src) || gatewaySide(dst)) {
        const side = sideRoute(s, t, gatewaySide(src), gatewaySide(dst));
        if (side !== null && !routeHits(side, obstacles)) points = side;
      }
      plan.edges.push({ el: flow, points });
    }
  }
}

/** Straight exit at the source side facing the target, then into the
 * target's centre axis (or its facing side). */
function sideRoute(s: Box, t: Box, sideFromSource: boolean, sideIntoTarget: boolean): Pt[] | null {
  const exitX = cx(t) <= cx(s) ? s.x : right(s);
  const points: Pt[] = [
    { x: exitX, y: cy(s) },
    { x: cx(t), y: cy(s) },
  ];
  const enterBottom = bottom(t) <= s.y + 2;
  points.push({ x: cx(t), y: enterBottom ? bottom(t) : t.y });
  if (sideIntoTarget) {
    // Enter the target from its facing side; leave the source top or
    // bottom so both endpoints stay on a border.
    const down = cy(t) >= cy(s);
    const enterX = cx(s) <= cx(t) ? t.x : right(t);
    return [
      { x: cx(s), y: down ? bottom(s) : s.y },
      { x: cx(s), y: cy(t) },
      { x: enterX, y: cy(t) },
    ];
  }
  return points;
}

/** Vertical orthogonal route between two pools through a gap between them. */
function routeMessageFlow(plan: Plan, src: M, dst: M): Pt[] | null {
  const s = plan.nodeBoxes.get(src) ?? plan.poolOfParticipant.get(src);
  const t = plan.nodeBoxes.get(dst) ?? plan.poolOfParticipant.get(dst);
  if (s === undefined || t === undefined) return null;
  const srcContainer =
    plan.containerOfNode.get(src) ?? plan.containers.find((c) => c.participant === src);
  const dstContainer =
    plan.containerOfNode.get(dst) ?? plan.containers.find((c) => c.participant === dst);
  const obstacles = plan.obstacles(src, dst);
  for (const pool of plan.poolBoxes()) {
    if (pool !== srcContainer?.box && pool !== dstContainer?.box) obstacles.push(pool);
  }
  if (srcContainer !== undefined && srcContainer === dstContainer) {
    return selectRoute(s, t, obstacles);
  }
  const sorted = [...plan.containers].sort((a, b) => a.box.y - b.box.y);
  const downward =
    dstContainer === undefined || srcContainer === undefined
      ? bottom(s) <= t.y
      : dstContainer.box.y > srcContainer.box.y;
  const srcPool = srcContainer?.box ?? s;
  const dstPool = dstContainer?.box ?? t;
  const gapYs: number[] = [];
  if (srcContainer !== undefined && dstContainer !== undefined) {
    const fromIndex = sorted.indexOf(srcContainer);
    const toIndex = sorted.indexOf(dstContainer);
    const first = Math.min(fromIndex, toIndex);
    const second = Math.max(fromIndex, toIndex);
    if (second === first + 1) {
      gapYs.push(Math.round((bottom(sorted[first]!.box) + sorted[second]!.box.y) / 2));
    }
    if (first + 1 < sorted.length) {
      gapYs.push(Math.round((bottom(sorted[first]!.box) + sorted[first + 1]!.box.y) / 2));
    }
    if (second - 1 >= 0) {
      gapYs.push(Math.round((bottom(sorted[second - 1]!.box) + sorted[second]!.box.y) / 2));
    }
  }
  gapYs.push(Math.round((bottom(srcPool) + dstPool.y) / 2));
  const exitY = downward ? bottom(s) : s.y;
  const enterY = downward ? t.y : bottom(t);
  for (const gy of gapYs) {
    const route: Pt[] = [
      { x: cx(s), y: exitY },
      { x: cx(s), y: gy },
      { x: cx(t), y: gy },
      { x: cx(t), y: enterY },
    ];
    if (!routeHits(route, obstacles)) return route;
  }
  const last: Pt[] = [
    { x: cx(s), y: exitY },
    { x: cx(s), y: gapYs[gapYs.length - 1]! },
    { x: cx(t), y: gapYs[gapYs.length - 1]! },
    { x: cx(t), y: enterY },
  ];
  if (
    routeHits(last, obstacles) &&
    srcContainer !== undefined &&
    dstContainer !== undefined &&
    srcContainer !== dstContainer
  ) {
    // The gap corridor is blocked: fall back to the generic router, whose
    // channel candidates slip past the blocking boxes.
    return selectRoute(s, t, obstacles);
  }
  return last;
}

function routeMessageFlows(plan: Plan, parsed: Parsed): void {
  for (const root of list(parsed.rootElement, 'rootElements')) {
    if (root.$type !== 'bpmn:Collaboration') continue;
    for (const flow of list(root, 'messageFlows')) {
      const src = ref(flow, 'sourceRef');
      const dst = ref(flow, 'targetRef');
      if (src === undefined || dst === undefined) continue;
      const points = routeMessageFlow(plan, src, dst);
      if (points !== null) plan.edges.push({ el: flow, points });
    }
  }
}

function routeAssociations(plan: Plan): void {
  for (const container of plan.containers) {
    if (container.process === undefined) continue;
    const associations: M[] = [];
    collectAssociations(container.process, associations);
    for (const association of associations) {
      const linked = anchorOf(association);
      if (linked === null) continue;
      const s = plan.nodeBoxes.get(linked.anchor);
      const t = plan.nodeBoxes.get(linked.attached);
      if (s === undefined || t === undefined) continue;
      plan.edges.push({
        el: association,
        points: selectRoute(s, t, plan.obstacles(linked.anchor, linked.attached)),
      });
    }
  }
}

/* -------------------------------------------------------------------- DI */

function shapeElement(shape: ShapePlan): M {
  const props: Record<string, unknown> = {
    id: `BpmnShape_${shape.el.id}`,
    bpmnElement: shape.el,
    bounds: moddle.create('dc:Bounds', {
      x: Math.round(shape.box.x),
      y: Math.round(shape.box.y),
      width: Math.round(shape.box.w),
      height: Math.round(shape.box.h),
    }),
  };
  if (shape.horizontal === true) props['isHorizontal'] = true;
  if (shape.expanded === true) props['isExpanded'] = true;
  // An `attachedToRef` is deliberately NOT written: the bpmndi schema of
  // bpmn-moddle 10 has no such attribute (it triggers a parse warning);
  // readers re-derive the attachment from the semantic `attachedToRef`.
  return moddle.create('bpmndi:BPMNShape', props);
}

function edgeElement(edge: EdgePlan): M {
  return moddle.create('bpmndi:BPMNEdge', {
    id: `BpmnEdge_${edge.el.id}`,
    bpmnElement: edge.el,
    waypoint: edge.points.map((p) =>
      moddle.create('dc:Point', { x: Math.round(p.x), y: Math.round(p.y) }),
    ),
  });
}

/** Attach a fresh BPMNDI section to the parsed document and serialise it. */
async function writeDiagrams(parsed: Parsed, plan: Plan): Promise<string> {
  const roots = list(parsed.rootElement, 'rootElements');
  const planeTarget =
    roots.find((r) => r.$type === 'bpmn:Collaboration') ??
    roots.find((r) => r.$type === 'bpmn:Process');
  const diagram = moddle.create('bpmndi:BPMNDiagram', { id: 'BpmnDiagram_1' });
  const plane = moddle.create('bpmndi:BPMNPlane', {
    id: 'BpmnPlane_1',
    ...(planeTarget === undefined ? {} : { bpmnElement: planeTarget }),
  });
  const elements = [...plan.shapes.map(shapeElement), ...plan.edges.map(edgeElement)];
  plane.set('planeElement', elements);
  diagram.set('plane', plane);
  parsed.rootElement.set('diagrams', [diagram]);
  const written = (await moddle.toXML(parsed.rootElement, { format: true })) as unknown as
    { xml?: string } | string;
  return typeof written === 'string' ? written : (written.xml ?? '');
}

/* ------------------------------------------------------------------- api */

/** Containers in drawing order: collaboration participants first, then
 * processes nobody references, then participants nobody lists. */
function buildContainers(parsed: Parsed): Container[] {
  const roots = list(parsed.rootElement, 'rootElements');
  const participants = roots.filter((r) => r.$type === 'bpmn:Participant');
  const processes = roots.filter((r) => r.$type === 'bpmn:Process');
  const seenParticipants = new Set<M>();
  const seenProcesses = new Set<M>();
  const out: Container[] = [];
  const placeholder: Box = { x: POOL_X, y: 0, w: 0, h: 0 };
  for (const root of roots) {
    if (root.$type !== 'bpmn:Collaboration') continue;
    for (const participant of list(root, 'participants')) {
      seenParticipants.add(participant);
      const process = ref(participant, 'processRef');
      const known =
        process !== undefined && processes.includes(process) && !seenProcesses.has(process);
      if (known) seenProcesses.add(process!);
      out.push({ participant, process: known ? process : undefined, box: placeholder });
    }
  }
  for (const process of processes) {
    if (!seenProcesses.has(process)) out.push({ process, box: placeholder });
  }
  for (const participant of participants) {
    if (!seenParticipants.has(participant)) {
      const process = ref(participant, 'processRef');
      const known = process !== undefined && !seenProcesses.has(process);
      if (known) seenProcesses.add(process!);
      out.push({ participant, process: known ? process : undefined, box: placeholder });
    }
  }
  return out;
}

/**
 * Lay out a BPMN source without usable diagram information and return a
 * copy of the source with a complete BPMNDI section (card D6). Throws
 * `InvalidDiagramError` if the layout itself fails; elements that end up
 * without DI are caught by the completeness check in `bpmn.ts`.
 */
export async function layoutBpmn(xml: string): Promise<string> {
  const parsed = (await moddle.fromXML(xml)) as unknown as Parsed;
  let plan: Plan;
  try {
    plan = new Plan();
    let y = FIRST_POOL_Y;
    for (const container of buildContainers(parsed)) {
      const box: Box = {
        x: POOL_X,
        y,
        w: COLLAPSED_POOL_W,
        h: COLLAPSED_POOL_H,
      };
      container.box = box;
      if (container.process === undefined) {
        plan.containers.push(container);
        if (container.participant !== undefined) {
          plan.addFrameShape(container.participant, box);
          plan.poolOfParticipant.set(container.participant, box);
        }
        y += COLLAPSED_POOL_H + POOL_GAP_Y;
        continue;
      }
      await layoutContainer(plan, container, y);
      y += container.box.h + POOL_GAP_Y;
    }
    routeSequenceFlows(plan);
    routeMessageFlows(plan, parsed);
    routeAssociations(plan);
  } catch (error) {
    if (error instanceof InvalidDiagramError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new InvalidDiagramError(`The BPMN layout failed: ${message}`);
  }
  return writeDiagrams(parsed, plan);
}
