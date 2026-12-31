/**
 * Vault-only editor nodes (card V8, spec 13 §7). Both exist in Markdown
 * files only — the space schema never sees them:
 *
 * - `vaultWikiLink`: an inline atom for `[[target|alias]]` and `![[target]]`.
 *   It renders as a clickable chip or, for image attachments, as the image
 *   itself; clicking routes to the target file. An unresolvable target is
 *   marked but stays exactly where it was in the text.
 * - `vaultRaw`: an atom block holding the source of a construct Moniki
 *   shows as a source block (V2 raw blocks, callouts with titles). The user
 *   can edit the source in place; untouched blocks round-trip byte for
 *   byte because the text equals the parsed node.
 */

import type { Editor } from '@tiptap/core';
import { Node } from '@tiptap/core';
import { VAULT_CONFLICT_BEGIN, parseVaultConflictEndMarker } from '../../shared/vault-markdown';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { NodeView } from '@tiptap/pm/view';

export interface VaultWikiTargetInfo {
  nodeId: string;
  name: string;
  /** Image attachments embed (spec 13 §7). */
  isImage: boolean;
}

/** What the node view asks the page about a target. The page keeps this
 * object current through a stable ref, so tree updates never rebuild the
 * editor. */
export interface VaultWikiContext {
  resolve(target: string): VaultWikiTargetInfo | null;
  open(target: string): void;
  attachmentUrl(nodeId: string): string;
  /** Label for a chip: file name without extension (Obsidian convention). */
  chipLabel(node: VaultWikiTargetInfo): string;
  /** Offers to create the file behind a broken target (card V8b). */
  create?: (target: string) => void;
}

export interface VaultWikiLinkOptions {
  ctx: { current: VaultWikiContext };
}

function targetLabel(ctx: VaultWikiContext, target: string): string {
  const found = ctx.resolve(target);
  return found === null ? target : ctx.chipLabel(found);
}

export const VaultWikiLink = Node.create<VaultWikiLinkOptions>({
  name: 'vaultWikiLink',
  group: 'inline',
  inline: true,
  atom: true,

  addOptions() {
    return {
      ctx: {
        current: {
          resolve: () => null,
          open: () => {},
          attachmentUrl: () => '',
          chipLabel: (n) => n.name,
        },
      },
    };
  },

  addStorage() {
    // repaints of every live chip, run when the vault tree changed — a
    // pure view refresh through a meta transaction, never a document edit
    return { repaints: new Set<() => void>() };
  },

  addProseMirrorPlugins() {
    const storage = this.storage as { repaints: Set<() => void> };
    const key = new PluginKey('vaultWikiRepaint');
    return [
      new Plugin<number>({
        key,
        state: {
          init: () => 0,
          apply: (tr, value) => (tr.getMeta('vaultWikiRepaint') === true ? value + 1 : value),
        },
        view: () => ({
          update: (view, oldState) => {
            if (key.getState(view.state) !== key.getState(oldState)) {
              for (const repaint of storage.repaints) {
                repaint();
              }
            }
          },
        }),
      }),
    ];
  },

  addAttributes() {
    return {
      target: { default: '' },
      alias: { default: null },
      heading: { default: null },
      embed: { default: false },
    };
  },

  parseHTML() {
    return [];
  },

  renderHTML({ node }) {
    const attrs = node.attrs;
    return [
      'span',
      {
        'data-vault-wiki': String(attrs['target'] ?? ''),
        'data-embed': attrs['embed'] === true ? 'true' : 'false',
        class: 'vault-wiki',
      },
      String(attrs['alias'] ?? attrs['target'] ?? ''),
    ];
  },

  addNodeView() {
    const ctx = this.options.ctx;
    const repaints = (this.storage as { repaints: Set<() => void> }).repaints;
    return ({ node, editor }): NodeView => {
      let current = node;

      const dom = document.createElement('span');
      dom.setAttribute('data-vault-wiki', '');

      const paint = (): void => {
        const attrs = current.attrs;
        const target = typeof attrs['target'] === 'string' ? attrs['target'] : '';
        const embed = attrs['embed'] === true;
        const found = ctx.current.resolve(target);
        dom.replaceChildren();
        if (embed && found !== null && found.isImage) {
          dom.className = 'vault-wiki vault-wiki--embed';
          const img = document.createElement('img');
          img.src = ctx.current.attachmentUrl(found.nodeId);
          img.alt = found.name;
          img.className = 'vault-wiki__embed-img';
          dom.append(img);
          return;
        }
        const label =
          typeof attrs['alias'] === 'string' && attrs['alias'] !== ''
            ? attrs['alias']
            : targetLabel(ctx.current, target);
        const heading = typeof attrs['heading'] === 'string' ? attrs['heading'] : null;
        const chip = document.createElement('span');
        chip.className = 'vault-wiki__chip';
        if (embed) {
          chip.classList.add('vault-wiki__chip--embed');
        }
        if (found === null) {
          chip.classList.add('vault-wiki__chip--broken');
          chip.title = BROKEN_HINT.get(editor) ?? '';
        }
        chip.textContent = heading === null ? label : `${label} · ${heading}`;
        dom.append(chip);
      };
      paint();

      dom.addEventListener('click', (event) => {
        const target = current.attrs['target'];
        if (typeof target !== 'string' || target === '') {
          return;
        }
        if (ctx.current.resolve(target) === null) {
          // broken link: clicking offers to create the file (card V8b)
          event.preventDefault();
          event.stopPropagation();
          ctx.current.create?.(target);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        ctx.current.open(target);
      });

      repaints.add(paint);
      return {
        dom,
        ignoreMutation: () => true,
        update: (next) => {
          if (next.type.name !== 'vaultWikiLink') {
            return false;
          }
          current = next;
          paint();
          return true;
        },
        selectNode: () => dom.classList.add('ProseMirror-selectednode'),
        deselectNode: () => dom.classList.remove('ProseMirror-selectednode'),
        destroy: () => {
          repaints.delete(paint);
        },
      };
    };
  },
});

/** Broken-link tooltips are per-language strings; the page registers them
 * per editor right after creation (NodeViews run outside React). */
const BROKEN_HINT = new WeakMap<Editor, string>();

export function setVaultWikiBrokenHint(editor: Editor, text: string): void {
  BROKEN_HINT.set(editor, text);
}

export interface VaultRawBlockOptions {
  /** Translated hint shown above the source. */
  hint: string;
  /** Live of card V9: the conflict markers of the merge render as bars
   * with the page's decision handlers instead of the plain source box.
   * A ref so the extension set stays stable while the page re-renders. */
  conflicts?: {
    current: {
      ownLabel: string;
      foreignLabel: string;
      useMine: string;
      discard: string;
      resolve: (index: number, decision: 'mine' | 'theirs') => void;
    } | null;
  };
}

export const VaultRawBlock = Node.create<VaultRawBlockOptions>({
  name: 'vaultRaw',
  group: 'block',
  atom: true,

  addOptions() {
    return { hint: '', conflicts: undefined };
  },

  addAttributes() {
    return {
      text: { default: '' },
      // the V2 block id: `blockId` belongs to the shared BlockId machinery
      // and this node is deliberately not one of its types.
      srcId: { default: null },
    };
  },

  parseHTML() {
    return [];
  },

  renderHTML({ node }) {
    return [
      'div',
      { 'data-vault-raw': '', class: 'vault-raw' },
      ['pre', { class: 'vault-raw__code' }, String(node.attrs['text'] ?? '')],
    ];
  },

  addNodeView() {
    const hint = this.options.hint;
    const conflicts = this.options.conflicts;
    return ({ node, editor, getPos }): NodeView => {
      let current = node;

      // --- V9 merge markers: a bar with decision buttons, no source box ---
      const markerOf = (value: string): 'begin' | 'end' | null => {
        const trimmed = value.trim();
        if (trimmed === VAULT_CONFLICT_BEGIN) {
          return 'begin';
        }
        if (parseVaultConflictEndMarker(trimmed) !== null) {
          return 'end';
        }
        return null;
      };
      /** 0-based number of the begin marker among this document's blocks */
      const conflictIndex = (pos: number): number => {
        let index = 0;
        editor.state.doc.forEach((child, childPos) => {
          if (childPos >= pos) {
            return false;
          }
          if (
            child.type.name === 'vaultRaw' &&
            markerOf(String(child.attrs['text'] ?? '')) === 'begin'
          ) {
            index += 1;
          }
          return true;
        });
        return index;
      };
      const marker = conflicts !== undefined ? markerOf(String(node.attrs['text'] ?? '')) : null;
      if (marker !== null && conflicts !== undefined) {
        const bar = document.createElement('div');
        bar.className = `vault-conflict-bar vault-conflict-bar--${marker}`;
        const label = document.createElement('span');
        label.className = 'vault-conflict-bar__label';
        bar.appendChild(label);
        const paintBar = (): void => {
          const ui = conflicts.current;
          if (ui === null) {
            return;
          }
          label.textContent = marker === 'begin' ? ui.ownLabel : ui.foreignLabel;
          for (const button of Array.from(bar.querySelectorAll('button'))) {
            button.remove();
          }
          if (marker === 'begin' && editor.isEditable) {
            const mine = document.createElement('button');
            mine.type = 'button';
            mine.className = 'btn btn--icon';
            mine.dataset['testid'] = 'vault-conflict-mine';
            mine.textContent = ui.useMine;
            const drop = document.createElement('button');
            drop.type = 'button';
            drop.className = 'btn btn--icon';
            drop.dataset['testid'] = 'vault-conflict-discard';
            drop.textContent = ui.discard;
            const decide = (decision: 'mine' | 'theirs'): void => {
              const pos = getPos();
              if (typeof pos === 'number') {
                ui.resolve(conflictIndex(pos), decision);
              }
            };
            mine.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              decide('mine');
            });
            drop.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              decide('theirs');
            });
            bar.append(mine, drop);
          }
        };
        paintBar();
        return {
          dom: bar,
          stopEvent: (event) => event.type === 'click' || event.type === 'mousedown',
          ignoreMutation: () => true,
          update: (next) => {
            if (next.type.name !== 'vaultRaw') {
              return false;
            }
            current = next;
            paintBar();
            return true;
          },
          selectNode: () => bar.classList.add('ProseMirror-selectednode'),
          deselectNode: () => bar.classList.remove('ProseMirror-selectednode'),
        };
      }

      const dom = document.createElement('div');
      dom.className = 'vault-raw';
      const hintRow = document.createElement('div');
      hintRow.className = 'vault-raw__hint';
      hintRow.textContent = hint;
      const code = document.createElement('textarea');
      code.className = 'vault-raw__code';
      code.spellcheck = false;
      dom.append(hintRow, code);

      const paintValue = (): void => {
        const text =
          typeof current.attrs['text'] === 'string' ? (current.attrs['text'] as string) : '';
        if (document.activeElement !== code) {
          code.value = text;
        }
        code.rows = Math.min(30, Math.max(2, text.split('\n').length + 1));
        code.readOnly = !editor.isEditable;
      };
      paintValue();

      // keys belong to the textarea, not to ProseMirror
      for (const type of ['keydown', 'keyup', 'input', 'beforeinput']) {
        code.addEventListener(type, (event) => event.stopPropagation());
      }
      code.addEventListener('input', () => {
        if (!editor.isEditable) {
          return;
        }
        const pos = getPos();
        if (typeof pos !== 'number') {
          return;
        }
        editor.view.dispatch(
          editor.view.state.tr.setNodeMarkup(pos, undefined, {
            ...current.attrs,
            text: code.value,
          }),
        );
      });
      code.addEventListener('focus', () => dom.classList.add('is-focused'));
      code.addEventListener('blur', () => {
        dom.classList.remove('is-focused');
        code.value =
          typeof current.attrs['text'] === 'string' ? (current.attrs['text'] as string) : '';
      });

      return {
        dom,
        stopEvent: (event) => event.type !== 'selectionchange',
        ignoreMutation: () => true,
        update: (next) => {
          if (next.type.name !== 'vaultRaw') {
            return false;
          }
          current = next;
          paintValue();
          return true;
        },
        selectNode: () => dom.classList.add('ProseMirror-selectednode'),
        deselectNode: () => dom.classList.remove('ProseMirror-selectednode'),
      };
    };
  },
});
