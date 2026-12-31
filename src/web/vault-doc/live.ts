/**
 * Browser side of the vault live channel (card V9). One EventSource per tab
 * carries every change of every vault the user may read; pages subscribe to
 * the parsed events. The server numbers events per tenant (`id:` frames) and
 * answers with `hello`/`gap` frames, so the client can resume exactly where
 * its connection broke: after any dropped connection the stream reopens with
 * `?since=<last sequence>` and replays, and a `gap` frame means "the replay
 * window was not enough — reload everything".
 */

import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';

import { vaultTreeQueryKey, vaultsQueryKey } from '../api/vaults';

export type VaultLiveKind = 'created' | 'changed' | 'renamed' | 'moved' | 'deleted' | 'restored';

export interface VaultLiveEvent {
  vaultId: string;
  nodeId: string;
  kind: VaultLiveKind;
  path: string;
  version: number | null;
  author: string;
  authorId: string | null;
  source: string;
  at: number;
}

const RECONNECT_MS = 2500;
/** after a server `bye` (shutdown drain): stay away long enough for a restart */
const SHUTDOWN_RETRY_MS = 15_000;

const eventListeners = new Set<(event: VaultLiveEvent) => void>();
const gapListeners = new Set<() => void>();

let source: EventSource | null = null;
let reconnectTimer: number | null = null;
/** set after the server drained our stream (shutdown); clears on next hello */
let draining = false;
/** last sequence number this tab has seen; -1 until the server spoke */
let lastSeq = -1;

function openStream(): void {
  if (source !== null) {
    return;
  }
  if (typeof EventSource === 'undefined') {
    // environments without SSE support (jsdom test runs) simply stay static
    return;
  }
  const url = lastSeq >= 0 ? `/api/vaults/events?since=${lastSeq}` : '/api/vaults/events';
  source = new EventSource(url, { withCredentials: true });
  source.addEventListener('hello', (raw) => {
    const data = JSON.parse((raw as MessageEvent<string>).data) as { seq: number };
    draining = false;
    if (lastSeq < 0) {
      lastSeq = data.seq;
    }
  });
  source.addEventListener('vault', (raw) => {
    const message = raw as MessageEvent<string>;
    const event = JSON.parse(message.data) as VaultLiveEvent;
    const seq = Number(message.lastEventId);
    if (Number.isFinite(seq) && seq <= lastSeq) {
      return; // replay of something already applied
    }
    if (Number.isFinite(seq)) {
      lastSeq = seq;
    }
    for (const listener of eventListeners) {
      listener(event);
    }
  });
  source.addEventListener('bye', () => {
    // the server is draining on purpose; reconnecting into a closed server
    // would only log noise — wait for it to come back instead
    draining = true;
    source?.close();
    source = null;
    if (reconnectTimer === null) {
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        // treat the restart as an outage: reload everything on reopen
        lastSeq = -1;
        openStream();
      }, SHUTDOWN_RETRY_MS);
    }
  });
  source.addEventListener('gap', () => {
    // the replay window could not cover the outage: reload everything
    lastSeq = -1;
    for (const listener of gapListeners) {
      listener();
    }
  });
  source.onerror = () => {
    if (draining) {
      // the bye listener already scheduled the slow retry
      return;
    }
    // take over the reconnect: the browser would reopen the URL WITHOUT the
    // `since` parameter and silently miss the events of the outage window
    source?.close();
    source = null;
    if (reconnectTimer === null && eventListeners.size + gapListeners.size > 0) {
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        openStream();
      }, RECONNECT_MS);
    }
  };
}

function closeStream(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  source?.close();
  source = null;
}

/** Subscribe to vault change events (and gap notifications). */
export function subscribeVaultLive(
  onEvent: (event: VaultLiveEvent) => void,
  onGap?: () => void,
): () => void {
  eventListeners.add(onEvent);
  const gap = onGap ?? null;
  if (gap !== null) {
    gapListeners.add(gap);
  }
  openStream();
  return () => {
    eventListeners.delete(onEvent);
    if (gap !== null) {
      gapListeners.delete(gap);
    }
    if (eventListeners.size === 0 && gapListeners.size === 0) {
      closeStream();
    }
  };
}

/** Structural kinds move tree rows; a plain content change does not. */
export function isStructuralLive(kind: VaultLiveKind): boolean {
  return kind !== 'changed';
}

/**
 * Mounted once inside the tenant shell: keeps every vault tree and the vault
 * list in sync without a page reload, and reloads everything after a gap
 * (card V9: "the client reconnects and reloads after a gap").
 */
export function VaultLiveBridge(): ReactElement | null {
  const queryClient = useQueryClient();
  // every vault query (list, trees, files, versions) starts with the
  // `vaults` key, so invalidating that prefix reloads everything
  const gapRef = useRef(() => {
    void queryClient.invalidateQueries({ queryKey: vaultsQueryKey });
  });
  gapRef.current = () => {
    void queryClient.invalidateQueries({ queryKey: vaultsQueryKey });
  };
  useEffect(
    () =>
      subscribeVaultLive(
        (event) => {
          if (isStructuralLive(event.kind)) {
            void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(event.vaultId) });
          }
        },
        () => {
          gapRef.current();
        },
      ),
    [queryClient],
  );
  return null;
}
