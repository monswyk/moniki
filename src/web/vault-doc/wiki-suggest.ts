/**
 * Wiki link suggestion (card V8b): typing `[[` in the vault editor opens a
 * completion list over the vault's files and attachments — name and path per
 * row, keyboard (up/down, Enter/Tab, Escape) and mouse. Picking a row removes
 * the typed `[[` again and inserts a `vaultWikiLink` holding the shortest
 * spelling that resolves back to the file (spec 13 §7); a leading `!` turns
 * the completion into an embed (`![[name]]`).
 *
 * The typed query never enters the document — `handleTextInput` swallows it
 * while the popup is open, so abandoning with Escape leaves the text exactly
 * as it was before the `[[`.
 */

import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

import type { VaultNodeRow } from '../api/vaults';
import { shortestWrittenTarget } from './mapping';

export interface VaultWikiSuggestOptions {
  /** The vault tree, kept current by the page. */
  nodesRef: { current: VaultNodeRow[] };
}

const MAX_ROWS = 12;

interface SuggestCandidate {
  row: VaultNodeRow;
  score: number;
}

/** Name prefix beats name substring beats path substring; shortest first
 * inside each bucket (the completion writes the shortest unique form). */
function candidates(query: string, nodes: VaultNodeRow[]): SuggestCandidate[] {
  const q = query.trim().toLowerCase();
  const out: SuggestCandidate[] = [];
  for (const row of nodes) {
    if (row.kind === 'folder') {
      continue;
    }
    const name = row.name.toLowerCase();
    const path = row.path.toLowerCase();
    if (q === '') {
      out.push({ row, score: 0 });
      continue;
    }
    if (name.startsWith(q) || name.replace(/\.md$/, '').startsWith(q)) {
      out.push({ row, score: 0 });
    } else if (name.includes(q)) {
      out.push({ row, score: 1 });
    } else if (path.includes(q)) {
      out.push({ row, score: 2 });
    }
  }
  out.sort((a, b) => a.score - b.score || a.row.path.length - b.row.path.length);
  return out.slice(0, MAX_ROWS);
}

function buildSuggestPlugin(editor: Editor, nodesRef: { current: VaultNodeRow[] }): Plugin {
  let open = false;
  let query = '';
  let embed = false;
  /** caret position right behind the typed `[` when the popup opened */
  let openPos = -1;
  let selected = 0;
  let rows: SuggestCandidate[] = [];

  const popup = document.createElement('div');
  popup.className = 'vault-suggest';
  popup.setAttribute('role', 'listbox');
  popup.hidden = true;

  function view(): import('@tiptap/pm/view').EditorView {
    return editor.view;
  }

  function close(): void {
    open = false;
    query = '';
    openPos = -1;
    popup.hidden = true;
    if (popup.parentElement !== null) {
      popup.remove();
    }
  }

  function place(): void {
    const coords = view().coordsAtPos(Math.max(openPos, 1));
    if (document.body !== null) {
      document.body.append(popup);
    }
    popup.hidden = false;
    popup.style.position = 'fixed';
    popup.style.left = `${Math.max(8, coords.left)}px`;
    const height = popup.offsetHeight;
    const flip = coords.bottom + height + 8 > window.innerHeight;
    popup.style.top = flip ? `${Math.max(8, coords.top - height - 4)}px` : `${coords.bottom + 4}px`;
  }

  function render(): void {
    rows = candidates(query, nodesRef.current);
    if (selected >= rows.length) {
      selected = Math.max(0, rows.length - 1);
    }
    popup.replaceChildren();
    rows.forEach((candidate, index) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'vault-suggest__row';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', index === selected ? 'true' : 'false');
      if (index === selected) {
        item.classList.add('is-selected');
      }
      const name = document.createElement('span');
      name.className = 'vault-suggest__name';
      name.textContent = candidate.row.name.replace(/\.md$/i, '');
      const path = document.createElement('span');
      path.className = 'vault-suggest__path';
      const dir = candidate.row.path.includes('/')
        ? candidate.row.path.slice(0, candidate.row.path.lastIndexOf('/'))
        : '';
      path.textContent = dir;
      item.append(name, path);
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        commit(candidate.row);
      });
      item.addEventListener('mouseenter', () => {
        selected = index;
        popup
          .querySelectorAll('.vault-suggest__row')
          .forEach((row, i) => row.classList.toggle('is-selected', i === index));
      });
      popup.append(item);
    });
    if (rows.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'vault-suggest__empty';
      hint.textContent = query;
      popup.append(hint);
    }
    place();
  }

  function start(caret: number, isEmbed: boolean, initialQuery = ''): void {
    open = true;
    embed = isEmbed;
    query = initialQuery;
    selected = 0;
    openPos = caret;
    render();
  }

  function commit(candidate: VaultNodeRow): void {
    const schema = editor.schema;
    const nodeType = schema.nodes['vaultWikiLink'];
    if (nodeType === undefined) {
      close();
      return;
    }
    const target = shortestWrittenTarget(candidate, nodesRef.current);
    const node = nodeType.create({
      target,
      alias: null,
      heading: null,
      embed,
    });
    // drop every bracket pair member (and the `!`) that is already in the text
    let from = openPos;
    const doc = view().state.doc;
    for (let taken = 0; taken < 2; taken += 1) {
      if (from > 0 && doc.textBetween(from - 1, from, '\uFFFC') === '[') {
        from -= 1;
      }
    }
    if (embed && from > 0 && doc.textBetween(from - 1, from, '\uFFFC') === '!') {
      from -= 1;
    }
    const tr = view().state.tr.delete(from, openPos).insert(from, node);
    tr.setMeta('vaultWikiSuggest', true);
    view().dispatch(tr);
    editor.commands.setTextSelection(from + node.nodeSize);
    close();
  }

  return new Plugin({
    key: new PluginKey('vaultWikiSuggest'),
    props: {
      handleTextInput: (pluginView, from, to, text) => {
        if (!editor.isEditable) {
          return false;
        }
        if (!open) {
          if (from !== to) {
            return false;
          }
          if (text === '[' && pluginView.state.doc.textBetween(from - 1, from, '\uFFFC') === '[') {
            const before2 =
              from >= 2 ? pluginView.state.doc.textBetween(from - 2, from - 1, '\uFFFC') : '';
            // the first `[` stays in the text for a moment; commit/escape
            // remove the pair again, so hiding them is never visible
            start(from, before2 === '!');
            return true;
          }
          // a batch insert (IME, autocomplete, scripted typing) can carry the
          // whole `[[query` in one call — split it so the pair never lands in
          // the document
          const batch = /\[\[([^\[\]]*)$/.exec(text);
          if (batch !== null) {
            const head = text.slice(0, batch.index);
            const before = pluginView.state.doc.textBetween(Math.max(0, from - 1), from, '\uFFFC');
            const embedMarker = head.endsWith('!') || before === '!';
            const caret = from + head.length;
            if (head.length > 0 || batch.index > 0) {
              const tr = view().state.tr.insertText(head, from, to);
              tr.setMeta('vaultWikiSuggest', true);
              view().dispatch(tr);
            }
            start(caret, embedMarker, batch[1] ?? '');
            return true;
          }
          return false;
        }
        query += text;
        selected = 0;
        render();
        return true;
      },
      handleKeyDown: (pluginView, event) => {
        if (!open) {
          return false;
        }
        if (event.key === 'ArrowDown') {
          selected = rows.length === 0 ? 0 : (selected + 1) % rows.length;
          render();
          return true;
        }
        if (event.key === 'ArrowUp') {
          selected = rows.length === 0 ? 0 : (selected - 1 + rows.length) % rows.length;
          render();
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          if (rows.length === 0) {
            close();
            return false;
          }
          commit(rows[selected]!.row);
          return true;
        }
        if (event.key === 'Escape') {
          close();
          return true;
        }
        if (event.key === 'Backspace') {
          if (query === '') {
            close();
            return false; // the default removes the first `[`
          }
          query = query.slice(0, -1);
          selected = 0;
          render();
          return true;
        }
        if (event.key === ' ' && query.trim() !== '') {
          // spaces belong to file names — keep collecting
          query += ' ';
          render();
          return true;
        }
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          // a printable character is about to be reported through the input
          // pipeline (handleTextInput) which keeps collecting the query —
          // the keydown itself is not a reason to abandon the popup
          return false;
        }
        close(); // any other key leaves the completion; typing continues
        void pluginView;
        return false;
      },
    },
    view: () => ({
      update: (pluginView) => {
        if (!open) {
          return;
        }
        // typing keeps the popup; a click elsewhere, an undo or a reload
        // moves the caret away from the completion position — then it is gone
        if (
          pluginView.state.doc.content.size < openPos ||
          (!pluginView.composing && pluginView.state.selection.from !== openPos)
        ) {
          close();
        }
      },
      destroy: () => {
        close();
      },
    }),
  });
}

export function VaultWikiSuggest(options: VaultWikiSuggestOptions): Extension {
  return Extension.create({
    name: 'vaultWikiSuggest',
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [buildSuggestPlugin(editor, options.nodesRef)];
    },
  });
}
