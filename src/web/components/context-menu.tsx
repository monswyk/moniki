import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

/**
 * Accessible context menu (card 18b). Opened at a pointer position by the
 * node-actions provider; implements the ARIA menu pattern: roving focus
 * through `menuitem`s, ArrowUp/Down between items, ArrowRight opens a
 * submenu, ArrowLeft closes it again, Home/End jump, Escape closes and
 * focus returns to the element that opened the menu. The submenu is the
 * single "New" entry, so at most one submenu is ever open.
 */

export interface MenuLeaf {
  id: string;
  label: string;
  danger?: boolean;
  /** Leading icon (the book row's "+" popover shows the child type icons). */
  icon?: ReactNode;
  onSelect: () => void;
}

export interface MenuSub {
  id: string;
  label: string;
  children: MenuLeaf[];
}

export type MenuEntry = MenuLeaf | MenuSub;

export function isMenuSub(entry: MenuEntry): entry is MenuSub {
  return (entry as MenuSub).children !== undefined;
}

/** Ids of the focusable items in visual order, given the open submenu. */
function visibleKeys(entries: MenuEntry[], openSub: string | null): string[] {
  const keys: string[] = [];
  for (const entry of entries) {
    keys.push(entry.id);
    if (isMenuSub(entry) && entry.id === openSub) {
      for (const child of entry.children) {
        keys.push(child.id);
      }
    }
  }
  return keys;
}

/** The submenu a focusable item belongs to, if it is a child. */
function parentOf(entries: MenuEntry[], key: string): MenuSub | null {
  for (const entry of entries) {
    if (isMenuSub(entry) && entry.children.some((child) => child.id === key)) {
      return entry;
    }
  }
  return null;
}

export function ContextMenu({
  entries,
  x,
  y,
  label,
  opener,
  onClose,
}: {
  entries: MenuEntry[];
  x: number;
  y: number;
  label: string;
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const [openSub, setOpenSub] = useState<string | null>(null);
  // Focus that must land after the next render: a submenu's buttons only
  // mount with the `openSub` state update, so focusing inside the key
  // handler would find no element yet (ARIA APG: ArrowRight puts focus on
  // the first submenu item).
  const pendingFocus = useRef<string | null>(null);
  const keys = visibleKeys(entries, openSub);

  const focusKey = (key: string) => {
    itemRefs.current.get(key)?.focus();
  };

  useEffect(() => {
    const key = pendingFocus.current;
    if (key !== null) {
      pendingFocus.current = null;
      focusKey(key);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSub]);

  // Focus the first item on open; return focus to the opener on close.
  useEffect(() => {
    const first = visibleKeys(entries, null)[0];
    if (first !== undefined) {
      itemRefs.current.get(first)?.focus();
    }
    return () => {
      opener?.focus();
    };
    // Deliberately mount-scoped: entries/opener change only when the menu
    // is torn down and a new one is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the menu inside the viewport (no-op in jsdom, where boxes are 0).
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el !== null && el.offsetWidth > 0) {
      const left = Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8));
      const top = Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8));
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    }
  }, [x, y, openSub]);

  // Any pointer press outside closes the menu — except on the opener, whose
  // own click handler toggles (otherwise a press on a toggle button closes
  // here and the click right after opens it again).
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        if (opener !== null && opener.contains(event.target as Node)) {
          return;
        }
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [onClose, opener]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const focused = document.activeElement;
    const current = focused instanceof HTMLElement ? (focused.dataset.menuKey ?? '') : '';
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      onClose();
      return;
    }
    const at = current === '' ? -1 : keys.indexOf(current);
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const next = keys[Math.min(at + 1, keys.length - 1)];
        if (next !== undefined) {
          focusKey(next);
        }
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const next = keys[Math.max(at - 1, 0)];
        if (next !== undefined) {
          focusKey(next);
        }
        break;
      }
      case 'Home': {
        event.preventDefault();
        const first = keys[0];
        if (first !== undefined) {
          focusKey(first);
        }
        break;
      }
      case 'End': {
        event.preventDefault();
        const last = keys[keys.length - 1];
        if (last !== undefined) {
          focusKey(last);
        }
        break;
      }
      case 'ArrowRight': {
        const entry = entries.find((candidate) => candidate.id === current);
        if (entry !== undefined && isMenuSub(entry) && openSub !== entry.id) {
          event.preventDefault();
          const first = entry.children[0];
          if (first !== undefined) {
            pendingFocus.current = first.id;
          }
          setOpenSub(entry.id);
        }
        break;
      }
      case 'ArrowLeft': {
        const parent = parentOf(entries, current);
        if (parent !== null) {
          event.preventDefault();
          setOpenSub(null);
          focusKey(parent.id);
        }
        break;
      }
      default:
        break;
    }
  };

  const register = (key: string) => (el: HTMLButtonElement | null) => {
    if (el === null) {
      itemRefs.current.delete(key);
    } else {
      itemRefs.current.set(key, el);
    }
  };

  const renderItem = (entry: MenuLeaf, nested: boolean) => (
    <button
      key={entry.id}
      type="button"
      role="menuitem"
      data-menu-key={entry.id}
      ref={register(entry.id)}
      className={`context-menu__item${nested ? ' context-menu__item--nested' : ''}${
        entry.danger === true ? ' context-menu__item--danger' : ''
      }${entry.icon !== undefined ? ' context-menu__item--icon' : ''}`}
      onClick={entry.onSelect}
    >
      {entry.icon !== undefined && (
        <span className="context-menu__icon" aria-hidden="true">
          {entry.icon}
        </span>
      )}
      {entry.label}
    </button>
  );

  return (
    <div
      className="context-menu"
      role="menu"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      ref={rootRef}
      style={{ left: `${x}px`, top: `${y}px` }}
    >
      {entries.map((entry) => {
        if (!isMenuSub(entry)) {
          return renderItem(entry, false);
        }
        const expanded = openSub === entry.id;
        return (
          <div key={entry.id} className="context-menu__group">
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={expanded}
              data-menu-key={entry.id}
              ref={register(entry.id)}
              className="context-menu__item"
              onClick={() => setOpenSub(expanded ? null : entry.id)}
            >
              {entry.label}
            </button>
            {expanded && (
              <div className="context-menu context-menu--sub" role="menu">
                {entry.children.map((child) => renderItem(child, true))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
