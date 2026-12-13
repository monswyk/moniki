import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  defineService,
  type AnyServiceDefinition,
  type PermissionObjectRef,
  type ServiceContext,
} from '../../../src/server/services/define.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  OutputValidationError,
  UnauthorizedError,
  ValidationError,
} from '../../../src/server/services/errors.js';
import {
  basicChecker,
  createInvoker,
  type PermissionChecker,
} from '../../../src/server/services/invoke.js';
import { createRegistry } from '../../../src/server/services/registry.js';
import { makeContext, testUser } from './helpers.js';

const echoPage = defineService({
  name: 'probe.echo',
  description: 'Echoes the title it gets.',
  input: z.object({ title: z.string().min(3), tag: z.string().default('none') }),
  output: z.object({ title: z.string(), tag: z.string() }),
  permission: { action: 'read', object: (input) => ({ type: 'page', id: input.title }) },
  mcp: { tool: 'probe_echo' },
  handler: async (_ctx, input) => ({ title: input.title, tag: input.tag }),
});

const publicPing = defineService({
  name: 'probe.ping',
  description: 'Public ping.',
  input: z.object({}),
  output: z.object({ pong: z.literal(true) }),
  permission: { action: 'public' },
  mcp: { tool: 'probe_ping' },
  handler: async () => ({ pong: true as const }),
});

const brokenOutput = defineService({
  name: 'probe.broken-output',
  description: 'Ignores its output schema.',
  input: z.object({}),
  output: z.object({ count: z.number() }),
  permission: { action: 'public' },
  mcp: { tool: 'probe_broken_output' },
  handler: async () => ({ count: 'not a number' }) as unknown as { count: number },
});

function buildRegistry(services: readonly AnyServiceDefinition[]) {
  const registry = createRegistry();
  for (const service of services) {
    registry.register(service);
  }
  return registry;
}

const allowAll: PermissionChecker = {
  async can() {
    return true;
  },
};

describe('invoke pipeline', () => {
  it('rejects an unknown service with NotFoundError (404)', async () => {
    const invoke = createInvoker(createRegistry(), { checker: allowAll });
    const err = await invoke('nope.missing', makeContext(), {}).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as NotFoundError).statusCode).toBe(404);
  });

  it('reports field issues when input validation fails (400)', async () => {
    const registry = buildRegistry([echoPage]);
    const invoke = createInvoker(registry, { checker: allowAll });

    const err = await invoke('probe.echo', makeContext(), { title: 'ab' }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    const validation = err as ValidationError;
    expect(validation.statusCode).toBe(400);
    // `tag` has a default, so only `title` reports an issue.
    expect(validation.issues).toEqual([{ path: 'title', message: expect.any(String) }]);
  });

  it('passes validated (defaults applied) input to the handler and validated output back', async () => {
    const registry = buildRegistry([echoPage]);
    const invoke = createInvoker(registry, { checker: allowAll });

    const output = await invoke('probe.echo', makeContext({ user: testUser }), { title: 'Home' });
    expect(output).toEqual({ title: 'Home', tag: 'none' });
  });

  it('throws UnauthorizedError (401) when a user is required but absent', async () => {
    const registry = buildRegistry([echoPage]);
    const invoke = createInvoker(registry, { checker: allowAll });

    const err = await invoke('probe.echo', makeContext({ user: null }), { title: 'Home' }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).statusCode).toBe(401);
  });

  it('lets public services run without a user', async () => {
    const registry = buildRegistry([publicPing]);
    const invoke = createInvoker(registry);

    expect(await invoke('probe.ping', makeContext({ user: null }), {})).toEqual({ pong: true });
  });

  it('denies object actions with basicChecker (403)', async () => {
    const registry = buildRegistry([echoPage]);
    const invoke = createInvoker(registry);

    const err = await invoke('probe.echo', makeContext({ user: testUser }), {
      title: 'Home',
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).statusCode).toBe(403);
  });

  it('checks tenantAdmin and instanceAdmin against the user flags', async () => {
    const adminOnly = defineService({
      name: 'probe.admin',
      description: 'Tenant admin only.',
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      permission: { action: 'tenantAdmin' },
      mcp: { tool: 'probe_admin' },
      handler: async () => ({ ok: true as const }),
    });
    const instanceOnly = defineService({
      name: 'probe.instance',
      description: 'Instance admin only.',
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      permission: { action: 'instanceAdmin' },
      mcp: { tool: 'probe_instance' },
      handler: async () => ({ ok: true as const }),
    });
    const registry = buildRegistry([adminOnly, instanceOnly]);
    const invoke = createInvoker(registry);

    const plain = makeContext({ user: testUser });
    await expect(invoke('probe.admin', plain, {})).rejects.toBeInstanceOf(ForbiddenError);
    await expect(invoke('probe.instance', plain, {})).rejects.toBeInstanceOf(ForbiddenError);

    const tenantAdmin = makeContext({ user: { ...testUser, tenantRole: 'admin' } });
    expect(await invoke('probe.admin', tenantAdmin, {})).toEqual({ ok: true });

    const instanceAdmin = makeContext({ user: { ...testUser, isInstanceAdmin: true } });
    expect(await invoke('probe.instance', instanceAdmin, {})).toEqual({ ok: true });
  });

  it('hands the derived permission object to the checker', async () => {
    const seen: (PermissionObjectRef | undefined)[] = [];
    const spyChecker: PermissionChecker = {
      async can(_ctx, _action, object) {
        seen.push(object);
        return true;
      },
    };
    const registry = buildRegistry([echoPage]);
    const invoke = createInvoker(registry, { checker: spyChecker });

    await invoke('probe.echo', makeContext({ user: testUser }), { title: 'Home' });
    expect(seen).toEqual([{ type: 'page', id: 'Home' }]);
  });

  it('maps handler-thrown ConflictError details through untouched', async () => {
    const conflicting = defineService({
      name: 'probe.conflict',
      description: 'Always conflicts.',
      input: z.object({}),
      output: z.object({}),
      permission: { action: 'public' },
      mcp: { tool: 'probe_conflict' },
      handler: async () => {
        throw new ConflictError('slug taken', { slug: 'home' });
      },
    });
    const registry = buildRegistry([conflicting]);
    const invoke = createInvoker(registry);

    const err = await invoke('probe.conflict', makeContext(), {}).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).statusCode).toBe(409);
    expect((err as ConflictError).details).toEqual({ slug: 'home' });
  });

  it('fails with OutputValidationError (500) when the handler output breaks its schema', async () => {
    const registry = buildRegistry([brokenOutput]);
    const invoke = createInvoker(registry);

    const err = await invoke('probe.broken-output', makeContext(), {}).catch((e) => e);
    expect(err).toBeInstanceOf(OutputValidationError);
    const outputErr = err as OutputValidationError;
    expect(outputErr.statusCode).toBe(500);
    expect(outputErr.serviceName).toBe('probe.broken-output');
    expect(outputErr.issues.map((i) => i.path)).toEqual(['count']);
  });

  it('logs output validation failures on the context logger', async () => {
    const logs: unknown[][] = [];
    const ctx: ServiceContext = {
      ...makeContext(),
      logger: {
        level: 'silent',
        error: (...args: unknown[]) => logs.push(args),
        warn: () => {},
        info: () => {},
        debug: () => {},
        trace: () => {},
        fatal: () => {},
        silent: () => {},
        child: () => ctx.logger,
      } as FastifyBaseLogger,
    };
    const registry = buildRegistry([brokenOutput]);
    const invoke = createInvoker(registry);

    await expect(invoke('probe.broken-output', ctx, {})).rejects.toBeInstanceOf(
      OutputValidationError,
    );
    expect(logs.length).toBe(1);
    expect(logs[0]?.[1]).toMatch(/fails its own schema/);
  });
});
