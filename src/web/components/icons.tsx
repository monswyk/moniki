import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import type { NodeType } from '../api/types';

/**
 * Inline SVG icons (card 17: no icon font). They inherit `currentColor` and
 * stay purely decorative — the row label carries the meaning, so every icon
 * is aria-hidden.
 */

interface SvgProps {
  children: ReactNode;
}

function Svg({ children }: SvgProps) {
  return (
    <svg
      className="icon"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function IconSpace() {
  return (
    <Svg>
      <path d="M3 21h18" />
      <path d="M5 21V7l7-4 7 4v14" />
      <path d="M9 21v-6h6v6" />
    </Svg>
  );
}

export function IconProject() {
  return (
    <Svg>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </Svg>
  );
}

export function IconBook() {
  return (
    <Svg>
      <path d="M4 4.5A2.5 2.5 0 0 1 6.5 2H20v17H6.5A2.5 2.5 0 0 0 4 21.5z" />
      <path d="M4 21.5A2.5 2.5 0 0 1 6.5 19H20" />
    </Svg>
  );
}

export function IconChapter() {
  return (
    <Svg>
      <path d="M7 3h11v18H7z" />
      <path d="M7 3v18" />
      <path d="M10 8h5" />
      <path d="M10 12h5" />
    </Svg>
  );
}

export function IconPage() {
  return (
    <Svg>
      <path d="M6 2h9l4 4v16H6z" />
      <path d="M14 2v5h5" />
    </Svg>
  );
}

export function IconChevron() {
  return (
    <Svg>
      <path d="M9 6l6 6-6 6" />
    </Svg>
  );
}

/** Down chevron for the header tenant switcher (Overview.dc.html top bar). */
export function IconChevronDown() {
  return (
    <Svg>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  );
}

/** Card H1 (spec 10 §11): collapse the left tree — panel outline with its
 * divider on the left and a left-pointing chevron in the panel body. */
export function IconPanelCollapse() {
  return (
    <Svg>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
      <path d="m16 9.5-2.5 2.5 2.5 2.5" />
    </Svg>
  );
}

/** Card H1 (spec 10 §11): expand the collapsed tree again — same panel with
 * a right-pointing chevron. */
export function IconPanelExpand() {
  return (
    <Svg>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
      <path d="m13 9.5 2.5 2.5-2.5 2.5" />
    </Svg>
  );
}

/** Magnifier for the header search field (Page.dc.html / Overview.dc.html). */
export function IconSearch() {
  return (
    <Svg>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Svg>
  );
}

export function IconPlus() {
  return (
    <Svg>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </Svg>
  );
}

/** Check mark for the login brand panel bullets (Login.dc.html, 18 px). */
export function IconCheck() {
  return (
    <svg
      className="icon"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

/** Horizontal ellipsis for the row/tile "more actions" button (card 18b). */
export function IconMore() {
  return (
    <Svg>
      <circle cx="5" cy="12" r="1.2" />
      <circle cx="12" cy="12" r="1.2" />
      <circle cx="19" cy="12" r="1.2" />
    </Svg>
  );
}

export function IconTiles() {
  return (
    <Svg>
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <rect x="14" y="14" width="7" height="7" rx="1" />
    </Svg>
  );
}

export function IconMoon() {
  return (
    <Svg>
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
    </Svg>
  );
}

/** Help (card E4): circle with question mark, same stroke idiom. */
export function IconHelp() {
  return (
    <Svg>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.4 9.2a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.4-2.6 3.9" />
      <path d="M12 17.2h.01" />
    </Svg>
  );
}

export function IconList() {
  return (
    <Svg>
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
    </Svg>
  );
}

// --- Vault area icons (card V7, paths taken from VaultDoc.dc.html) ---------

/** Vault dial: the vault root row icon. */
export function IconVault() {
  return (
    <Svg>
      <path d="M4 4h16v16H4zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 9V7M12 17v-2M9 12H7M17 12h-2" />
    </Svg>
  );
}

/** Folder outline: vault folder rows. */
export function IconVaultFolder() {
  return (
    <Svg>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </Svg>
  );
}

/** Dog-eared page: vault file and attachment rows. */
export function IconVaultFile() {
  return (
    <Svg>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5" />
    </Svg>
  );
}

/** Small closed padlock: protected folder badge (spec 13 §6). */
export function IconLock() {
  return (
    <Svg>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </Svg>
  );
}

/** Vault row icons keyed by node kind. */
export function VaultNodeIcon({ kind }: { kind: 'folder' | 'file' | 'attachment' }) {
  return kind === 'folder' ? <IconVaultFolder /> : <IconVaultFile />;
}

export function TypeIcon({ type }: { type: NodeType }) {
  switch (type) {
    case 'space':
      return <IconSpace />;
    case 'project':
      return <IconProject />;
    case 'book':
      return <IconBook />;
    case 'chapter':
      return <IconChapter />;
    case 'page':
      return <IconPage />;
  }
}

/** Translated type names — literal `t` calls so the i18n gate sees them. */
export function typeLabel(t: TFunction, type: NodeType): string {
  switch (type) {
    case 'space':
      return t('tree:typeSpace');
    case 'project':
      return t('tree:typeProject');
    case 'book':
      return t('tree:typeBook');
    case 'chapter':
      return t('tree:typeChapter');
    case 'page':
      return t('tree:typePage');
  }
}
