import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';

/**
 * Shared keyboard and mouse behaviour of the header dropdown menus: the
 * avatar user menu (card U13) and the tenant selector menu (card F2). The
 * caller owns the open state so the shell can close the other menu when one
 * opens — only one of the two is ever open at a time.
 *
 * Behaviour (identical for both menus, WAI-ARIA menu button pattern):
 * ArrowDown/ArrowUp on the trigger opens the menu (ArrowUp at the last
 * item), opening moves focus into the panel, arrows cycle through the
 * items, Home/End jump to the ends, Escape closes and returns focus to the
 * trigger, and a pointer press outside button and panel closes the menu.
 */
export interface MenuActions {
  open: () => void;
  close: () => void;
}

export interface MenuNavigation {
  buttonRef: RefObject<HTMLButtonElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  /** ArrowDown/ArrowUp on the trigger button opens the menu. */
  onButtonKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  /** Arrow/Home/End move focus between the open menu's items. */
  onPanelKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

/** Focusable rows of an open menu, in DOM order (card F2 added the radio rows). */
function menuRows(panel: HTMLDivElement | null): HTMLButtonElement[] {
  return Array.from(
    panel?.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemradio"]') ?? [],
  );
}

export function useMenuNavigation(open: boolean, actions: MenuActions): MenuNavigation {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** Set when ArrowUp opened the menu so focus lands on the last item. */
  const focusLastOnOpen = useRef(false);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  // Opening moves focus into the menu so arrow keys work right away.
  useEffect(() => {
    if (!open) {
      return;
    }
    const rows = menuRows(panelRef.current);
    if (rows.length === 0) {
      return;
    }
    const target = focusLastOnOpen.current ? rows[rows.length - 1] : rows[0];
    focusLastOnOpen.current = false;
    target?.focus();
  }, [open]);

  // A press outside button and panel closes the menu (the button itself is
  // excluded because its click toggles).
  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: Event) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) {
        return;
      }
      actionsRef.current.close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  // Escape closes and returns focus to the trigger. The window listener
  // covers both "focus is in the panel" and "trigger was clicked, focus is
  // still on the button".
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        actionsRef.current.close();
        buttonRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const onButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusLastOnOpen.current = event.key === 'ArrowUp';
      actionsRef.current.open();
    }
  };

  // Arrow keys cycle with wrap; Home/End jump to the first/last row.
  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rows = menuRows(panelRef.current);
    if (rows.length === 0) {
      return;
    }
    const active = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const from = active === -1 ? (event.key === 'ArrowDown' ? -1 : rows.length) : active;
      const next =
        event.key === 'ArrowDown'
          ? rows[(from + 1) % rows.length]
          : rows[(from - 1 + rows.length) % rows.length];
      next?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const target = event.key === 'Home' ? rows[0] : rows[rows.length - 1];
      target?.focus();
    }
  };

  return { buttonRef, panelRef, onButtonKeyDown, onPanelKeyDown };
}
