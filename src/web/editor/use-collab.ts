// React layer over collab.ts (card 24): owns the session lifetime while the
// page is in edit mode and mirrors provider/awareness events into render
// state (connection indicator, avatar row).
import { useEffect, useMemo, useState } from 'react';
import { WebSocketStatus } from '@hocuspocus/provider';
import {
  collabSession,
  peersFromAwareness,
  type CollabPeer,
  type CollabSession,
  type CollabUser,
  type ConnectionState,
} from './collab';

export interface UseCollabInput {
  /** Session exists only while the editor is open for a user who can edit. */
  enabled: boolean;
  pageId: string | undefined;
  userId: string | undefined;
  userName: string | undefined;
}

export interface CollabController {
  /** null until the session exists (read mode, or auth still loading). */
  session: CollabSession | null;
  status: ConnectionState;
  peers: CollabPeer[];
}

export function useCollab(input: UseCollabInput): CollabController {
  const { enabled, pageId, userId, userName } = input;
  const active = enabled && pageId !== undefined && userId !== undefined;
  const [session, setSession] = useState<CollabSession | null>(null);
  const [status, setStatus] = useState<ConnectionState>('connecting');
  const [peers, setPeers] = useState<CollabPeer[]>([]);

  useEffect(() => {
    if (!active || pageId === undefined || userId === undefined) {
      setSession(null);
      return;
    }
    const user: CollabUser = { id: userId, name: userName ?? userId };
    const created = collabSession(pageId, user);
    let open = true;
    // "connected" is only shown once the doc is synced — the indicator then
    // truthfully reads "saved" (spec 04: changes live in the doc anyway).
    const recompute = (): void => {
      if (!open) return;
      const next: ConnectionState =
        created.websocket.status === WebSocketStatus.Connected
          ? created.provider.synced
            ? 'connected'
            : 'connecting'
          : created.websocket.status === WebSocketStatus.Connecting
            ? 'connecting'
            : 'offline';
      setStatus(next);
    };
    const onPeers = (): void => {
      if (open) setPeers(peersFromAwareness(created.awareness));
    };
    created.websocket.on('status', recompute);
    created.provider.on('synced', recompute);
    created.awareness?.on('update', onPeers);
    created.websocket.connect();
    recompute();
    setPeers(peersFromAwareness(created.awareness));
    setSession(created);
    return () => {
      open = false;
      created.websocket.off('status', recompute);
      created.provider.off('synced', recompute);
      created.awareness?.off('update', onPeers);
      created.destroy();
      setSession(null);
    };
  }, [active, pageId, userId, userName]);

  return useMemo(() => ({ session, status, peers }), [session, status, peers]);
}
