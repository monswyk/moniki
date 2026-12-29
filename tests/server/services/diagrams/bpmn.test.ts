import { describe, expect, it } from 'vitest';
import { BpmnModdle } from 'bpmn-moddle';
import type { JSONContent } from '@tiptap/core';
import {
  BPMN_MAX_BYTES,
  BPMN_TIME_LIMIT_MS,
  applyBpmnNormalisations,
  BpmnChangedConcurrentlyError,
  collectBpmnNormalisations,
  normaliseBpmn,
  normaliseBpmnDoc,
} from '../../../../src/server/services/diagrams/bpmn.js';
import { InvalidDiagramError, ServiceError } from '../../../../src/server/services/errors.js';

/**
 * Card D5 (docs/spec/12): unit coverage of `normaliseBpmn` and the document
 * walk — layout of a simple process, the byte-identical promise for complete
 * DI, the measured bpmn-auto-layout limit (two pools, lanes, annotations),
 * parse errors with line/column, the DOCTYPE/ENTITY and size caps and the
 * time limit measured on a valid file near the size cap.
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

/** A simple process without DI (bpmn-js style with incoming/outgoing refs). */
const SIMPLE = definitions(
  '<bpmn:process id="Process_1" isExecutable="false">' +
    '<bpmn:startEvent id="Start_1"><bpmn:outgoing>Flow_1</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:task id="Task_1" name="Do it"><bpmn:incoming>Flow_1</bpmn:incoming><bpmn:outgoing>Flow_2</bpmn:outgoing></bpmn:task>' +
    '<bpmn:endEvent id="End_1"><bpmn:incoming>Flow_2</bpmn:incoming></bpmn:endEvent>' +
    '<bpmn:sequenceFlow id="Flow_1" sourceRef="Start_1" targetRef="Task_1"/>' +
    '<bpmn:sequenceFlow id="Flow_2" sourceRef="Task_1" targetRef="End_1"/>' +
    '</bpmn:process>',
);

/** Two pools with lane and text annotation — the measured layout limit:
 * `bpmn-auto-layout` 1.3.0 only places the first process. */
const TWO_POOLS = definitions(
  '<bpmn:collaboration id="Collab_1">' +
    '<bpmn:participant id="Pool_A" name="A" processRef="Process_A"/>' +
    '<bpmn:participant id="Pool_B" name="B" processRef="Process_B"/>' +
    '<bpmn:messageFlow id="Msg_1" sourceRef="Task_A" targetRef="Start_B"/>' +
    '</bpmn:collaboration>' +
    '<bpmn:process id="Process_A">' +
    '<bpmn:laneSet><bpmn:lane id="Lane_1" name="l1"><bpmn:flowNodeRef>Start_A</bpmn:flowNodeRef><bpmn:flowNodeRef>Task_A</bpmn:flowNodeRef></bpmn:lane></bpmn:laneSet>' +
    '<bpmn:startEvent id="Start_A"><bpmn:outgoing>F_A</bpmn:outgoing></bpmn:startEvent>' +
    '<bpmn:task id="Task_A"><bpmn:incoming>F_A</bpmn:incoming></bpmn:task>' +
    '<bpmn:sequenceFlow id="F_A" sourceRef="Start_A" targetRef="Task_A"/>' +
    '<bpmn:textAnnotation id="Note_1"><bpmn:text>note</bpmn:text></bpmn:textAnnotation>' +
    '</bpmn:process>' +
    '<bpmn:process id="Process_B">' +
    '<bpmn:startEvent id="Start_B"/>' +
    '<bpmn:endEvent id="End_B"/>' +
    '<bpmn:sequenceFlow id="F_B" sourceRef="Start_B" targetRef="End_B"/>' +
    '</bpmn:process>',
);

/** The DI coverage of a source as id lists (independent of the module's own
 * walk so the two views cross-check each other). */
async function diagramIds(xml: string): Promise<{ shapes: string[]; edges: string[] }> {
  const parsed = await moddle.fromXML(xml);
  const shapes: string[] = [];
  const edges: string[] = [];
  for (const id in parsed.elementsById) {
    const element = parsed.elementsById[id] as Record<string, unknown> & { $type?: string };
    const target = element['bpmnElement'] as { id?: string } | undefined;
    if (target?.id === undefined) continue;
    if (element['$type'] === 'bpmndi:BPMNShape') shapes.push(target.id);
    if (element['$type'] === 'bpmndi:BPMNEdge') edges.push(target.id);
  }
  return { shapes: shapes.sort(), edges: edges.sort() };
}

async function rejection(xml: string): Promise<InvalidDiagramError> {
  const error = await normaliseBpmn(xml).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(InvalidDiagramError);
  return error as InvalidDiagramError;
}

describe('normaliseBpmn (card D5, docs/spec/12)', () => {
  it('adds shapes and edges for every element of a simple process without DI', async () => {
    const out = await normaliseBpmn(SIMPLE);
    expect(out).not.toBe(SIMPLE);
    const ids = await diagramIds(out);
    expect(ids.shapes).toEqual(['End_1', 'Start_1', 'Task_1']);
    expect(ids.edges).toEqual(['Flow_1', 'Flow_2']);
    const reparsed = await moddle.fromXML(out);
    expect(reparsed.warnings).toEqual([]);
  }, 30_000); // cold worker start under the parallel full gate

  it('returns a source with complete DI byte-identically', async () => {
    const laid = await normaliseBpmn(SIMPLE);
    expect(await normaliseBpmn(laid)).toBe(laid);
  }, 30_000); // cold worker start under the parallel full gate

  it('lays out the two-pool collaboration that D5 had to reject (card D6)', async () => {
    const out = await normaliseBpmn(TWO_POOLS);
    const ids = await diagramIds(out);
    expect(ids.shapes).toEqual(
      ['End_B', 'Lane_1', 'Note_1', 'Pool_A', 'Pool_B', 'Start_A', 'Start_B', 'Task_A'].sort(),
    );
    expect(ids.edges).toEqual(['F_A', 'F_B', 'Msg_1']);
    const reparsed = await moddle.fromXML(out);
    expect(reparsed.warnings).toEqual([]);
  }, 30_000); // cold worker start under the parallel full gate

  it('names elements the layout cannot place (detached annotation)', async () => {
    const detached = definitions(
      '<bpmn:process id="Process_1">' +
        '<bpmn:textAnnotation id="Note_1"><bpmn:text>note</bpmn:text></bpmn:textAnnotation>' +
        '</bpmn:process>',
    );
    const err = await rejection(detached);
    expect(err.code).toBe('invalid_diagram');
    expect(err.statusCode).toBe(400);
    expect([...(err.elementIds ?? [])].sort()).toEqual(['Note_1']);
    expect(err.message).toContain('Note_1');
  }, 30_000); // cold worker start under the parallel full gate

  it('reports line and column for broken XML', async () => {
    const broken = definitions(
      '<bpmn:process id="Process_1"><bpmn:task id="T_1"/></bpmn:wrong></bpmn:process>',
    );
    const err = await rejection(broken);
    expect(err.code).toBe('invalid_diagram');
    expect(typeof err.line).toBe('number');
    expect(typeof err.column).toBe('number');
  }, 30_000); // cold worker start under the parallel full gate

  it('rejects DOCTYPE and ENTITY declarations before parsing', async () => {
    const doctype = `<!DOCTYPE bpmn [<!ENTITY x "y">]>\n${SIMPLE}`;
    const err = await rejection(doctype);
    expect(err.message).toMatch(/DOCTYPE and ENTITY/);
    const entity = definitions('<!ENTITY evil "">&bpmn:process id="Process_1"/>');
    await expect(normaliseBpmn(entity)).rejects.toThrow(/DOCTYPE and ENTITY/);
  }, 30_000); // cold worker start under the parallel full gate

  it('rejects sources over 512 KB', async () => {
    const padded = definitions(
      `<bpmn:process id="Process_1"><bpmn:task id="T_1" name="${'x'.repeat(BPMN_MAX_BYTES)}"/></bpmn:process>`,
    );
    expect(Buffer.byteLength(padded)).toBeGreaterThan(BPMN_MAX_BYTES);
    const err = await rejection(padded);
    expect(err.message).toMatch(/limit is 524288 bytes/);
  }, 30_000); // cold worker start under the parallel full gate

  it(
    'normalises a valid near-limit source inside the time limit',
    { timeout: 30_000 },
    async () => {
      // Grow one process until the source sits just below the cap (the case
      // the card demands the time limit be measured on).
      let n = 100;
      while (Buffer.byteLength(definitions(bigProcess(n + 100))) < BPMN_MAX_BYTES - 1024) {
        n += 100;
      }
      const xml = definitions(bigProcess(n));
      expect(Buffer.byteLength(xml)).toBeGreaterThan(BPMN_MAX_BYTES - 64 * 1024);
      const started = Date.now();
      const out = await normaliseBpmn(xml);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(BPMN_TIME_LIMIT_MS);
      const ids = await diagramIds(out);
      expect(ids.shapes.length).toBe(n);
      expect(ids.edges.length).toBe(n - 1);
    },
  );

  it('treats unresolved references as errors and names the ids', async () => {
    const dangling = definitions(
      '<bpmn:process id="Process_1"><bpmn:startEvent id="Start_1"/><bpmn:endEvent id="End_1"/>' +
        '<bpmn:sequenceFlow id="Flow_1" sourceRef="Missing_1" targetRef="End_1"/></bpmn:process>',
    );
    const err = await rejection(dangling);
    expect(err.elementIds).toEqual(['Missing_1']);
    expect(err.message).toMatch(/references elements that do not exist/);
  }, 30_000); // cold worker start under the parallel full gate

  it('requires at least one process or collaboration', async () => {
    const err = await rejection(definitions(''));
    expect(err.message).toMatch(/no process and no collaboration/);
  }, 30_000); // cold worker start under the parallel full gate

  it('is a ServiceError so the HTTP envelope maps it (HTTP 400)', async () => {
    const err = await rejection(definitions(''));
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.statusCode).toBe(400);
  }, 30_000); // cold worker start under the parallel full gate
});

function bigProcess(n: number): string {
  const parts: string[] = ['<bpmn:process id="Process_Big" isExecutable="false">'];
  for (let i = 0; i < n; i += 1) {
    let task = `<bpmn:task id="T_${i}" name="Step ${i}">`;
    if (i > 0) task += `<bpmn:incoming>F_${i - 1}</bpmn:incoming>`;
    if (i < n - 1) task += `<bpmn:outgoing>F_${i}</bpmn:outgoing>`;
    parts.push(`${task}</bpmn:task>`);
  }
  for (let i = 0; i < n - 1; i += 1) {
    parts.push(`<bpmn:sequenceFlow id="F_${i}" sourceRef="T_${i}" targetRef="T_${i + 1}"/>`);
  }
  parts.push('</bpmn:process>');
  return parts.join('');
}

describe('normaliseBpmnDoc and the synchronous cache pair (card D5)', () => {
  const para = (value: string): JSONContent => ({
    type: 'paragraph',
    content: [{ type: 'text', text: value }],
  });
  const bpmnNode = (xml: string): JSONContent => ({ type: 'bpmn', attrs: { xml } });

  it('replaces every non-empty diagram, keeps empty ones and shares untouched branches', async () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        para('intro'),
        bpmnNode(SIMPLE),
        bpmnNode(''), // freshly inserted block — allowed untouched
        bpmnNode(SIMPLE),
        {
          type: 'columns',
          content: [{ type: 'column', content: [para('a'), bpmnNode(SIMPLE)] }],
        },
      ],
    };
    const out = (await normaliseBpmnDoc(doc)) as JSONContent;
    const content = out.content ?? [];
    expect(content[0]).toBe(doc.content?.[0]); // untouched paragraph: same reference
    const normalised = await normaliseBpmn(SIMPLE);
    const xmlOf = (index: number): unknown =>
      (content[index] as { attrs?: Record<string, unknown> })?.attrs?.['xml'];
    expect(xmlOf(1)).toBe(normalised);
    expect(xmlOf(2)).toBe('');
    expect(xmlOf(3)).toBe(normalised);
    const columnBlocks = (content[4] as { content?: JSONContent[] })['content']?.[0]?.content ?? [];
    expect((columnBlocks[1] as { attrs?: Record<string, unknown> })?.attrs?.['xml']).toBe(
      normalised,
    );
  }, 30_000); // cold worker start under the parallel full gate

  it('returns the very document when it holds no diagram', async () => {
    const doc: JSONContent = { type: 'doc', content: [para('x')] };
    expect(await normaliseBpmnDoc(doc)).toBe(doc);
  }, 30_000); // cold worker start under the parallel full gate

  it('collects once and applies synchronously; unseen sources mean a concurrent change', async () => {
    const doc: JSONContent = { type: 'doc', content: [bpmnNode(SIMPLE)] };
    const cache = new Map<string, string>();
    await collectBpmnNormalisations(doc, cache);
    const applied = applyBpmnNormalisations(doc, cache) as JSONContent;
    const laid = await normaliseBpmn(SIMPLE);
    expect((applied.content?.[0] as { attrs?: Record<string, unknown> })?.attrs?.['xml']).toBe(
      laid,
    );
    const raced: JSONContent = { type: 'doc', content: [bpmnNode(TWO_POOLS)] };
    expect(() => applyBpmnNormalisations(raced, cache)).toThrow(BpmnChangedConcurrentlyError);
    // Collecting an invalid source fails the preparation, caching nothing.
    const detachedXml = definitions(
      '<bpmn:process id="Process_1"><bpmn:textAnnotation id="Note_1"><bpmn:text>n</bpmn:text></bpmn:textAnnotation></bpmn:process>',
    );
    const invalidDoc: JSONContent = { type: 'doc', content: [bpmnNode(detachedXml)] };
    const other = new Map<string, string>();
    await expect(collectBpmnNormalisations(invalidDoc, other)).rejects.toBeInstanceOf(
      InvalidDiagramError,
    );
    expect(other.size).toBe(0);
  }, 30_000); // cold worker start under the parallel full gate
});
