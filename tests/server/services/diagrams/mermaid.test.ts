import { afterAll, describe, expect, it } from 'vitest';
import { InvalidDiagramError } from '../../../../src/server/services/errors.js';
import {
  MERMAID_MAX_BYTES,
  mermaidWorkerStatus,
  normaliseMermaid,
  setMermaidWorkerIdleMs,
  setMermaidWorkerScript,
  stopMermaidWorker,
} from '../../../../src/server/services/diagrams/mermaid.js';
import { diagramsValidateService } from '../../../../src/server/services/diagrams/validate.js';
import { makeContext } from '../helpers.js';

/**
 * Card D8 point 2: server-side Mermaid validation in a worker thread. The
 * FACT the card measured: mermaid 12.4.1 parses sequence and ER in plain
 * Node, but flowchart, class, state and gantt die on the missing DOM — so
 * the worker carries a minimal DOM and all six families must validate here.
 * The pool must be lazy (no worker before first use), small-footprint (it
 * stops after idle), capped (512 KB, 5 s) and invisible to the main thread
 * (no DOM globals there).
 */

const VALID = {
  flowchart: 'flowchart TD\n  A[Start] --> B{Decision}\n  B -->|yes| C[Do]\n  B -->|no| A',
  sequence: 'sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi',
  class: 'classDiagram\n  Animal <|-- Duck\n  Animal: +int age',
  state: 'stateDiagram-v2\n  [*] --> Still\n  Still --> Moving\n  Moving --> Still: crash',
  er: 'erDiagram\n  CUSTOMER ||--o{ ORDER : places',
  gantt:
    'gantt\n  title A Gantt\n  dateFormat YYYY-MM-DD\n  section S\n  Task : t1, 2020-01-01, 30d',
};

const BROKEN = {
  flowchart: 'flowchart TD\n  A[Start] -->',
  sequence: 'sequenceDiagram\n  Alice->> : ',
  class: 'classDiagram\n  A <--|',
  state: 'stateDiagram-v2\n  [*] -',
  er: 'erDiagram\n  A |',
  gantt: 'gantt\n  section',
};

afterAll(async () => {
  setMermaidWorkerScript(null);
  await stopMermaidWorker();
});

describe('normaliseMermaid (card D8)', () => {
  it('parses no worker before the first use and none is a global leak', async () => {
    expect(mermaidWorkerStatus().running).toBe(false);
    expect((globalThis as Record<string, unknown>)['window']).toBeUndefined();
    expect((globalThis as Record<string, unknown>)['document']).toBeUndefined();
  }, 30_000); // cold worker start under the parallel full gate

  it('accepts flowchart, sequence, class, state, ER and gantt unchanged', async () => {
    for (const [name, source] of Object.entries(VALID)) {
      await expect(normaliseMermaid(source), name).resolves.toBe(source);
    }
  }, 30_000); // cold worker start under the parallel full gate

  it('rejects a broken source of every family with message and line', async () => {
    for (const [name, source] of Object.entries(BROKEN)) {
      const error = await normaliseMermaid(source).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error, name).toBeInstanceOf(InvalidDiagramError);
      const invalid = error as InvalidDiagramError;
      expect(invalid.code, name).toBe('invalid_diagram');
      expect(invalid.message, name).not.toBe('');
      expect(invalid.line, `${name}: ${invalid.message}`).toBeGreaterThan(0);
    }
  }, 30_000); // cold worker start under the parallel full gate

  it('enforces the 512 KB size limit before touching the worker', async () => {
    const huge = `flowchart TD\n${'  A[label]\n'.repeat(60_000)}`;
    expect(Buffer.byteLength(huge, 'utf8')).toBeGreaterThan(MERMAID_MAX_BYTES);
    const error = await normaliseMermaid(huge).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(InvalidDiagramError);
    expect((error as InvalidDiagramError).message).toContain('limit');
  }, 30_000); // cold worker start under the parallel full gate

  it(
    'answers the time limit when the worker stops responding',
    async () => {
      setMermaidWorkerScript(new URL('./stall-worker.mjs', import.meta.url));
      try {
        const error = await normaliseMermaid('flowchart TD\n  A --> B').then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(InvalidDiagramError);
        expect((error as InvalidDiagramError).message).toContain('time limit');
      } finally {
        setMermaidWorkerScript(null);
      }
    },
    // The module's own limit is 5 s — the test needs to outlive it.
    20_000,
  );

  it('runs the next validation on a fresh worker after a timeout', async () => {
    // The replacement worker cold-loads mermaid once.
    await expect(normaliseMermaid(VALID.flowchart)).resolves.toBe(VALID.flowchart);
  }, 15_000);

  it('stops the worker after the idle period', async () => {
    setMermaidWorkerIdleMs(200);
    await normaliseMermaid(VALID.sequence);
    expect(mermaidWorkerStatus().running).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(mermaidWorkerStatus().running).toBe(false);
    setMermaidWorkerIdleMs(60_000);
    // The next use starts a new worker — lazy restart, no leftover.
    await normaliseMermaid(VALID.er);
    expect(mermaidWorkerStatus().running).toBe(true);
  }, 30_000); // cold worker start under the parallel full gate
});

describe('validate_diagram with type mermaid (card D8)', () => {
  const run = (source: string) =>
    diagramsValidateService.handler(makeContext(), { type: 'mermaid', source });

  it('reports a valid source with the source unchanged', async () => {
    const result = await run(VALID.class);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.source).toBe(VALID.class);
  }, 30_000); // cold worker start under the parallel full gate

  it('reports a broken source as a normal invalid result with the line', async () => {
    const result = await run(BROKEN.gantt);
    expect(result.valid).toBe(false);
    expect(result.source).toBeUndefined();
    expect(result.errors[0]?.message).not.toBe('');
    expect(result.errors[0]?.line).toBeGreaterThan(0);
  }, 30_000); // cold worker start under the parallel full gate
});
