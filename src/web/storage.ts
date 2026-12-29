/**
 * localStorage access wrapped in try/catch (card 16): private browsing modes
 * and embedded WebViews can throw on every storage call, and layout state is
 * nice-to-have — never worth crashing the app.
 */

export const STORAGE_KEYS = {
  theme: 'moniki.theme',
  leftCollapsed: 'moniki:layout:left-collapsed',
  leftWidth: 'moniki:layout:left-width',
  rightCollapsed: 'moniki:layout:right-collapsed',
  // Spec 10 §1: expand state of the whole-structure tree. Fresh key — the
  // retired 'moniki:tree:expanded' stored the per-section re-rooted state.
  treeExpanded: 'moniki:nav-tree:expanded',
  // Card V7: collapse state of the two tree areas ("Spaces" / "Vaults").
  // Separate keys — two components own them, one shared JSON object would
  // let each write clobber the other's flag.
  treeAreaSpaces: 'moniki:nav-tree:area-spaces',
  treeAreaVaults: 'moniki:nav-tree:area-vaults',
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
