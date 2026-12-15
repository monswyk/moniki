import { useTranslation } from 'react-i18next';
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Link } from 'react-router';
import { Footer } from './Footer';
import { IconChevronDown, IconMoon, IconSearch } from './icons';
import { Wordmark } from './Wordmark';
import { useLogout } from '../auth';
import { useTheme } from '../theme';
import { readItem, STORAGE_KEYS, writeItem } from '../storage';

/**
 * Breakpoints from docs/spec/design/README.md §Layout (card U4): below
 * 1024 px the right sidebar wraps below the content (CSS media query in
 * layout.css), below 768 px the navigation tree becomes a drawer (this JS
 * matchMedia state).
 */
export const NARROW_QUERY = '(max-width: 767px)';
export const MIN_SIDEBAR_WIDTH = 220;
export const MAX_SIDEBAR_WIDTH = 480;
/** Design width of the navigation column (README §Layout: 272 px). */
const DEFAULT_SIDEBAR_WIDTH = 272;
const KEYBOARD_RESIZE_STEP = 16;

export function clampSidebarWidth(value: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(value)));
}

function readStoredWidth(): number {
  const raw = Number.parseInt(readItem(STORAGE_KEYS.leftWidth) ?? '', 10);
  return Number.isNaN(raw) ? DEFAULT_SIDEBAR_WIDTH : clampSidebarWidth(raw);
}

function readFlag(key: string): boolean {
  return readItem(key) === '1';
}

/** Reactive `window.matchMedia` state used for the narrow layout switch. */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    setMatches(list.matches);
    const listener = (event: MediaQueryListEvent) => setMatches(event.matches);
    list.addEventListener('change', listener);
    return () => list.removeEventListener('change', listener);
  }, [query]);
  return matches;
}

/**
 * Initials for the avatar chip (screens show "TS" for Torsten Schubert):
 * first letters of the first two words, or of a single word.
 */
export function initialsOf(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) {
    return '';
  }
  const first = words[0] ?? '';
  const second = words.length > 1 ? (words[1] ?? '') : first;
  const letters = first.charAt(0) + (words.length > 1 ? second.charAt(0) : first.charAt(1));
  return letters.toUpperCase();
}

export interface AppLayoutProps {
  children: ReactNode;
  breadcrumbs?: ReactNode;
  fullWidth?: boolean;
  pageHeader?: ReactNode;
  rightSidebar?: ReactNode;
  /** Extra class on the right aside, e.g. `app-rightbar--versions` for the
   * history panel (screen-specific widths, versions.css). */
  rightSidebarClassName?: string;
  sidebar?: ReactNode;
  tenantKey: string;
  tenantName: string;
  userName: string;
}

/**
 * Three-column application shell in the approved visual (docs/spec/design
 * README §Layout, Overview.dc.html + Page.dc.html headers): 56 px top bar
 * with wordmark link, tenant switcher, search field (⌘K focuses it), theme
 * toggle and avatar initials; left navigation column (272 px default,
 * resizable 220–480 px, persisted), centered reading column, 260 px right
 * info column that wraps below the content under 1024 px, drawer tree under
 * 768 px, and the version footer.
 */
export function AppLayout({
  children,
  breadcrumbs,
  fullWidth = false,
  pageHeader,
  rightSidebar,
  rightSidebarClassName,
  sidebar,
  tenantKey,
  tenantName,
  userName,
}: AppLayoutProps) {
  const { t } = useTranslation();
  const { toggleTheme } = useTheme();
  const logout = useLogout();
  const isNarrow = useMediaQuery(NARROW_QUERY);

  const [leftCollapsed, setLeftCollapsed] = useState(() => readFlag(STORAGE_KEYS.leftCollapsed));
  const [rightCollapsed, setRightCollapsed] = useState(() => readFlag(STORAGE_KEYS.rightCollapsed));
  const [sidebarWidth, setSidebarWidth] = useState(readStoredWidth);
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    writeItem(STORAGE_KEYS.leftCollapsed, leftCollapsed ? '1' : '0');
  }, [leftCollapsed]);
  useEffect(() => {
    writeItem(STORAGE_KEYS.rightCollapsed, rightCollapsed ? '1' : '0');
  }, [rightCollapsed]);
  useEffect(() => {
    writeItem(STORAGE_KEYS.leftWidth, String(sidebarWidth));
  }, [sidebarWidth]);

  // Pointer drag: track moves on window so the gesture survives the cursor
  // leaving the thin resizer; release ends the drag.
  useEffect(() => {
    if (!dragging) {
      return;
    }
    const onMove = (event: PointerEvent) => {
      const left = bodyRef.current?.getBoundingClientRect().left ?? 0;
      setSidebarWidth(clampSidebarWidth(event.clientX - left));
    };
    const onUp = () => setDragging(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragging]);

  // Escape closes the menu and the drawer.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        setLeftDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // The kbd hint in the search field promises ⌘K/Ctrl+K focus (screens).
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Clicking outside the user menu closes it.
  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    const onPointerDown = (event: Event) => {
      if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [menuOpen]);

  const onResizerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? -KEYBOARD_RESIZE_STEP : KEYBOARD_RESIZE_STEP;
      setSidebarWidth((width) => clampSidebarWidth(width + delta));
    }
  };

  const toggleLeft = () => {
    if (isNarrow) {
      setLeftDrawerOpen((open) => !open);
    } else {
      setLeftCollapsed((collapsed) => !collapsed);
    }
  };
  // The right column never becomes a drawer (it wraps below instead), so
  // its header button always toggles the collapsed state.
  const toggleRight = () => setRightCollapsed((collapsed) => !collapsed);

  const shellClass = [
    'app-shell',
    isNarrow ? 'is-narrow' : '',
    !isNarrow && leftCollapsed ? 'is-left-collapsed' : '',
    rightCollapsed ? 'is-right-collapsed' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const leftOpen = !isNarrow || leftDrawerOpen;
  const sidebarClass = `app-sidebar${isNarrow ? ' is-drawer' : ''}${leftOpen ? ' is-open' : ''}`;
  const drawerOpen = isNarrow && leftDrawerOpen;
  const avatarInitials = initialsOf(userName);
  const tenantInitial = tenantName.trim().charAt(0).toUpperCase();

  return (
    <div
      className={shellClass}
      style={{ '--layout-left-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <header className="app-topbar">
        <button
          type="button"
          className="app-topbar__icon"
          aria-label={t('common:navToggle')}
          aria-expanded={isNarrow ? leftDrawerOpen : !leftCollapsed}
          onClick={toggleLeft}
        >
          ☰
        </button>
        <Link to={`/t/${tenantKey}`} className="app-topbar__home">
          <Wordmark size="header" />
        </Link>
        <Link to="/select-tenant" className="tenant-switch">
          <span className="tenant-switch__initials" aria-hidden="true">
            {tenantInitial}
          </span>
          <span className="app-topbar__brand">{tenantName}</span>
          <IconChevronDown />
        </Link>
        <label className="topbar-search">
          <IconSearch />
          <input
            ref={searchRef}
            type="search"
            aria-label={t('common:search')}
            placeholder={t('common:searchPlaceholder', { tenant: tenantName })}
          />
          <kbd>⌘K</kbd>
        </label>
        <div className="app-topbar__group">
          {rightSidebar !== undefined && (
            <button
              type="button"
              className="app-topbar__icon"
              aria-label={t('common:rightPanelToggle')}
              aria-expanded={!rightCollapsed}
              onClick={toggleRight}
            >
              ⇥
            </button>
          )}
          <button
            type="button"
            className="app-topbar__icon"
            aria-label={t('common:themeToggle')}
            onClick={toggleTheme}
          >
            <IconMoon />
          </button>
          <div className="user-menu" ref={menuRef}>
            <button
              type="button"
              className="app-topbar__avatar"
              aria-label={userName}
              aria-haspopup="true"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              {avatarInitials}
            </button>
            {menuOpen && (
              <div className="user-menu__panel">
                <button
                  type="button"
                  className="user-menu__logout"
                  onClick={() => logout.mutate()}
                  disabled={logout.isPending}
                >
                  {t('common:logout')}
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="app-body" ref={bodyRef}>
        <nav
          className={sidebarClass}
          aria-label={t('common:navLabel')}
          inert={isNarrow && !leftDrawerOpen}
        >
          {isNarrow && (
            <button
              type="button"
              className="app-drawer__close"
              aria-label={t('common:closePanel')}
              onClick={() => setLeftDrawerOpen(false)}
            >
              ✕
            </button>
          )}
          {sidebar}
        </nav>
        {!isNarrow && !leftCollapsed && (
          <div
            className="app-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('common:resizeSidebar')}
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={MAX_SIDEBAR_WIDTH}
            aria-valuenow={sidebarWidth}
            tabIndex={0}
            onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
              event.preventDefault();
              setDragging(true);
            }}
            onKeyDown={onResizerKeyDown}
          />
        )}
        <main className="app-main">
          {breadcrumbs !== undefined && (
            <nav className="app-breadcrumbs" aria-label={t('common:breadcrumbs')}>
              {breadcrumbs}
            </nav>
          )}
          {pageHeader !== undefined && <div className="app-page-header">{pageHeader}</div>}
          <div className={`app-content${fullWidth ? ' is-full-width' : ''}`}>{children}</div>
        </main>
        {rightSidebar !== undefined && (
          <aside
            className={`app-rightbar${rightSidebarClassName !== undefined ? ` ${rightSidebarClassName}` : ''}`}
            aria-label={t('common:sidePanelLabel')}
          >
            {rightSidebar}
          </aside>
        )}
        {drawerOpen && (
          <button
            type="button"
            className="app-scrim"
            aria-label={t('common:closePanel')}
            onClick={() => setLeftDrawerOpen(false)}
          />
        )}
      </div>

      <div className="app-footer">
        <Footer />
      </div>
    </div>
  );
}
