/**
 * Server-side Mermaid validation (card D8, docs/spec/12). mermaid costs
 * about 100 MB once its DOM shim and grammars are loaded, so it runs in a
 * single worker thread that starts on first use and terminates after an
 * idle period — an idle server must not grow. The worker gets the minimal
 * DOM (see `mermaid-worker.ts`); the main thread never touches globals and
 * never imports mermaid itself. Calls are serialized on the one worker;
 * each validation carries a time limit, and the source a size limit, like
 * the BPMN pipeline of card D5.
 */
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { WorkerOptions } from 'node:worker_threads';
import { InvalidDiagramError } from '../errors.js';

/** Same source cap as BPMN (docs/spec/12 "Validation and layout"). */
export const MERMAID_MAX_BYTES = 512 * 1024;
export const MERMAID_TIME_LIMIT_MS = 5000;
const DEFAULT_IDLE_MS = 60_000;

interface ParseRequest {
  id: number;
  source: string;
}

interface ParseResponseOk {
  id: number;
  ok: true;
  diagramType: string;
}

interface ParseResponseError {
  id: number;
  ok: false;
  message: string;
  line?: number;
}

type ParseResponse = ParseResponseOk | ParseResponseError;

interface Pending {
  resolve: (response: ParseResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerState {
  worker: Worker;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

let state: WorkerState | null = null;
let idleMs = DEFAULT_IDLE_MS;
let scriptOverride: URL | null = null;
let requestSeq = 0;
let validationCount = 0;
const pending = new Map<number, Pending>();

/** The worker script ships compiled next to this module (`.js`); in dev and
 * tests the sibling `.ts` runs directly (Node strips the types). */
function workerScriptUrl(): URL {
  if (scriptOverride !== null) {
    return scriptOverride;
  }
  const compiled = new URL('./mermaid-worker.js', import.meta.url);
  return existsSync(compiled) ? compiled : new URL('./mermaid-worker.ts', import.meta.url);
}

/**
 * Test seam (card D8): run a stub worker script — the timeout test drives a
 * worker that never answers. Stops the running worker so the next call
 * starts the given script. `null` restores the real worker.
 */
export function setMermaidWorkerScript(url: URL | null): void {
  scriptOverride = url;
  const current = state;
  if (current !== null) {
    state = null;
    discardState(current);
  }
}

function discardState(current: WorkerState): void {
  if (current.idleTimer !== null) {
    clearTimeout(current.idleTimer);
  }
  void current.worker.terminate();
  if (state === current) {
    state = null;
  }
}

function failAllPending(error: Error): void {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
}

function startWorker(): WorkerState {
  // @types/node 24 does not model the worker `type` option the runtime has
  // supported since Node 16 (ESM worker scripts) — declare it via union.
  const options: WorkerOptions & { type: 'module' } = { type: 'module' };
  const worker = new Worker(workerScriptUrl(), options);
  const fresh: WorkerState = { worker, idleTimer: null };
  worker.on('message', (response: ParseResponse) => {
    const entry = pending.get(response.id);
    if (entry === undefined) {
      return; // a reply that arrived after its timeout — nothing to do
    }
    pending.delete(response.id);
    clearTimeout(entry.timer);
    entry.resolve(response);
  });
  const died = (message: string) => {
    discardState(fresh);
    failAllPending(new Error(`Mermaid validation worker failed: ${message}`));
  };
  worker.on('error', (error) => died(error.message));
  worker.on('exit', (code) => {
    if (code !== 0 && state === fresh) {
      died(`worker exited with code ${String(code)}`);
    }
  });
  state = fresh;
  return fresh;
}

function armIdleTimer(current: WorkerState): void {
  current.idleTimer = setTimeout(() => {
    if (state === current) {
      discardState(current);
    }
  }, idleMs);
}

async function requestParse(source: string): Promise<ParseResponse> {
  const current = state ?? startWorker();
  if (current.idleTimer !== null) {
    clearTimeout(current.idleTimer);
    current.idleTimer = null;
  }
  const id = (requestSeq += 1);
  validationCount += 1;
  const response = await new Promise<ParseResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      const entry = pending.get(id);
      if (entry === undefined) {
        return;
      }
      pending.delete(id);
      // The source is fine or broken — nobody knows; the environment hung.
      // Kill the worker so the next call starts from a clean one.
      discardState(current);
      reject(
        new InvalidDiagramError(
          `The Mermaid validation exceeded the time limit of ${String(MERMAID_TIME_LIMIT_MS)} ms; ` +
            'the source could not be checked',
        ),
      );
    }, MERMAID_TIME_LIMIT_MS);
    pending.set(id, { resolve, reject, timer });
    current.worker.postMessage({ id, source } satisfies ParseRequest);
  });
  armIdleTimer(current);
  return response;
}

/**
 * Shared Mermaid gate for `validate_diagram`, `create_diagram` and
 * `update_diagram` (docs/spec/12): the source parses or this throws
 * `InvalidDiagramError` with the parser message and, when known, the line.
 * Mermaid sources are stored unchanged — the return value is the input.
 * Only NEW sources are checked here; pages that already contain invalid
 * Mermaid stay readable and publishable (card D8 point 2).
 */
export async function normaliseMermaid(source: string): Promise<string> {
  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes > MERMAID_MAX_BYTES) {
    throw new InvalidDiagramError(
      `The Mermaid source is ${String(bytes)} bytes; the limit is ${String(MERMAID_MAX_BYTES)} bytes`,
    );
  }
  const response = await requestParse(source);
  if (response.ok === false) {
    throw new InvalidDiagramError(response.message, { line: response.line });
  }
  return source;
}

/** Observability for tests and ops: is the worker alive right now? */
export function mermaidWorkerStatus(): { running: boolean; validations: number } {
  return { running: state !== null, validations: validationCount };
}

/** Test hook: shorten the idle period so the idle-stop is provable. */
export function setMermaidWorkerIdleMs(value: number): void {
  idleMs = value;
}

/** Deterministic teardown for tests: stop the worker and drop its memory. */
export async function stopMermaidWorker(): Promise<void> {
  const current = state;
  failAllPending(new Error('Mermaid validation worker stopped'));
  if (current !== null) {
    state = null;
    if (current.idleTimer !== null) {
      clearTimeout(current.idleTimer);
    }
    await current.worker.terminate();
  }
}
