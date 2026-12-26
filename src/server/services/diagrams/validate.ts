import { z } from 'zod';
import { defineService } from '../define.js';
import type { AnyServiceDefinition } from '../define.js';
import { InvalidDiagramError } from '../errors.js';
import { normaliseBpmn } from './bpmn.js';

/**
 * `diagrams.validate` (docs/spec/12 "Validation and layout", card D7): the
 * editor's debounce calls this on every paused keystroke, so an invalid
 * source is a NORMAL result (`valid: false` with the messages) — never an
 * HTTP error. Only the MCP/HTTP binding is here; parsing, layout and the
 * `invalid_diagram` semantics are the shared `normaliseBpmn` function of
 * card D5, so web and agents validate exactly like a page save would.
 */

/** One validation problem; `line`/`column` when the XML parse knows them. */
export const diagramErrorSchema = z.object({
  message: z.string(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
  elementIds: z.array(z.string()).optional(),
});

export const diagramsValidateService = defineService({
  name: 'diagrams.validate',
  description:
    'Validates a diagram source without storing anything: valid reports the normalised source (complete BPMNDI unchanged, coordinates computed otherwise), invalid reports the errors.',
  input: z.object({
    // Card D8 adds `mermaid`; the enum documents the promise the input
    // side of the schema makes to MCP clients meanwhile.
    type: z.enum(['bpmn']),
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
  mcp: { tool: 'validate_diagram' },
  handler: async (_ctx, { type, source }) => {
    if (type === 'bpmn') {
      try {
        const normalised = await normaliseBpmn(source);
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
    }
    // Unreachable: the schema rejects other types before the handler runs.
    throw new InvalidDiagramError('Unsupported diagram type');
  },
});

export const diagramServices: readonly AnyServiceDefinition[] = [diagramsValidateService];
