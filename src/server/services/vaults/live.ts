/**
 * Live vault events (card V9, docs/spec/13). A person watching a vault must
 * see an agent's write without reloading, so every successful mutation of a
 * vault node publishes one small event — vault, node, kind, path, version,
 * author — and browsers receive it over server-sent events (the simpler of
 * the two transports: no second auth path, no new upgrade code).
 *
 * Rules the card pins:
 * - events never carry file content, only references;
 * - the right to see an event is checked for EVERY event, so a grant that
 *   vanishes while the connection is open stops delivery immediately;
 * - after a gap (server restart, ring buffer overrun) the client is told to
 *   reload through `event: gap` instead of silently missing changes.
 *
 * The bus is process-local (deployment mode 1 runs one process; multi-node
 * fan-out is not part of this card). Delivery is fire-and-forget: a slow or
 * dead subscriber never blocks a write — the per-tenant ring buffer plus the
 * gap frame covers what such a subscriber missed.
 */

import { PassThrough } from 'node:stream';

import type { Readable } from 'node:stream';
import { z } from 'zod';
import { effectiveRole } from '../../permissions/engine.js';
import type { ServiceContext } from '../define.js';
import { defineService } from '../define.js';
import { notifyVaultMirror } from './mirror.js';

/** What happened to a node. `restored` covers undoing a delete. */
export type VaultLiveKind = 'created' | 'changed' | 'renamed' | 'moved' | 'deleted' | 'restored';

/** One published event. No file content — references only (card V9). */
export interface VaultLiveEvent {
  vaultId: string;
  nodeId: string;
  kind: VaultLiveKind;
  path: string;
  /** Version number for file writes; null for structural changes. */
  version: number | null;
  /** Display name of the writer, for the UI ("Edited by …"). */
  author: string;
  authorId: string | null;
  /** Source that produced the change ('ui' | 'mcp' | 'import'). */
  source: string;
  at: number;
}

/** A queued event carries its tenant-serial number (the SSE `id:` frame). */
interface QueuedEvent {
  seq: number;
  event: VaultLiveEvent;
}

interface TenantBus {
  seq: number;
  ring: QueuedEvent[];
  subscribers: Set<Subscriber>;
}

interface Subscriber {
  tenantId: string;
  /** Re-checked for every event: a vanished grant stops delivery at once. */
  checkAccess: (vaultId: string) => Promise<boolean>;
  push: (queued: QueuedEvent) => void;
}

/** Events kept per tenant for the reconnect replay window. */
const RING_CAPACITY = 512;

const buses = new Map<string, TenantBus>();

function tenantBus(tenantId: string): TenantBus {
  let bus = buses.get(tenantId);
  if (bus === undefined) {
    bus = { seq: 0, ring: [], subscribers: new Set() };
    buses.set(tenantId, bus);
  }
  return bus;
}

/** Register a listener; the returned function detaches it for good. */
export function subscribeVaultLive(
  tenantId: string,
  checkAccess: (vaultId: string) => Promise<boolean>,
  push: (queued: QueuedEvent) => void,
): () => void {
  const subscriber: Subscriber = { tenantId, checkAccess, push };
  tenantBus(tenantId).subscribers.add(subscriber);
  return () => {
    tenantBus(tenantId).subscribers.delete(subscriber);
  };
}

/** Publish one event to the tenant's bus. Fire-and-forget for all
 * subscribers; access failures drop the event, never the write. */
export function publishVaultLive(tenantId: string, event: VaultLiveEvent): void {
  // folder mirror (card V12): every published node change also queues the
  // mirror diff — this single hook covers UI, REST, MCP, transfers,
  // attachments and backup restore, because they all publish here
  notifyVaultMirror(tenantId, event.vaultId);
  const bus = tenantBus(tenantId);
  bus.seq += 1;
  const queued: QueuedEvent = { seq: bus.seq, event };
  bus.ring.push(queued);
  if (bus.ring.length > RING_CAPACITY) {
    bus.ring.splice(0, bus.ring.length - RING_CAPACITY);
  }
  for (const subscriber of bus.subscribers) {
    void Promise.resolve(subscriber.checkAccess(event.vaultId))
      .then((allowed) => {
        if (allowed) {
          subscriber.push(queued);
        }
      })
      .catch(() => {
        // A failing check never delivers; the next event re-checks.
      });
  }
}

/** Current sequence number of a tenant (0 when nothing happened yet). */
export function vaultLiveSeq(tenantId: string): number {
  return buses.get(tenantId)?.seq ?? 0;
}

/** Helper the mutation handlers call after their transaction committed.
 * The author is the acting user; MCP writers see their token's owner. */
export function publishVaultNodeEvent(
  ctx: ServiceContext,
  kind: VaultLiveKind,
  node: { vaultId: string; nodeId: string; path: string; version?: number | null },
): void {
  if (ctx.tenantId === null) {
    return;
  }
  publishVaultLive(ctx.tenantId, {
    vaultId: node.vaultId,
    nodeId: node.nodeId,
    kind,
    path: node.path,
    version: node.version ?? null,
    author: ctx.user?.name ?? 'Someone',
    authorId: ctx.user?.id ?? null,
    source: ctx.source,
    at: ctx.now().getTime(),
  });
}

/** Replay state derived from the client's last seen sequence number. */
export function vaultLiveReplay(
  tenantId: string,
  since: number | null,
): { gap: boolean; events: QueuedEvent[] } {
  if (since === null) {
    return { gap: false, events: [] };
  }
  const bus = buses.get(tenantId);
  if (bus === undefined || bus.ring.length === 0) {
    // nothing buffered: a client that saw older events needs a reload
    return { gap: since < vaultLiveSeq(tenantId), events: [] };
  }
  const oldest = bus.ring[0]!.seq;
  if (since > vaultLiveSeq(tenantId)) {
    // the process restarted (sequence moved backwards): full reload
    return { gap: true, events: [] };
  }
  if (oldest > since + 1) {
    return { gap: true, events: [] }; // buffer overran: events are gone
  }
  return { gap: false, events: bus.ring.filter((item) => item.seq > since) };
}

/** One SSE frame. Multi-line data is not needed: payloads are JSON. */
function sseFrame(kind: string, payload: unknown, seq?: number): string {
  const id = seq === undefined ? '' : `id: ${seq}\n`;
  return `${id}event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** Parse the client's resume position: `?since=` or the Last-Event-ID
 * header the browser sends on reconnect. Invalid values start fresh. */
function resumePosition(sinceParam: unknown, lastEventId: string | undefined): number | null {
  const raw = typeof sinceParam === 'string' ? sinceParam : lastEventId;
  if (raw === undefined || raw === '') {
    return null;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

const HEARTBEAT_MS = 25_000;

/** Every live SSE stream of this process (V9). */
const openStreams = new Set<PassThrough>();
/** set once the app begins shutting down (V9) */
let shuttingDown = false;

/**
 * Terminate every open event stream (app shutdown). Fastify's `close()`
 * waits for still-open replies; a browser holding an EventSource would
 * otherwise stall every e2e `app.close()` and any graceful shutdown.
 */
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/** written when the app drains a stream: stay away, do not reconnect now */
const BYE_FRAME = 'event: bye\ndata: {}\n\nretry: 86400000\n\n';

export function closeVaultEventStreams(): void {
  // drain first, then let go: a browser reconnecting its EventSource during
  // shutdown would otherwise hand Fastify a fresh open connection after every
  // closed one and `server.close()` would never settle. The `bye` frame plus
  // the 24 h `retry:` tell client and browser to stay away — an error status
  // would only make EventSource retry harder, and e2e error sinks log it.
  shuttingDown = true;
  for (const stream of openStreams) {
    if (!stream.writableEnded) {
      stream.write(BYE_FRAME);
      stream.end(); // fires 'close', which detaches the subscriber
    }
  }
  openStreams.clear();
}

/** buildApp opens a fresh server; forget a previous shutdown in this process */
export function resetVaultEventStreams(): void {
  shuttingDown = false;
}

/**
 * Open one event stream for a context. Exported for tests: the service
 * definition below is a thin wrapper. Reads nothing from the request beyond
 * the resume position; closes the stream when the request aborts.
 */
export async function openVaultEventStream(
  ctx: ServiceContext,
  sinceParam: unknown,
  lastEventId?: string,
): Promise<{ headers: Record<string, string>; stream: PassThrough }> {
  const tenantId = ctx.tenantId ?? '';
  if (shuttingDown) {
    // quiet drain: a plain 200 that ends at once with the 24 h retry hint —
    // no events, no error status for the browser or the e2e error sinks
    const drained = new PassThrough();
    drained.write(BYE_FRAME);
    drained.end();
    return Promise.resolve({ headers: SSE_HEADERS, stream: drained });
  }
  const stream = new PassThrough();
  openStreams.add(stream);
  const disconnect = new AbortController();
  if (ctx.signal !== undefined) {
    if (ctx.signal.aborted) {
      disconnect.abort();
    } else {
      ctx.signal.addEventListener('abort', () => disconnect.abort(), { once: true });
    }
  }
  const write = (frame: string): void => {
    if (!disconnect.signal.aborted && stream.writable) {
      stream.write(frame);
    }
  };
  const push = (queued: QueuedEvent): void => {
    write(sseFrame('vault', queued.event, queued.seq));
  };
  // The role memo is replaced for every event so a revocation that happened
  // after the connection opened is seen, not memoised for the connection.
  const checkAccess = async (vaultId: string): Promise<boolean> => {
    const probe = { ...ctx, roleCache: new Map() };
    const role = await effectiveRole(probe as ServiceContext, { type: 'vault', id: vaultId });
    return role === 'admin' || role === 'editor' || role === 'reader';
  };
  const detach = subscribeVaultLive(tenantId, checkAccess, push);
  const heartbeat = setInterval(() => {
    write(': ping\n\n');
  }, HEARTBEAT_MS);
  const close = (): void => {
    clearInterval(heartbeat);
    openStreams.delete(stream);
    detach();
    if (!stream.writableEnded) {
      stream.end();
    }
  };
  disconnect.signal.addEventListener('abort', close, { once: true });
  stream.on('close', close);

  const since = resumePosition(sinceParam, lastEventId);
  if (since === null) {
    // tell the client where the stream starts so its own reconnect can
    // resume with ?since=<seq> (the browser's Last-Event-ID header does not
    // reach a service handler)
    write(sseFrame('hello', { seq: vaultLiveSeq(tenantId) }));
  }
  const replay = vaultLiveReplay(tenantId, since);
  // Flush the response headers at once: Node only sends them with the first
  // byte, and a replay that rights-filtered to zero events would otherwise
  // leave the client's fetch pending until the first heartbeat. SSE
  // comment lines are ignored by every parser.
  write(': open\n\n');
  if (replay.gap) {
    write(sseFrame('gap', { at: Date.now() }));
  }
  for (const queued of replay.events) {
    // replayed events went through the same per-event check as live ones:
    // a grant that vanished during the outage must not leak them
    if (await checkAccess(queued.event.vaultId)) {
      push(queued);
    }
  }
  return { headers: SSE_HEADERS, stream };
}

export const vaultLiveServices = [
  defineService({
    name: 'vaults.events',
    description:
      'Server-sent events stream of vault changes (created, changed, renamed, moved, deleted, ' +
      'restored) for every vault the caller may read. Rights are checked per event; events carry ' +
      'references and the author only, never file content. After a gap the stream sends a gap ' +
      'frame so the client reloads.',
    input: z.object({
      since: z.union([z.string(), z.number()]).optional(),
    }),
    output: z.object({
      headers: z.record(z.string(), z.string()),
      stream: z.custom<Readable>(),
    }),
    permission: { action: 'authenticated' },
    http: { method: 'GET', path: '/api/vaults/events', stream: true },
    mcp: false,
    mcpReason: 'an event stream for the browser, not an agent tool',
    handler: async (ctx, input) => openVaultEventStream(ctx, input.since),
  }),
];
