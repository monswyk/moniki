// Collaboration client glue (card 24, spec 04 "Collaboration"): one Hocuspocus
// session per page, the Yjs TipTap bindings and the deterministic presence
// colours. The server side (cards 23/23b) serves /collab, seeds the document
// from the last publish and persists the live state — the client never
// uploads contentJson.
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import type { Extensions } from '@tiptap/core';
import type { Awareness } from 'y-protocols/awareness';
import { removeAwarenessStates } from 'y-protocols/awareness';
import * as Y from 'yjs';

/** Presence palette size: Editor.dc.html shows exactly these two pairs. */
export const PRESENCE_SLOTS = 2;

export interface CollabUser {
  id: string;
  name: string;
}

export interface CollabPeer extends CollabUser {
  slot: number;
}

/** Awareness `user` entry. Both name and color must be strings, otherwise
 * the TipTap cursor binding silently skips the remote cursor. */
export interface PresenceUser extends CollabUser {
  slot: number;
  color: string;
}

/** The awareness subset this module reads (real type: y-protocols Awareness). */
export interface AwarenessLike {
  clientID: number;
  getStates(): Map<number, { user?: unknown }>;
  on(event: 'update', listener: () => void): void;
  off(event: 'update', listener: () => void): void;
}

export interface CollabSession {
  pageId: string;
  ydoc: Y.Doc;
  websocket: HocuspocusProviderWebsocket;
  provider: HocuspocusProvider;
  awareness: AwarenessLike | null;
  extensions: Extensions;
  destroy(): void;
}

export type ConnectionState = 'connecting' | 'connected' | 'offline';

/** WebSocket endpoint on the same origin (spec 04: /collab, ws/wss). */
export function collabUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${window.location.host}/collab`;
}

/** FNV-1a 32-bit over the user id, mapped to a stable palette slot. */
export function slotFor(userId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < userId.length; index += 1) {
    hash ^= userId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (Math.abs(hash) % PRESENCE_SLOTS) + 1;
}

/** At most two initials: first letters of the first and last word —
 * Editor.dc.html shows "TS"/"AB" for the names of the other editors. */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  if (words.length === 0) return '?';
  const first = words[0]?.[0] ?? '?';
  const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

export function presenceSlotClass(slot: number): string {
  return `presence-slot-${slot}`;
}

/** Inline caret styles need a color string (see PresenceUser) and the
 * palette values live in tokens.css, so the token is resolved here. */
export function resolvePresenceColor(slot: number): string {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(`--presence-${slot}`)
    .trim();
  // A missing token (bare test DOM) must not hide the presence marker.
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : 'currentColor';
}

/** The other editors: deduplicated by user id, without label-less states
 * (they cannot render a caret anyway) and without this very tab. */
export function peersFromAwareness(awareness: AwarenessLike | null): CollabPeer[] {
  if (awareness === null) return [];
  const states = awareness.getStates();
  const own = states.get(awareness.clientID)?.user as Partial<PresenceUser> | undefined;
  const ownId = own !== undefined && typeof own.id === 'string' ? own.id : null;
  const peers = new Map<string, CollabPeer>();
  for (const state of states.values()) {
    const user = state.user as Partial<PresenceUser> | undefined;
    if (user === undefined || typeof user.name !== 'string' || user.name === '') {
      continue;
    }
    const id = typeof user.id === 'string' && user.id !== '' ? user.id : user.name;
    if (id === ownId) {
      continue;
    }
    const slot =
      typeof user.slot === 'number' && Number.isInteger(user.slot) ? user.slot : slotFor(id);
    peers.set(id, { id, name: user.name, slot });
  }
  return [...peers.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Vertical caret bar with a name label (the presence markup in
 * Editor.dc.html); colours come from the slot class in editor.css. */
export function renderCaret(user: PresenceUser): HTMLElement {
  const caret = document.createElement('span');
  caret.className = `collab-caret ${presenceSlotClass(user.slot)}`;
  const label = document.createElement('span');
  label.className = `collab-caret__label ${presenceSlotClass(user.slot)}`;
  label.textContent = user.name;
  caret.appendChild(label);
  return caret;
}

export function renderSelection(user: PresenceUser): { nodeName: string; class: string } {
  return { nodeName: 'span', class: `collab-selection ${presenceSlotClass(user.slot)}` };
}

/** The two Yjs bindings. The fragment field 'default' matches the server
 * (cards 23/23b persist and seed exactly this fragment). */
export function collabExtensions(
  ydoc: Y.Doc,
  provider: HocuspocusProvider,
  user: PresenceUser,
): Extensions {
  return [
    Collaboration.configure({ document: ydoc, field: 'default', provider }),
    CollaborationCaret.configure({
      provider,
      user,
      render: renderCaret,
      selectionRender: renderSelection,
    }),
  ];
}

/** The 'change' payload y-protocols emits on an Awareness instance. */
interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

/**
 * Spec 04 (card B4): a caret is never rendered for an awareness state that
 * has no `user`. The vendor caret plugin (y-tiptap createDecorations)
 * fabricates the fallback label "User: <clientId>" for such states instead
 * of skipping them, so the session itself removes every remote state that
 * carries a cursor without a user.
 *
 * The guard listens on 'change', not 'update': y-protocols emits 'change'
 * before 'update', and the session is created before the editor mounts the
 * caret plugin, so this listener runs first — no decoration is ever
 * computed from a userless state. The removal leaves the client as a
 * regular awareness update (state null), so every other client drops the
 * state as well and the document heals network-wide.
 */
export function guardUserlessCursors(awareness: Awareness | null): void {
  if (awareness === null) {
    return;
  }
  awareness.on('change', (payload: AwarenessChange) => {
    const states = awareness.getStates();
    const stray = payload.added.concat(payload.updated).filter((clientId) => {
      if (clientId === awareness.clientID) {
        return false; // own tab never renders its own caret anyway
      }
      const state = states.get(clientId);
      if (state === undefined) {
        return false;
      }
      const noUser = state.user === undefined || state.user === null;
      return noUser && state.cursor != null;
    });
    if (stray.length > 0) {
      removeAwarenessStates(awareness, stray, 'moniki:userless-caret-guard');
    }
  });
}

/** One session per page. The provider keeps local changes while the socket
 * is down and replays them on the next connect — that is the offline half
 * of spec 04, the UI only reports the state. */
export function collabSession(pageId: string, user: CollabUser): CollabSession {
  const ydoc = new Y.Doc();
  const websocket = new HocuspocusProviderWebsocket({ url: collabUrl(), autoConnect: false });
  const provider = new HocuspocusProvider({
    websocketProvider: websocket,
    name: `page:${pageId}`,
    document: ydoc,
  });
  // With an external websocket provider the constructor does not attach
  // itself (vendor: only `manageSocket` providers self-attach) — without
  // this call the document would never sync.
  provider.attach();
  const slot = slotFor(user.id);
  const presence: PresenceUser = { ...user, slot, color: resolvePresenceColor(slot) };
  provider.awareness?.setLocalStateField('user', presence);
  guardUserlessCursors(provider.awareness ?? null);
  return {
    pageId,
    ydoc,
    websocket,
    provider,
    awareness: provider.awareness,
    extensions: collabExtensions(ydoc, provider, presence),
    destroy(): void {
      // provider.destroy detaches and cleans awareness; the websocket owns
      // the socket (provider.disconnect is a deprecated no-op here).
      provider.destroy();
      websocket.destroy();
      ydoc.destroy();
    },
  };
}
