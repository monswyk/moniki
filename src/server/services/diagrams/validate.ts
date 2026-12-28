import { z } from 'zod';
import { defineService } from '../define.js';
import type { AnyServiceDefinition } from '../define.js';
import { InvalidDiagramError } from '../errors.js';
import { normaliseBpmn } from './bpmn.js';
import { normaliseMermaid } from './mermaid.js';

/**
 * `diagrams.validate` (docs/spec/12 "Validation and layout", card D7, mermaid
 * added by card D8): the editor's debounce calls this on every paused
 * keystroke, so an invalid source is a NORMAL result (`valid: false` with the
 * messages) — never an HTTP error. Only the MCP/HTTP binding is here;
 * parsing, layout and the `invalid_diagram` semantics are the shared
 * functions (card D5 for BPMN, card D8 for Mermaid in a worker thread), so
 * web and agents validate exactly like a page save would.
 */

/** One validation problem; `line`/`column` when the parser knows them. */
export const diagramErrorSchema = z.object({
  message: z.string(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
  elementIds: z.array(z.string()).optional(),
});

export const diagramsValidateService = defineService({
  name: 'diagrams.validate',
  description:
    'Validates a diagram source without storing anything. Types: mermaid (flowchart, sequence, class, state, ER, gantt — flows, interactions, structures, schedules) and bpmn (BPMN 2.0 XML — business processes). Send BPMN WITHOUT coordinates (no BPMNDI section): valid reports the normalised source with the computed layout; complete BPMNDI is stored unchanged. Invalid reports the errors with message and line.',
  input: z.object({
    // Card D8 added `mermaid` (docs/spec/12 "MCP tools").
    type: z.enum(['bpmn', 'mermaid']),
    source: z.string(),
  }),
  output: z.object({
    valid: z.boolean(),
    errors: z.array(diagramErrorSchema),
    /** The normalised source — present only when `valid`. */
    source: z.string().optional(),
  }),
  // Every signed-in user may validate; nothing is read or written, so no
  // object participates.
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/diagrams/validate' },
  // Only reads (card F4): validates without storing anything, so a read
  // token may call it despite the POST.
  readOnly: true,
  mcp: { tool: 'validate_diagram' },
  handler: async (_ctx, { type, source }) => {
    const normalise = type === 'bpmn' ? normaliseBpmn : normaliseMermaid;
    try {
      const normalised = await normalise(source);
      return { valid: true, errors: [], source: normalised };
    } catch (error) {
      if (error instanceof InvalidDiagramError) {
        return {
          valid: false,
          errors: [
            {
              message: error.message,
              line: error.line,
              column: error.column,
              elementIds: error.elementIds,
            },
          ],
        };
      }
      throw error;
    }
  },
});

export const diagramServices: readonly AnyServiceDefinition[] = [diagramsValidateService];
