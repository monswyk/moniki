/**
 * Central data-change classification (card F4). One place decides whether
 * invoking a service changes data; every enforcement point — the invoker,
 * the MCP tool listing, the registry audit test — reads it here, so a token
 * restriction can never be bypassed by a transport that forgot to check.
 */
import type { ServiceContext } from './define.js';
import type { AnyServiceDefinition } from './define.js';
import { TokenReadOnlyError } from './errors.js';

/**
 * Does invoking this service change data? The default is mechanical: an HTTP
 * GET reads, everything else — other methods and services without an HTTP
 * binding alike — changes. The definition may override explicitly:
 * `readOnly: true` marks a non-GET service that only reads (validation,
 * search); `readOnly: false` on a GET service says it writes despite its
 * method, which stays blocked for read tokens but is reported as a bug by
 * the registry audit.
 */
export function serviceChangesData(def: AnyServiceDefinition): boolean {
  if (def.readOnly !== undefined) {
    return !def.readOnly;
  }
  return def.http?.method !== 'GET';
}

/**
 * The single read-token guard every transport runs before doing work: a
 * context authenticated with a `read` API token may never invoke a service
 * that changes data, whatever the role of the token's owner. Throws
 * `TokenReadOnlyError` (403, machine code `token_read_only`). Transports
 * outside the invoker (none today beyond /collab, which answers with the
 * equivalent readOnly connection) must use this helper.
 */
export function requireWriteAccess(ctx: ServiceContext, def: AnyServiceDefinition): void {
  if (ctx.tokenAccess === 'read' && serviceChangesData(def)) {
    throw new TokenReadOnlyError();
  }
}
