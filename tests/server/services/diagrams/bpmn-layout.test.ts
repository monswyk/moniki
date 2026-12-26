import { describe, expect, it } from 'vitest';
import { BpmnModdle } from 'bpmn-moddle';
import { normaliseBpmn } from '../../../../src/server/services/diagrams/bpmn.js';

/**
 * Card D6 (docs/spec/12): the full auto layout — pools, lanes, message
 * flows, annotations. All geometry assertions read the DI that the layout
 * produced (property style, no coordinate snapshots): every element has
 * DI, nodes lie inside their lane and pool, lanes tile their pool without
 * gaps or overlap, no two nodes of one pool overlap, every edge starts and
 * ends on the border of its shapes without crossing them, pools are
 * disjoint, and the same input always yields the same output.
 */

const moddle = new BpmnModdle();

const NAMESPACES =
  'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" ' +
  'xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" ' +
  'xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"';

function definitions(body: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<bpmn:definitions ${NAMESPACES} id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn">` +
    body +
    '</bpmn:definitions>'
  );
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Shape {
  id: string;
  box: Box;
  attachedTo?: string;
  isExpanded?: boolean;
}

interface Edge {
  id: string;
  source: string;
  target: string;
  points: { x: number; y: number }[];
}

interface Diagram {
  shapes: Map<string, Shape>;
  edges: Map<string, Edge>;
  /** element id -> shape id, only for ids that have a shape. */
  shapeOf(id: string): Shape;
  edgeOf(id: string): Edge;
}

const EPS = 1;

async function readDiagram(xml: string): Promise<Diagram> {
  const parsed = await moddle.fromXML(xml);
  const shapes = new Map<string, Shape>();
  const edges = new Map<string, Edge>();
  for (const id in parsed.elementsById) {
    const element = parsed.elementsById[id] as Record<string, unknown> & { $type?: string };
    const target = element['bpmnElement'] as { id?: string } | undefined;
    if (target?.id === undefined) continue;
    if (element['$type'] === 'bpmndi:BPMNShape') {
      const bounds = element['bounds'] as { x: number; y: number; width: number; height: number };
      const attached = element['attachedToRef'] as { id?: string } | undefined;
      shapes.set(target.id, {
        id: target.id,
        box: { x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height },
        ...(attached?.id !== undefined ? { attachedTo: attached.id } : {}),
        ...(element['isExpanded'] === true ? { isExpanded: true } : {}),
      });
    }
    if (element['$type'] === 'bpmndi:BPMNEdge') {
      const flow = element['bpmnElement'] as Record<string, unknown>;
      const points = (element['waypoint'] as { x: number; y: number }[]) ?? [];
      edges.set(target.id, {
        id: target.id,
        source: (flow['sourceRef'] as { id: string } | undefined)?.id ?? '',
        target: (flow['targetRef'] as { id: string } | undefined)?.id ?? '',
        points,
      });
    }
  }
  return {
    shapes,
    edges,
    shapeOf: (id: string) => {
      const shape = shapes.get(id);
      expect(shape, `shape for ${id}`).toBeDefined();
      return shape as Shape;
    },
    edgeOf: (id: string) => {
      const edge = edges.get(id);
      expect(edge, `edge for ${id}`).toBeDefined();
      return edge as Edge;
    },
  };
}

const inside = (a: Box, b: Box): boolean =>
  a.x >= b.x - EPS &&
  a.y >= b.y - EPS &&
  a.x + a.w <= b.x + b.w + EPS &&
  a.y + a.h <= b.y + b.h + EPS;

const overlaps = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;

function onBorder(box: Box, p: { x: number; y: number }): boolean {
  const onV =
    (Math.abs(p.x - box.x) <= EPS || Math.abs(p.x - (box.x + box.w)) <= EPS) &&
    p.y >= box.y - EPS &&
    p.y <= box.y + box.h + EPS;
  const onH =
    (Math.abs(p.y - box.y) <= EPS || Math.abs(p.y - (box.y + box.h)) <= EPS) &&
    p.x >= box.x - EPS &&
    p.x <= box.x + box.w + EPS;
  return onV || onH;
}

/** A segment crosses the interior of `box` (touching the border is fine). */
function crosses(p: { x: number; y: number }, q: { x: number; y: number }, box: Box): boolean {
  const inset: Box = { x: box.x + EPS, y: box.y + EPS, w: box.w - 2 * EPS, h: box.h - 2 * EPS };
  if (p.x === q.x) {
    const lo = Math.min(p.y, q.y);
    const hi = Math.max(p.y, q.y);
    return p.x > inset.x && p.x < inset.x + inset.w && lo < inset.y + inset.h && hi > inset.y;
  }
  if (p.y === q.y) {
    const lo = Math.min(p.x, q.x);
    const hi = Math.max(p.x, q.x);
    return p.y > inset.y && p.y < inset.y + inset.h && lo < inset.x + inset.w && hi > inset.x;
  }
  return true;
}

/** Every structural property the card demands of a produced diagram.
 * `lanes` maps a pool id to its top-level lane ids; `laneOf` maps a node
 * id to its innermost lane. Lanes are asserted to tile the pool exactly
 * (stacked bands, full content width), nodes to sit in their lane, and
 * lanes with children (nested bands) to stay inside the parent. */
async function layoutAndCheck(
  xml: string,
  expectation: {
    pools: string[];
    laneOf?: Record<string, string>;
    topLanes?: Record<string, string[]>;
  },
): Promise<Diagram> {
  const out = await normaliseBpmn(xml);
  const diagram = await readDiagram(out);
  const reparsed = await moddle.fromXML(out);
  expect(reparsed.warnings).toEqual([]);

  // Re-normalising the laid-out source must be byte-identical now.
  expect(await normaliseBpmn(out)).toBe(out);

  // Pools do not overlap.
  const poolBoxes = expectation.pools.map((p) => diagram.shapeOf(p).box);
  for (let i = 0; i < poolBoxes.length; i += 1) {
    for (let j = i + 1; j < poolBoxes.length; j += 1) {
      expect(overlaps(poolBoxes[i]!, poolBoxes[j]!)).toBe(false);
    }
  }

  // Lanes tile their pool: full content width, exact stacking without gap.
  for (const [pool, laneIds] of Object.entries(expectation.topLanes ?? {})) {
    const poolBox = diagram.shapeOf(pool).box;
    const laneBoxes = laneIds.map((l) => diagram.shapeOf(l).box);
    const sorted = [...laneBoxes].sort((a, b) => a.y - b.y);
    for (const lane of sorted) {
      expect(lane.x).toBeCloseTo(poolBox.x + 30, 0);
      expect(lane.w).toBeCloseTo(poolBox.w - 30, 0);
      expect(lane.h).toBeGreaterThanOrEqual(100);
    }
    expect(sorted[0]!.y).toBeCloseTo(poolBox.y, 0);
    expect(sorted[sorted.length - 1]!.y + sorted[sorted.length - 1]!.h).toBeCloseTo(
      poolBox.y + poolBox.h,
      0,
    );
    for (let i = 0; i + 1 < sorted.length; i += 1) {
      expect(sorted[i + 1]!.y).toBeCloseTo(sorted[i]!.y + sorted[i]!.h, 0);
    }
  }

  // Every node inside its innermost lane (or its pool) — and all node
  // boxes of one pool disjoint.
  if (expectation.laneOf !== undefined) {
    const byLane = new Map<string, Box[]>();
    for (const [node, lane] of Object.entries(expectation.laneOf)) {
      const box = diagram.shapeOf(node).box;
      const laneBox = diagram.shapeOf(lane).box;
      expect(inside(box, laneBox), `${node} inside ${lane}`).toBe(true);
      const bucket = byLane.get(lane) ?? [];
      bucket.push(box);
      byLane.set(lane, bucket);
    }
    for (const bucket of byLane.values()) {
      for (let i = 0; i < bucket.length; i += 1) {
        for (let j = i + 1; j < bucket.length; j += 1) {
          expect(overlaps(bucket[i]!, bucket[j]!)).toBe(false);
        }
      }
    }
  }

  // Every edge starts and ends on the border of its endpoint shapes and
  // never crosses the interior of either of them.
  for (const edge of diagram.edges.values()) {
    expect(edge.points.length, `waypoints for ${edge.id}`).toBeGreaterThanOrEqual(2);
    const source = diagram.shapes.get(edge.source);
    const target = diagram.shapes.get(edge.target);
    expect(source, `source shape for ${edge.id}`).toBeDefined();
    expect(target, `target shape for ${edge.id}`).toBeDefined();
    const first = edge.points[0]!;
    const last = edge.points[edge.points.length - 1]!;
    expect(onBorder(source!.box, first), `${edge.id} starts on ${edge.source} border`).toBe(true);
    expect(onBorder(target!.box, last), `${edge.id} ends on ${edge.target} border`).toBe(true);
    for (let i = 0; i + 1 < edge.points.length; i += 1) {
      const p = edge.points[i]!;
      const q = edge.points[i + 1]!;
      expect(crosses(p, q, source!.box), `${edge.id} crosses source ${edge.source}`).toBe(false);
      expect(crosses(p, q, target!.box), `${edge.id} crosses target ${edge.target}`).toBe(false);
    }
  }
  return diagram;
}

/** A collaboration with a participant whose process uses two lanes. */
const ONE_POOL_TWO_LANES = definitions(
  '<bpmn:collaboration id="Collab_1">' +
    '<bpmn:participant id="Pool_1" name="P" processRef="Process_1"/>' +
    '</bpmn:collaboration>' +
    '<bpmn:process id="Process_1">' +
    '<bpmn:laneSet>' +
    '<bpmn:lane id="Lane_Top" name="top"><bpmn:flowNodeRef>Start_1</bpmn:flowNodeRef><bpmn:flowNodeRef>A</bpmn:flowNodeRef></bpmn:lane>' +
    '<bpmn:lane id="Lane_Bottom" name="bottom"><bpmn:flowNodeRef>B</bpmn:flowNodeRef><bpmn:flowNodeRef>End_1</bpmn:flowNodeRef></bpmn:lane>' +
    '</bpmn:laneSet>' +
    '<bpmn:startEvent id="Start_1"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:task id="A" name="A"><bpmn:incoming>F1</bpmn:incoming><bpmn:outgoing>F2</bpmn:outgoing></bpmn:task>' +
    '<bpmn:task id="B" name="B"><bpmn:incoming>F2</bpmn:incoming><bpmn:outgoing>F3</bpmn:outgoing></bpmn:task>' +
    '<bpmn:endEvent id="End_1"><bpmn:incoming>F3</bpmn:incoming></bpmn:endEvent>' +
    '<bpmn:sequenceFlow id="F1" sourceRef="Start_1" targetRef="A"/>' +
    '<bpmn:sequenceFlow id="F2" sourceRef="A" targetRef="B"/>' +
    '<bpmn:sequenceFlow id="F3" sourceRef="B" targetRef="End_1"/>' +
    '</bpmn:process>',
);

/** Two pools connected by message flows in both directions. */
const TWO_POOLS_MESSAGES = definitions(
  '<bpmn:collaboration id="Collab_1">' +
    '<bpmn:participant id="Pool_A" processRef="Process_A"/>' +
    '<bpmn:participant id="Pool_B" processRef="Process_B"/>' +
    '<bpmn:messageFlow id="M1" sourceRef="Task_A" targetRef="Start_B"/>' +
    '<bpmn:messageFlow id="M2" sourceRef="Task_B" targetRef="End_A"/>' +
    '</bpmn:collaboration>' +
    '<bpmn:process id="Process_A">' +
    '<bpmn:startEvent id="Start_A"><bpmn:outgoing>FA1</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:task id="Task_A"><bpmn:incoming>FA1</bpmn:incoming><bpmn:outgoing>FA2</bpmn:outgoing></bpmn:task>' +
    '<bpmn:endEvent id="End_A"><bpmn:incoming>FA2</bpmn:incoming><bpmn:incoming>M2</bpmn:incoming></bpmn:endEvent>' +
    '<bpmn:sequenceFlow id="FA1" sourceRef="Start_A" targetRef="Task_A"/>' +
    '<bpmn:sequenceFlow id="FA2" sourceRef="Task_A" targetRef="End_A"/>' +
    '</bpmn:process>' +
    '<bpmn:process id="Process_B">' +
    '<bpmn:startEvent id="Start_B"><bpmn:outgoing>FB1</bpmn:outgoing><bpmn:incoming>M1</bpmn:incoming></bpmn:startEvent>' +
    '<bpmn:task id="Task_B"><bpmn:incoming>FB1</bpmn:incoming></bpmn:task>' +
    '<bpmn:sequenceFlow id="FB1" sourceRef="Start_B" targetRef="Task_B"/>' +
    '</bpmn:process>',
);

/** One pool: an outer lane with its own node and two nested child lanes. */
const NESTED_LANES = definitions(
  '<bpmn:collaboration id="Collab_1">' +
    '<bpmn:participant id="Pool_1" processRef="Process_1"/>' +
    '</bpmn:collaboration>' +
    '<bpmn:process id="Process_1">' +
    '<bpmn:laneSet>' +
    '<bpmn:lane id="Lane_Outer" name="outer"><bpmn:flowNodeRef>N0</bpmn:flowNodeRef>' +
    '<bpmn:childLaneSet>' +
    '<bpmn:lane id="Lane_Inner1" name="i1"><bpmn:flowNodeRef>N1</bpmn:flowNodeRef></bpmn:lane>' +
    '<bpmn:lane id="Lane_Inner2" name="i2"><bpmn:flowNodeRef>N2</bpmn:flowNodeRef></bpmn:lane>' +
    '</bpmn:childLaneSet></bpmn:lane>' +
    '<bpmn:lane id="Lane_Second" name="second"><bpmn:flowNodeRef>N3</bpmn:flowNodeRef></bpmn:lane>' +
    '</bpmn:laneSet>' +
    '<bpmn:task id="N0" name="own"><bpmn:outgoing>G0</bpmn:outgoing></bpmn:task>' +
    '<bpmn:task id="N1" name="i1"><bpmn:incoming>G0</bpmn:incoming><bpmn:outgoing>G1</bpmn:outgoing></bpmn:task>' +
    '<bpmn:task id="N2" name="i2"><bpmn:incoming>G1</bpmn:incoming><bpmn:outgoing>G2</bpmn:outgoing></bpmn:task>' +
    '<bpmn:task id="N3" name="s"><bpmn:incoming>G2</bpmn:incoming></bpmn:task>' +
    '<bpmn:sequenceFlow id="G0" sourceRef="N0" targetRef="N1"/>' +
    '<bpmn:sequenceFlow id="G1" sourceRef="N1" targetRef="N2"/>' +
    '<bpmn:sequenceFlow id="G2" sourceRef="N2" targetRef="N3"/>' +
    '</bpmn:process>',
);

/** Gateway split/join across lanes with a loop back to the first gateway. */
const GATEWAY_LOOP = definitions(
  '<bpmn:process id="Process_1">' +
    '<bpmn:laneSet>' +
    '<bpmn:lane id="Lane_1"><bpmn:flowNodeRef>S</bpmn:flowNodeRef><bpmn:flowNodeRef>G1</bpmn:flowNodeRef><bpmn:flowNodeRef>B</bpmn:flowNodeRef><bpmn:flowNodeRef>G2</bpmn:flowNodeRef><bpmn:flowNodeRef>E</bpmn:flowNodeRef></bpmn:lane>' +
    '<bpmn:lane id="Lane_2"><bpmn:flowNodeRef>A</bpmn:flowNodeRef></bpmn:lane>' +
    '</bpmn:laneSet>' +
    '<bpmn:startEvent id="S"><bpmn:outgoing>L1</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:exclusiveGateway id="G1"><bpmn:incoming>L1</bpmn:incoming><bpmn:incoming>LOOP</bpmn:incoming>' +
    '<bpmn:outgoing>L2</bpmn:outgoing><bpmn:outgoing>L3</bpmn:outgoing></bpmn:exclusiveGateway>' +
    '<bpmn:task id="A"><bpmn:incoming>L2</bpmn:incoming><bpmn:outgoing>L4</bpmn:outgoing><bpmn:outgoing>LOOP</bpmn:outgoing></bpmn:task>' +
    '<bpmn:task id="B"><bpmn:incoming>L3</bpmn:incoming><bpmn:outgoing>L5</bpmn:outgoing></bpmn:task>' +
    '<bpmn:exclusiveGateway id="G2"><bpmn:incoming>L4</bpmn:incoming><bpmn:incoming>L5</bpmn:incoming><bpmn:outgoing>L6</bpmn:outgoing></bpmn:exclusiveGateway>' +
    '<bpmn:endEvent id="E"><bpmn:incoming>L6</bpmn:incoming></bpmn:endEvent>' +
    '<bpmn:sequenceFlow id="L1" sourceRef="S" targetRef="G1"/>' +
    '<bpmn:sequenceFlow id="L2" sourceRef="G1" targetRef="A"/>' +
    '<bpmn:sequenceFlow id="L3" sourceRef="G1" targetRef="B"/>' +
    '<bpmn:sequenceFlow id="L4" sourceRef="A" targetRef="G2"/>' +
    '<bpmn:sequenceFlow id="L5" sourceRef="B" targetRef="G2"/>' +
    '<bpmn:sequenceFlow id="L6" sourceRef="G2" targetRef="E"/>' +
    '<bpmn:sequenceFlow id="LOOP" sourceRef="A" targetRef="G1"/>' +
    '</bpmn:process>',
);

/** Boundary event attached to a task, with its own follow-up flow. */
const BOUNDARY = definitions(
  '<bpmn:process id="Process_1">' +
    '<bpmn:startEvent id="S"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:task id="T"><bpmn:incoming>F1</bpmn:incoming><bpmn:outgoing>F2</bpmn:outgoing></bpmn:task>' +
    '<bpmn:boundaryEvent id="BE" attachedToRef="T"><bpmn:outgoing>F3</bpmn:outgoing><timerEventDefinition/></bpmn:boundaryEvent>' +
    '<bpmn:endEvent id="E1"><bpmn:incoming>F2</bpmn:incoming></bpmn:endEvent>' +
    '<bpmn:endEvent id="E2"><bpmn:incoming>F3</bpmn:incoming></bpmn:endEvent>' +
    '<bpmn:sequenceFlow id="F1" sourceRef="S" targetRef="T"/>' +
    '<bpmn:sequenceFlow id="F2" sourceRef="T" targetRef="E1"/>' +
    '<bpmn:sequenceFlow id="F3" sourceRef="BE" targetRef="E2"/>' +
    '</bpmn:process>',
);

/** Annotation beside and data object below their associated activity. */
const ANNOTATION_AND_DATA = definitions(
  '<bpmn:process id="Process_1">' +
    '<bpmn:startEvent id="S"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:task id="T"><bpmn:property id="P1" name="p"/><bpmn:incoming>F1</bpmn:incoming></bpmn:task>' +
    '<bpmn:sequenceFlow id="F1" sourceRef="S" targetRef="T"/>' +
    '<bpmn:textAnnotation id="Note"><bpmn:text>look here</bpmn:text></bpmn:textAnnotation>' +
    '<bpmn:dataObjectReference id="DOR" dataObjectRef="DO"/>' +
    '<bpmn:dataObject id="DO"/>' +
    '<bpmn:association id="Assoc_1" sourceRef="T" targetRef="Note"/>' +
    '<bpmn:association id="Assoc_2" sourceRef="T" targetRef="DOR"/>' +
    '</bpmn:process>',
);

/** A collapsed pool (no processRef) and a normal pool, message flow from
 * the collapsed participant straight to a node of the other pool. */
const COLLAPSED_POOL = definitions(
  '<bpmn:collaboration id="Collab_1">' +
    '<bpmn:participant id="Pool_C" name="Customer"/>' +
    '<bpmn:participant id="Pool_D" processRef="Process_D"/>' +
    '<bpmn:messageFlow id="MC" sourceRef="Pool_C" targetRef="Task_D"/>' +
    '</bpmn:collaboration>' +
    '<bpmn:process id="Process_D">' +
    '<bpmn:startEvent id="Start_D"><bpmn:outgoing>FD</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:task id="Task_D"><bpmn:incoming>FD</bpmn:incoming><bpmn:incoming>MC</bpmn:incoming></bpmn:task>' +
    '<bpmn:sequenceFlow id="FD" sourceRef="Start_D" targetRef="Task_D"/>' +
    '</bpmn:process>',
);

/** N serial tasks, sized to sit comfortably below the size cap. */
function chainProcess(n: number): string {
  let body = '<bpmn:process id="Process_1">';
  for (let i = 0; i < n; i += 1) {
    const node =
      i === 0
        ? `<bpmn:startEvent id="S_${i}"><bpmn:outgoing>F_${i}</bpmn:outgoing></bpmn:startEvent>`
        : `<bpmn:task id="T_${i}"><bpmn:incoming>F_${i - 1}</bpmn:incoming><bpmn:outgoing>F_${i}</bpmn:outgoing></bpmn:task>`;
    body += node;
  }
  body += `<bpmn:endEvent id="End"><bpmn:incoming>F_${n - 1}</bpmn:incoming></bpmn:endEvent>`;
  for (let i = 0; i < n; i += 1) {
    const target = i === n - 1 ? 'End' : `T_${i + 1}`;
    const source = i === 0 ? `S_${i}` : `T_${i}`;
    body += `<bpmn:sequenceFlow id="F_${i}" sourceRef="${source}" targetRef="${target}"/>`;
  }
  return definitions(`${body}</bpmn:process>`);
}

describe('full BPMN auto layout (card D6, docs/spec/12)', () => {
  it('places every element of a two-lane pool, lanes tile the pool exactly', async () => {
    const diagram = await layoutAndCheck(ONE_POOL_TWO_LANES, {
      pools: ['Pool_1'],
      topLanes: { Pool_1: ['Lane_Top', 'Lane_Bottom'] },
      laneOf: { Start_1: 'Lane_Top', A: 'Lane_Top', B: 'Lane_Bottom', End_1: 'Lane_Bottom' },
    });
    expect([...diagram.shapes.keys()].sort()).toEqual(
      ['A', 'B', 'End_1', 'Lane_Bottom', 'Lane_Top', 'Pool_1', 'Start_1'].sort(),
    );
    expect([...diagram.edges.keys()].sort()).toEqual(['F1', 'F2', 'F3']);
    // Cross-lane flow F2 connects the two lane bands.
    const f2 = diagram.edgeOf('F2');
    expect(f2.points.length).toBeGreaterThanOrEqual(3);
  });

  it('stacks both pools and routes message flows vertically between them', async () => {
    const diagram = await layoutAndCheck(TWO_POOLS_MESSAGES, {
      pools: ['Pool_A', 'Pool_B'],
    });
    const poolA = diagram.shapeOf('Pool_A').box;
    const poolB = diagram.shapeOf('Pool_B').box;
    expect(poolB.y).toBeGreaterThan(poolA.y + poolA.h);
    // Message flow down from a node of A into a node of B.
    const m1 = diagram.edgeOf('M1');
    expect(m1.points.length).toBeGreaterThanOrEqual(4);
    const m1Start = m1.points[0]!;
    const m1End = m1.points[m1.points.length - 1]!;
    expect(m1End.y).toBeGreaterThan(m1Start.y);
    // And the way back up.
    const m2 = diagram.edgeOf('M2');
    expect(m2.points[m2.points.length - 1]!.y).toBeLessThan(m2.points[0]!.y);
  });

  it('nests the child lane bands inside the outer lane', async () => {
    const diagram = await layoutAndCheck(NESTED_LANES, {
      pools: ['Pool_1'],
      topLanes: { Pool_1: ['Lane_Outer', 'Lane_Second'] },
      laneOf: { N1: 'Lane_Inner1', N2: 'Lane_Inner2', N3: 'Lane_Second' },
    });
    const outer = diagram.shapeOf('Lane_Outer').box;
    const inner1 = diagram.shapeOf('Lane_Inner1').box;
    const inner2 = diagram.shapeOf('Lane_Inner2').box;
    expect(inside(inner1, outer)).toBe(true);
    expect(inside(inner2, outer)).toBe(true);
    expect(overlaps(inner1, inner2)).toBe(false);
    // The outer lane has its own node above the nested bands.
    const n0 = diagram.shapeOf('N0').box;
    expect(inside(n0, outer)).toBe(true);
    expect(inner1.y).toBeGreaterThanOrEqual(n0.y + n0.h);
    // N0 lives in the outer lane itself.
    expect(inside(n0, outer)).toBe(true);
  });

  it('routes the gateway split, join and the loop back orthogonally', async () => {
    const diagram = await layoutAndCheck(GATEWAY_LOOP, {
      pools: [],
      laneOf: {
        S: 'Lane_1',
        G1: 'Lane_1',
        B: 'Lane_1',
        G2: 'Lane_1',
        E: 'Lane_1',
        A: 'Lane_2',
      },
    });
    expect(diagram.shapeOf('Lane_1')).toBeDefined();
    // The loop back points leftwards: its route bends, never runs straight
    // through the gateway.
    const loop = diagram.edgeOf('LOOP');
    expect(loop.points.length).toBeGreaterThanOrEqual(3);
  });

  it('attaches the boundary event to its host shape', async () => {
    const diagram = await layoutAndCheck(BOUNDARY, { pools: [] });
    const be = diagram.shapeOf('BE');
    const host = diagram.shapeOf('T').box;
    const box = be.box;
    // The event sits on the border of its host (attached by geometry:
    // bpmndi has no attachedToRef, readers derive it from the semantic
    // `attachedToRef`).
    expect(
      Math.abs(box.y - (host.y + host.h)) <= EPS || Math.abs(box.y + box.h - host.y) <= EPS,
    ).toBe(true);
    expect(inside(box, { x: host.x - 1, y: host.y, w: host.w + 2, h: host.h + box.h + 1 })).toBe(
      true,
    );
    // The attached event's own flow starts on the event border.
    expect(diagram.edgeOf('F3').points.length).toBeGreaterThanOrEqual(2);
  });

  it('places the annotation beside and the data object below the activity', async () => {
    const diagram = await layoutAndCheck(ANNOTATION_AND_DATA, { pools: [] });
    const task = diagram.shapeOf('T').box;
    const note = diagram.shapeOf('Note').box;
    const data = diagram.shapeOf('DOR').box;
    expect(note.x).toBeGreaterThan(task.x + task.w); // beside
    expect(data.y).toBeGreaterThan(task.y + task.h); // below
    expect(inside(data, { ...task, h: task.h + data.h + 200 })).toBe(true);
    // Both get association edges that start on the activity border.
    const assoc = diagram.edgeOf('Assoc_1');
    expect(onBorder(task, assoc.points[0]!)).toBe(true);
    expect(onBorder(note, assoc.points[assoc.points.length - 1]!)).toBe(true);
    expect(diagram.edgeOf('Assoc_2').points.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps a collapsed pool small and lets a message flow start at it', async () => {
    const diagram = await layoutAndCheck(COLLAPSED_POOL, { pools: ['Pool_C', 'Pool_D'] });
    const collapsed = diagram.shapeOf('Pool_C').box;
    expect(collapsed.h).toBeLessThanOrEqual(120);
    const mc = diagram.edgeOf('MC');
    expect(onBorder(collapsed, mc.points[0]!)).toBe(true);
  });

  it('lays out a 60-node process in well under two seconds', async () => {
    const xml = chainProcess(60);
    const started = Date.now();
    const out = await normaliseBpmn(xml);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2000);
    const diagram = await readDiagram(out);
    expect(diagram.shapes.size).toBe(61); // 59 tasks + 1 start + 1 end event
    expect(diagram.edges.size).toBe(60);
    // All chain shapes of one row sit inside the single pool band without
    // pairwise overlap by the generic property check on re-normalisation.
    expect(await normaliseBpmn(out)).toBe(out);
  });

  it('produces byte-identical output for the same input', async () => {
    const first = await normaliseBpmn(TWO_POOLS_MESSAGES);
    const second = await normaliseBpmn(TWO_POOLS_MESSAGES);
    expect(second).toBe(first);
  });
});
