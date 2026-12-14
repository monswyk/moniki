/**
 * localStorage access wrapped in try/catch (card 16): private browsing modes
 * and embedded WebViews can throw on every storage call, and layout state is
 * nice-to-have — never worth crashing the app.
 */

export const STORAGE_KEYS = {
  theme: 'moniki:theme',
  leftCollapsed: 'moniki:layout:left-collapsed',
  leftWidth: 'moniki:layout:left-width',
  rightCollapsed: 'moniki:layout:right-collapsed',
  treeExpanded: 'moniki:tree:expanded',
  viewMode: 'moniki:overview:view-mode',
} as const;

export function readItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeItem(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (blocked cookies, quota) — the setting is just not remembered.
  }
}
