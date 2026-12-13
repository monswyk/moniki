import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineService } from '../../../src/server/services/define.js';
import { createRegistry } from '../../../src/server/services/registry.js';
import { makeContext } from './helpers.js';

function probe(name: string, overrides: { tool?: string; path?: string } = {}) {
  return defineService({
    name,
    description: `probe ${name}`,
    input: z.object({}),
    output: z.object({}),
    permission: { action: 'public' },
    http: { method: 'GET', path: overrides.path ?? `/probe/${name}` },
    mcp: { tool: overrides.tool ?? name.replaceAll('.', '_') },
    handler: async () => ({}),
  });
}

describe('service registry', () => {
  it('registers, gets by name and lists in registration order', () => {
    const registry = createRegistry();
    const a = probe('a.one');
    const b = probe('b.two');
    registry.register(a);
    registry.register(b);

    expect(registry.get('a.one')).toBe(a);
    expect(registry.get('b.two')).toBe(b);
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.list().map((s) => s.name)).toEqual(['a.one', 'b.two']);
  });

  it('throws on duplicate service name', () => {
    const registry = createRegistry();
    registry.register(probe('dup.name'));
    expect(() => registry.register(probe('dup.name', { path: '/other' }))).toThrow(
      /Service "dup\.name" is already registered/,
    );
  });

  it('throws on duplicate MCP tool name', () => {
    const registry = createRegistry();
    registry.register(probe('tool.a', { tool: 'shared_tool' }));
    expect(() => registry.register(probe('tool.b', { tool: 'shared_tool' }))).toThrow(
      /MCP tool "shared_tool" is already used by service "tool\.a"/,
    );
  });

  it('throws on duplicate HTTP method+path, but allows the same path with another method', () => {
    const registry = createRegistry();
    registry.register(probe('route.a', { path: '/probe/shared' }));
    expect(() => registry.register(probe('route.b', { path: '/probe/shared' }))).toThrow(
      /HTTP route "GET \/probe\/shared" is already used by service "route\.a"/,
    );

    const postSamePath = defineService({
      name: 'route.c',
      description: 'probe route.c',
      input: z.object({}),
      output: z.object({}),
      permission: { action: 'public' },
      http: { method: 'POST', path: '/probe/shared' },
      mcp: { tool: 'route_c' },
      handler: async () => ({}),
    });
    expect(() => registry.register(postSamePath)).not.toThrow();
  });
});

describe('defineService', () => {
  it('rejects mcp:false without a reason at definition time', () => {
    expect(() =>
      defineService({
        name: 'bad.no.reason',
        description: 'probe',
        input: z.object({}),
        output: z.object({}),
        permission: { action: 'public' },
        mcp: false,
        handler: async () => ({}),
      }),
    ).toThrow(/must give an mcpReason/);
  });

  it('infers input and output types from the Zod schemas', async () => {
    const typed = defineService({
      name: 'typed.probe',
      description: 'probe',
      input: z.object({ title: z.string() }),
      output: z.object({ length: z.number() }),
      permission: { action: 'public' },
      mcp: { tool: 'typed_probe' },
      handler: async (_ctx, input) => ({ length: input.title.length }),
    });

    // Compile-time proof: `result` is { length: number } and the call below
    // is rejected — the handler signature comes from the Zod schemas.
    const result = await typed.handler(makeContext(), { title: 'abc' });
    expect(result.length).toBe(3);

    const wrongCall = () =>
      typed.handler(makeContext(), {
        // @ts-expect-error number is not assignable to string
        title: 1,
      });
    expect(typeof wrongCall).toBe('function');
  });
});
