// @vitest-environment jsdom
// Card 24 unit layer: the presence colour mapping, the awareness peer
// reduction and the real Yjs extension wiring (document `default`, no local
// history). The provider is constructed but never connects — the fake
// WebSocket is only instantiated on connect, so nothing hits the network.
import { Editor } from '@tiptap/core';
import type { TFunction } from 'i18next';
import i18next from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import {
  collabSession,
  collabUrl,
  initials,
  peersFromAwareness,
  PRESENCE_SLOTS,
  renderCaret,
  renderSelection,
  resolvePresenceColor,
  slotFor,
  type AwarenessLike,
  type CollabSession,
} from '../../src/web/editor/collab';
import { pageEditorExtensions } from '../../src/web/editor/PageEditor';

const t = ((key: string) => String(i18next.t(key))) as unknown as TFunction;

const sessions: CollabSession[] = [];
const editors: Editor[] = [];

afterEach(() => {
  while (editors.length > 0) {
    editors.pop()?.destroy();
  }
  while (sessions.length > 0) {
    sessions.pop()?.destroy();
  }
});

describe('presence colours', () => {
  it('maps a user id to a stable palette slot inside the token range', () => {
    const ids = ['u-1', 'u-2', '01927abf-0000-7000-8000-000000000020', 'ada@example.com'];
    for (const id of ids) {
      const slot = slotFor(id);
      expect(slot).toBeGreaterThanOrEqual(1);
      expect(slot).toBeLessThanOrEqual(PRESENCE_SLOTS);
      expect(slotFor(id)).toBe(slot);
    }
  });

  it('resolves the slot colour through the token or a visible fallback', () => {
    // jsdom loads no tokens.css, so the lookup must degrade to `currentColor`
    // rather than to a value the caret guard would drop.
    expect(resolvePresenceColor(1)).toMatch(/^(#[0-9a-fA-F]{6}|currentColor)$/);
  });

  it('keeps avatars, carets and selections on the same slot class', () => {
    const user = { id: 'u-9', name: 'Bo Saha', slot: 2, color: '#5b3a1e' };
    const caret = renderCaret(user);
    expect(caret.className).toContain('presence-slot-2');
    expect(caret.querySelector('.collab-caret__label')?.textContent).toBe('Bo Saha');
    expect(renderSelection(user).class).toContain('presence-slot-2');
  });
});

describe('initials', () => {
  it('takes the first and last word', () => {
    expect(initials('Bo Saha')).toBe('BS');
    expect(initials('Cher')).toBe('C');
    expect(initials('  Ada  Byron  Lovelace ')).toBe('AL');
    expect(initials('   ')).toBe('?');
  });
});

/** Minimal awareness stand-in with the real state-map shape. */
function fakeAwareness(states: Array<{ user?: unknown }>, ownIndex = 0): AwarenessLike {
  const listeners = new Set<() => void>();
  const map = new Map<number, { user?: unknown }>();
  states.forEach((state, index) => map.set(100 + index, state));
  return {
    clientID: 100 + ownIndex,
    getStates: () => map,
    on: (_event, listener) => listeners.add(listener),
    off: (_event, listener) => listeners.delete(listener),
  };
}

describe('peersFromAwareness', () => {
  it('shows the other named editors without the own tab', () => {
    const peers = peersFromAwareness(
      fakeAwareness([
        { user: { id: 'u-1', name: 'Ann', slot: 1, color: '#1f3352' } },
        { user: { id: 'u-2', name: 'Cy', slot: 2, color: '#5b3a1e' } },
        { user: { id: 'u-3', name: 'Bo Saha', slot: 1, color: '#1f3352' } },
        {},
      ]),
    );
    expect(peers.map((peer) => peer.name)).toEqual(['Bo Saha', 'Cy']);
    expect(peers.map((peer) => peer.id)).toEqual(['u-3', 'u-2']);
  });

  it('is empty without an awareness object', () => {
    expect(peersFromAwareness(null)).toEqual([]);
  });
});

describe('collab session', () => {
  it('targets /collab on the same origin with ws from the page protocol', () => {
    expect(collabUrl()).toBe(`ws://${window.location.host}/collab`);
  });

  it('binds Collaboration to the default fragment and the caret to awareness', () => {
    const session = collabSession('page-1', { id: 'u-1', name: 'Ann' });
    sessions.push(session);
    const names = session.extensions.map(
      (extension) =>
        (extension as { ext?: { name?: string }; name?: string }).name ??
        (extension as { ext?: { name?: string } }).ext?.name,
    );
    expect(names).toContain('collaboration');
    expect(names).toContain('collaborationCaret');
    // The server seeds and persists exactly this fragment (cards 23/23b).
    expect(session.ydoc.getXmlFragment('default')).toBeTruthy();
    // Awareness carries name and color as strings — otherwise the vendor
    // guard hides the remote caret (hasCursorUser).
    const state = session.provider.awareness?.getStates().get(session.provider.awareness.clientID);
    const user = state?.user as { name: string; color: string; slot: number };
    expect(typeof user.name).toBe('string');
    expect(typeof user.color).toBe('string');
    expect(user.slot).toBe(slotFor('u-1'));
  });

  it('drops a remote awareness state that carries a cursor without a user', () => {
    // Spec 04 / card B4: a caret is never rendered for a state without a
    // `user` — the vendor fallback would label such a stray "User: <clientId>".
    const session = collabSession('page-guard', { id: 'u-9', name: 'Ann' });
    sessions.push(session);
    const awareness = session.provider.awareness;
    expect(awareness).not.toBeNull();
    if (awareness === null) throw new Error('unreachable');
    // A stranger client publishes a cursor but never sets a `user` field.
    const strangerDoc = new Y.Doc();
    const stranger = new Awareness(strangerDoc);
    stranger.setLocalState({
      cursor: {
        anchor: { type: 'default', clock: 1 },
        head: { type: 'default', clock: 1 },
      },
    });
    const strangerId = stranger.clientID;
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(stranger, [strangerId]), 'unit-test');
    // Removed before any later 'change' listener (the caret plugin) sees it.
    expect(awareness.getStates().has(strangerId)).toBe(false);
  });

  it('keeps a remote awareness state that has a cursor and a user', () => {
    const session = collabSession('page-keep', { id: 'u-10', name: 'Ann' });
    sessions.push(session);
    const awareness = session.provider.awareness;
    expect(awareness).not.toBeNull();
    if (awareness === null) throw new Error('unreachable');
    const strangerDoc = new Y.Doc();
    const stranger = new Awareness(strangerDoc);
    stranger.setLocalState({
      user: { id: 'u-11', name: 'Bob', slot: 1, color: '#111111' },
      cursor: {
        anchor: { type: 'default', clock: 1 },
        head: { type: 'default', clock: 1 },
      },
    });
    const strangerId = stranger.clientID;
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(stranger, [strangerId]), 'unit-test');
    expect(awareness.getStates().has(strangerId)).toBe(true);
  });
});

describe('extension set in Yjs mode', () => {
  function makeEditor(collab: boolean, injected: CollabSession['extensions'] = []): Editor {
    const element = document.createElement('div');
    document.body.appendChild(element);
    const editor = new Editor({
      element,
      extensions: pageEditorExtensions(t, injected, undefined, collab),
    });
    editors.push(editor);
    return editor;
  }

  it('drops the local history when collaboration is on', () => {
    const plain = makeEditor(false);
    expect(plain.extensionManager.extensions.some((e) => e.name === 'undoRedo')).toBe(true);
    const shared = makeEditor(true);
    expect(shared.extensionManager.extensions.some((e) => e.name === 'undoRedo')).toBe(false);
  });

  it('uses the Collaboration extension and answers undo through the Yjs manager', () => {
    const session = collabSession('page-2', { id: 'u-1', name: 'Ann' });
    sessions.push(session);
    const editor = makeEditor(true, session.extensions);
    expect(editor.extensionManager.extensions.some((e) => e.name === 'collaboration')).toBe(true);
    // Collaboration registers its own undo command over the Yjs UndoManager.
    expect(typeof editor.commands.undo).toBe('function');
    expect(editor.can().undo()).toBe(false);
  });
});
