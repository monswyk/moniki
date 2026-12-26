import { describe, expect, it } from 'vitest';
import { diagramsValidateService } from '../../../../src/server/services/diagrams/validate.js';
import { makeContext } from '../helpers.js';

/**
 * Card D7 task 1: `diagrams.validate` (MCP tool `validate_diagram`). An
 * invalid diagram is a normal result (`valid: false` with the messages),
 * never a thrown error — the editor calls this every half second and must
 * not drown in HTTP failures. The heavy semantics (size cap, DOCTYPE ban,
 * layout, determinism) are the shared D5 pipeline; this suite proves the
 * service wraps them into the promise the card makes and offers the right
 * bindings.
 */

const NAMESPACES =
  'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" ' +
  'xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"';

const run = (source: string) =>
  diagramsValidateService.handler(makeContext(), { type: 'bpmn', source });

const plainSource =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  `<bpmn:definitions ${NAMESPACES} id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn">` +
  '<bpmn:process id="Process_1" isExecutable="false">' +
  '<bpmn:task id="Task_1" name="Ship" />' +
  '</bpmn:process>' +
  '</bpmn:definitions>';

describe('diagrams.validate (card D7)', () => {
  it('validates a coordinate-free source and reports the normalised source', async () => {
    const result = await run(plainSource);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    // The normalised source carries the auto layout the page save would write.
    expect(result.source).toContain('BPMNDiagram');
  });

  it('is idempotent: validating the normalised source changes nothing', async () => {
    const first = await run(plainSource);
    const second = await run(first.source as string);
    expect(second.valid).toBe(true);
    expect(second.source).toBe(first.source);
  });

  it('reports an unparsable source as a normal invalid result', async () => {
    const result = await run('<bpmn:definitions');
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]?.message).not.toBe('');
    expect(result.source).toBeUndefined();
  });

  it('reports a DOCTYPE source as invalid', async () => {
    const result = await run(
      '<!DOCTYPE bpmn [<!ENTITY x "y">]' + plainSource.replace(/^<\?xml[^>]*\n/, ''),
    );
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain('DOCTYPE');
  });

  it('reports the size cap as a normal invalid result', async () => {
    const huge = plainSource.replace('name="Ship"', `name="${'x'.repeat(600 * 1024)}"`);
    const result = await run(huge);
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain('limit');
  });

  it('offers exactly the bindings the card names', () => {
    expect(diagramsValidateService.http).toMatchObject({
      method: 'POST',
      path: '/api/diagrams/validate',
    });
    expect(diagramsValidateService.mcp).toMatchObject({ tool: 'validate_diagram' });
    expect(diagramsValidateService.permission).toMatchObject({ action: 'authenticated' });
  });
});
