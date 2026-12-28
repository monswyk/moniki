import { requireWriteAccess } from './access.js';
import type { PermissionAction, PermissionObjectRef, ServiceContext } from './define.js';
import type { ServiceRegistry } from './registry.js';
import {
  ForbiddenError,
  NotFoundError,
  OutputValidationError,
  UnauthorizedError,
  ValidationError,
  toFieldIssues,
} from './errors.js';

/**
 * Decides whether `ctx` may perform `action`, optionally scoped to `object`.
 * Card 11 ships the real engine (role + per-object grants); everything above
 * the pipeline only sees this interface, so swapping it changes nothing else.
 */
export interface PermissionChecker {
  can(
    ctx: ServiceContext,
    action: PermissionAction,
    object?: PermissionObjectRef,
  ): Promise<boolean>;
}

/**
 * Interim checker from card 09: tenant-wide booleans only. Production wiring
 * uses the card 11 engine (src/server/permissions/engine.ts); this fallback
 * remains for direct `registerServiceRoutes`/`createInvoker` test wiring.
 * Object-scoped actions (read/comment/edit/manage) deny everything — they
 * need the grant engine and must never accidentally pass.
 */
export const basicChecker: PermissionChecker = {
  async can(ctx, action) {
    switch (action) {
      case 'public':
        return true;
      case 'authenticated':
        return ctx.user !== null;
      case 'tenantAdmin':
        return ctx.user?.tenantRole === 'admin';
      case 'instanceAdmin':
        return ctx.user?.isInstanceAdmin === true;
      default:
        return false;
    }
  },
};

/** Pipeline for one call: input validation → permission → handler → output validation. */
export type InvokeFn = (name: string, ctx: ServiceContext, rawInput: unknown) => Promise<unknown>;

export interface InvokeDeps {
  checker?: PermissionChecker;
}

/**
 * Builds `invoke` bound to a registry and a permission checker (default:
 * `basicChecker`). Tests inject their own checker, e.g. an allow-all stub.
 */
export function createInvoker(registry: ServiceRegistry, deps: InvokeDeps = {}): InvokeFn {
  const checker = deps.checker ?? basicChecker;
  return async function invoke(name, ctx, rawInput) {
    const def = registry.get(name);
    if (!def) {
      throw new NotFoundError(`Unknown service "${name}"`);
    }

    // Read tokens never change data (card F4): checked here, once, before
    // validation, permissions and the handler — every transport that goes
    // through the invoker (REST, MCP) inherits it whatever role the token's
    // owner holds.
    requireWriteAccess(ctx, def);

    const parsedInput = def.input.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new ValidationError(toFieldIssues(parsedInput.error));
    }
    const input = parsedInput.data;

    // Any action beyond "public" addresses an identified caller; anonymous
    // callers get 401 before permissions are consulted.
    if (def.permission.action !== 'public' && ctx.user === null) {
      throw new UnauthorizedError();
    }
    const object = def.permission.object?.(input);
    if (!(await checker.can(ctx, def.permission.action, object))) {
      throw new ForbiddenError();
    }

    const produced = await def.handler(ctx, input);

    const parsedOutput = def.output.safeParse(produced);
    if (!parsedOutput.success) {
      const issues = toFieldIssues(parsedOutput.error);
      ctx.logger.error(
        { service: def.name, issues },
        'service handler returned output that fails its own schema',
      );
      throw new OutputValidationError(def.name, issues);
    }
    return parsedOutput.data;
  };
}
