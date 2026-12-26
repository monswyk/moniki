import { BpmnModdle } from 'bpmn-moddle';
import { layoutProcess } from 'bpmn-auto-layout';
import { InvalidDiagramError } from '../errors.js';

/**
 * Server-side BPMN validation and base layout (docs/spec/12, card D5) — the
 * single function shared by every path that accepts a page document (HTTP,
 * MCP, the D4 live write helper). `normaliseBpmn` either returns the source
 * byte-identically (complete BPMNDI) or with computed coordinates; anything
 * else fails as `invalid_diagram` and nothing is stored.
 *
 * KNOWN LIMIT (measured with bpmn-auto-layout 1.3.0): `runBaseLayout` lays
 * out only the FIRST process and silently omits participants, lanes, further
 * pools, message flows and text annotations. The completeness check after the
 * layout catches exactly that and names the missing element ids. Card D6
 * replaces the layout step behind `runBaseLayout` with a real one.
 *
 * The whole step is capped by `TIME_LIMIT_MS`; measured worst cases on the
 * development machine: 512 KB with complete DI parses in well under 1 s, a
 * 260 KB source without DI runs parse + layout + re-parse in about 1.1 s —
 * comfortably inside the limit, so no worker thread is needed (the near-limit
 * case is asserted by the tests).
 */

/** Hard size cap per BPMN source (docs/spec/12 "Validation and layout"). */
export const BPMN_MAX_BYTES = 512 * 1024;

/** Cap for the whole validate-and-layout step (docs/spec/12, card D5). */
export const BPMN_TIME_LIMIT_MS = 5000;

/**
 * Minimal structural view of a parsed moddle element. The generated
 * bpmn-moddle types describe the schema; navigation here stays deliberately
 * loose-typed because only `id`, `$type` and a handful of named collections
 * are ever read (rule f comment).
 */
interface ModdleElement {
  $type?: string;
  id?: string;
  [key: string]: unknown;
}

interface ParsedSource {
  rootElement: ModdleElement;
  elementsById: Record<string, ModdleElement>;
  warnings: { message?: string; element?: ModdleElement; property?: string; value?: string }[];
}

/** The schema is immutable once built; one instance serves every request. */
const moddle = new BpmnModdle();

function list(element: ModdleElement, key: string): ModdleElement[] {
  const value = element[key];
  return Array.isArray(value) ? (value as ModdleElement[]) : [];
}

async function parseSource(xml: string): Promise<ParsedSource> {
  try {
    // The loose view is deliberate — see `ModdleElement`.
    const result = (await moddle.fromXML(xml)) as unknown as ParsedSource;
    return result;
  } catch (error) {
    throw asDiagramError(error);
  }
}

/** Maps an XML/moddle parse failure onto `invalid_diagram`, carrying the
 * line and column the saxen parser embeds in its message when present. */
function asDiagramError(error: unknown): InvalidDiagramError {
  const message = error instanceof Error ? error.message : String(error);
  const line = Number(/line: (\d+)/.exec(message)?.[1]);
  const column = Number(/column: (\d+)/.exec(message)?.[1]);
  return new InvalidDiagramError(message, {
    ...(Number.isFinite(line) ? { line } : {}),
    ...(Number.isFinite(column) ? { column } : {}),
  });
}

/** Unresolved reference warnings mean the source points at ids that do not
 * exist — that is an error, not a warning to tolerate (docs/spec/12). The
 * missing target id is in `value`; `element` is the referencing element. */
function unresolvedIds(parsed: ParsedSource): string[] {
  const ids: string[] = [];
  for (const warning of parsed.warnings) {
    if (/unresolved reference/i.test(warning.message ?? '')) {
      ids.push(warning.value ?? warning.element?.id ?? warning.message ?? 'unknown');
    }
  }
  return [...new Set(ids)];
}

/** Every element that must be visible in the diagram, in document order,
 * with the kind of DI element that makes it visible: flow nodes,
 * participants, lanes and text annotations need a `bpmndi:BPMNShape`,
 * sequence and message flows a `bpmndi:BPMNEdge` (docs/spec/12). */
function requiredDiagramElements(
  definitions: ModdleElement,
): { id: string; kind: 'shape' | 'edge' }[] {
  const required: { id: string; kind: 'shape' | 'edge' }[] = [];
  const roots = list(definitions, 'rootElements');
  const shape = (element: ModdleElement): void => {
    if (typeof element.id === 'string') required.push({ id: element.id, kind: 'shape' });
  };
  const edge = (element: ModdleElement): void => {
    if (typeof element.id === 'string') required.push({ id: element.id, kind: 'edge' });
  };
  const processElements = (process: ModdleElement): void => {
    for (const flowElement of list(process, 'flowElements')) {
      if (flowElement.$type === 'bpmn:SequenceFlow') edge(flowElement);
      else shape(flowElement);
      // Flow nodes of an embedded sub-process need their own DI too.
      if (flowElement.$type === 'bpmn:SubProcess') processElements(flowElement);
    }
    for (const artifact of list(process, 'artifacts')) {
      if (artifact.$type === 'bpmn:TextAnnotation') shape(artifact);
    }
    for (const laneSet of list(process, 'laneSets')) {
      for (const lane of list(laneSet, 'lanes')) shape(lane);
    }
  };
  for (const root of roots) {
    if (root.$type === 'bpmn:Process') processElements(root);
    if (root.$type === 'bpmn:Collaboration') {
      for (const participant of list(root, 'participants')) shape(participant);
      for (const messageFlow of list(root, 'messageFlows')) edge(messageFlow);
    }
    // A participant declared outside the collaboration is still an element.
    if (root.$type === 'bpmn:Participant') shape(root);
  }
  return required;
}

function missingDiagramElements(parsed: ParsedSource): string[] {
  const shapes = new Set<string>();
  const edges = new Set<string>();
  for (const element of Object.values(parsed.elementsById)) {
    const target = element['bpmnElement'] as ModdleElement | undefined;
    if (target?.id === undefined) continue;
    if (element.$type === 'bpmndi:BPMNShape') shapes.add(target.id);
    if (element.$type === 'bpmndi:BPMNEdge') edges.add(target.id);
  }
  const missing: string[] = [];
  for (const { id, kind } of requiredDiagramElements(parsed.rootElement)) {
    if (!(kind === 'shape' ? shapes : edges).has(id)) missing.push(id);
  }
  return [...new Set(missing)];
}

/** The single layout seam (card D6 replaces this with a real layout).
 * `bpmn-auto-layout` 1.3.0 returns a complete new XML string; silently
 * unplaced elements are caught by the caller's completeness check. */
async function runBaseLayout(xml: string): Promise<string> {
  return layoutProcess(xml);
}

/**
 * Validate one BPMN source and return the storable, normalised source
 * (docs/spec/12 "Validation and layout"): size cap, no DOCTYPE/ENTITY, real
 * parse with no unresolved references, at least one process or collaboration
 * and complete BPMNDI — unchanged if present, laid out otherwise. Throws
 * `InvalidDiagramFailure` (code `invalid_diagram`) listing the element ids
 * that could not be laid out.
 */
export async function normaliseBpmn(xml: string): Promise<string> {
  const bytes = Buffer.byteLength(xml, 'utf8');
  if (bytes > BPMN_MAX_BYTES) {
    throw new InvalidDiagramError(
      `The BPMN source is ${bytes} bytes; the limit is ${BPMN_MAX_BYTES} bytes`,
    );
  }
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(xml)) {
    throw new InvalidDiagramError(
      'DOCTYPE and ENTITY declarations are not allowed in BPMN sources',
    );
  }
  const deadline = Date.now() + BPMN_TIME_LIMIT_MS;
  const parsed = await parseSource(xml);
  const unresolved = unresolvedIds(parsed);
  if (unresolved.length > 0) {
    throw new InvalidDiagramError(
      `The BPMN source references elements that do not exist: ${unresolved.join(', ')}`,
      { elementIds: unresolved },
    );
  }
  const roots = list(parsed.rootElement, 'rootElements');
  if (!roots.some((r) => r.$type === 'bpmn:Process' || r.$type === 'bpmn:Collaboration')) {
    throw new InvalidDiagramError('The BPMN source contains no process and no collaboration');
  }
  if (missingDiagramElements(parsed).length === 0) {
    return xml; // complete BPMNDI: stored byte-identically
  }
  if (Date.now() > deadline) {
    throw new InvalidDiagramError(
      `BPMN validation exceeded its time limit of ${BPMN_TIME_LIMIT_MS / 1000} s`,
    );
  }
  const laidOut = await runBaseLayout(xml);
  const reParsed = await parseSource(laidOut);
  const stillMissing = missingDiagramElements(reParsed);
  if (stillMissing.length > 0) {
    throw new InvalidDiagramError(
      `The BPMN layout could not place every element; missing diagram information for: ${stillMissing.join(', ')}`,
      { elementIds: stillMissing },
    );
  }
  if (Date.now() > deadline) {
    throw new InvalidDiagramError(
      `BPMN validation exceeded its time limit of ${BPMN_TIME_LIMIT_MS / 1000} s`,
    );
  }
  return laidOut;
}

/** Every non-empty `xml` attribute value of a `bpmn` node in a page document
 * (ProseMirror JSON), in document order. */
function collectDiagramSources(node: unknown, found: string[]): void {
  if (node === null || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  if (record['type'] === 'bpmn') {
    const xml = (record['attrs'] as Record<string, unknown> | undefined)?.['xml'];
    if (typeof xml === 'string' && xml !== '') found.push(xml);
  }
  const content = record['content'];
  if (Array.isArray(content)) {
    for (const child of content) collectDiagramSources(child, found);
  }
}

/**
 * Run `normaliseBpmn` over every `bpmn` node with a non-empty source in a
 * page document and return the document with the normalised sources stored
 * in its `xml` attributes (empty sources — freshly inserted blocks — are
 * allowed untouched, docs/spec/12 card D5). Throws on the first invalid
 * diagram, so nothing of it is stored.
 */
export async function normaliseBpmnDoc(document: unknown): Promise<unknown> {
  const sources: string[] = [];
  collectDiagramSources(document, sources);
  if (sources.length === 0) {
    return document;
  }
  const normalised = new Map<string, string>();
  for (const xml of sources) {
    if (!normalised.has(xml)) {
      normalised.set(xml, await normaliseBpmn(xml));
    }
  }
  return replaceDiagramSources(document, (xml) => normalised.get(xml)!);
}

function replaceDiagramSources(node: unknown, normalised: (xml: string) => string): unknown {
  if (node === null || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  let changed = false;
  let next: Record<string, unknown> | null = null;
  const touched = (): Record<string, unknown> => {
    if (next === null) {
      next = { ...record };
      changed = true;
    }
    return next;
  };
  if (record['type'] === 'bpmn') {
    const attrs = record['attrs'] as Record<string, unknown> | undefined;
    const xml = attrs?.['xml'];
    if (typeof xml === 'string' && xml !== '') {
      const replacement = normalised(xml);
      if (replacement !== xml) {
        touched()!['attrs'] = { ...attrs, xml: replacement };
      }
    }
  }
  const content = record['content'];
  if (Array.isArray(content)) {
    const mapped = content.map((child) => replaceDiagramSources(child, normalised));
    if (mapped.some((child, index) => child !== content[index])) {
      touched()!['content'] = mapped;
    }
  }
  return changed ? next : node;
}

/**
 * Synchronous companion pair for the D4 live write helper: the async phase
 * runs before the Yjs transaction and records `xml -> normalised` for every
 * diagram source of the candidate document; the transactional phase applies
 * the recorded results synchronously (Yjs transactions cannot await). A
 * source the preparation never saw means BPMN content changed concurrently —
 * `BpmnChangedConcurrentlyError` aborts the write with nothing stored.
 */
export class BpmnChangedConcurrentlyError extends Error {
  constructor() {
    super('A BPMN diagram changed concurrently between preparation and write');
    this.name = 'BpmnChangedConcurrentlyError';
  }
}

export async function collectBpmnNormalisations(
  document: unknown,
  cache: Map<string, string>,
): Promise<void> {
  const sources: string[] = [];
  collectDiagramSources(document, sources);
  for (const xml of sources) {
    if (!cache.has(xml)) {
      cache.set(xml, await normaliseBpmn(xml));
    }
  }
}

export function applyBpmnNormalisations(document: unknown, cache: Map<string, string>): unknown {
  return replaceDiagramSources(document, (xml) => {
    const replacement = cache.get(xml);
    if (replacement === undefined) {
      throw new BpmnChangedConcurrentlyError();
    }
    return replacement;
  });
}
