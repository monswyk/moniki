import { useTranslation } from 'react-i18next';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Link, useNavigate } from 'react-router';
import { Footer } from './Footer';
import { IconHelp, IconMoon, IconPanelExpand, IconSearch } from './icons';
import { TenantMenu } from './TenantMenu';
import { useMenuNavigation } from './menu-nav';
import { Wordmark } from './Wordmark';
import { useLogout, type TenantSummary } from '../auth';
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

/**
 * Collapse toggle of the left tree (card H1, spec 10 §11). AppLayout owns
 * the collapsed state and the narrow-screen drawer; NavTree renders the
 * collapse icon in the tree's header row and reaches the behaviour through
 * this context — the same `toggleLeft` the header button used to call. The
 * value is `null` outside AppLayout, so a tree rendered on its own (unit
 * tests, future standalone hosts) simply omits the icon.
 */
const SidebarToggleContext = createContext<(() => void) | null>(null);

export function useSidebarToggle(): (() => void) | null {
  return useContext(SidebarToggleContext);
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
  pageHeader?: ReactNode;
  rightSidebar?: ReactNode;
  /** Extra class on the right aside, e.g. `app-rightbar--versions` for the
   * history panel (screen-specific widths, versions.css). */
  rightSidebarClassName?: string;
  sidebar?: ReactNode;
  tenantKey: string;
  tenantName: string;
  /** Every tenant the user may enter (card F2); drives the dropdown rows. */
  tenants: TenantSummary[];
  userName: string;
}

/**
 * Three-column application shell in the approved visual (docs/spec/design
 * README §Layout, Overview.dc.html + Page.dc.html headers): 56 px top bar
 * with wordmark link, tenant switcher, search field (⌘K focuses it), theme
 * toggle and an avatar initials button that opens the user menu (card U13:
 * Settings and Sign out); left navigation column (272 px default,
 * resizable 220–480 px, persisted), full-width content column (card B2,
 * spec 10 §8), 260 px right
 * info column that wraps below the content under 1024 px, drawer tree under
 * 768 px, and the version footer.
 */
export function AppLayout({
  children,
  breadcrumbs,
  pageHeader,
  rightSidebar,
  rightSidebarClassName,
  sidebar,
  tenantKey,
  tenantName,
  tenants,
  userName,
}: AppLayoutProps) {
  const { t } = useTranslation();
  const { toggleTheme } = useTheme();
  const logout = useLogout();
  const navigate = useNavigate();
  const isNarrow = useMediaQuery(NARROW_QUERY);

  const [leftCollapsed, setLeftCollapsed] = useState(() => readFlag(STORAGE_KEYS.leftCollapsed));
  const [rightCollapsed, setRightCollapsed] = useState(() => readFlag(STORAGE_KEYS.rightCollapsed));
  const [sidebarWidth, setSidebarWidth] = useState(readStoredWidth);
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false);
  /** Which header menu is open (card F2): only one of the two at a time. */
  const [openMenu, setOpenMenu] = useState<'user' | 'tenant' | null>(null);
  const [dragging, setDragging] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const userMenu = useMenuNavigation(openMenu === 'user', {
    open: () => setOpenMenu('user'),
    close: () => setOpenMenu(null),
  });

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

  // Escape closes the navigation drawer (the header menus close themselves
  // through useMenuNavigation, which also returns focus to the trigger).
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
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

  /** Menu action: leave the menu open state behind and navigate. */
  const openSettings = () => {
    setOpenMenu(null);
    navigate('/settings');
  };

  // Help (card E4): bundled user guide, reachable by every signed-in user.
  const openHelp = () => {
    setOpenMenu(null);
    navigate('/help');
  };

  const signOut = () => {
    setOpenMenu(null);
    logout.mutate();
  };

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
  // Card H1 (spec 10 §11): the rail at the left edge replaces the old header
  // button — while the tree is collapsed (wide) or the drawer is closed
  // (narrow) it is the way back to the tree.
  const showLeftRail = isNarrow ? !leftDrawerOpen : leftCollapsed;
  const avatarInitials = initialsOf(userName);

  return (
    <SidebarToggleContext.Provider value={toggleLeft}>
      <div
        className={shellClass}
        style={{ '--layout-left-width': `${sidebarWidth}px` } as CSSProperties}
      >
        <header className="app-topbar">
          {/* Card H1 (spec 10 §11): no navigation toggle here any more — the
              wordmark starts the header at the left edge; collapse and expand
              live at the tree itself. */}
          <Link to={`/t/${tenantKey}`} className="app-topbar__home">
            <Wordmark size="header" />
          </Link>
          {/* Page screen of 27.12.2026 (card F2): wordmark on the left, then
              right-aligned search (320 px), tenant selector, theme toggle,
              avatar; the right-panel toggle stays where spec 10 §10 keeps it. */}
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
            <TenantMenu
              tenants={tenants}
              currentKey={tenantKey}
              open={openMenu === 'tenant'}
              onOpen={() => setOpenMenu('tenant')}
              onClose={() => setOpenMenu(null)}
            />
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
            <div className="user-menu">
              <button
                ref={userMenu.buttonRef}
                type="button"
                className="app-topbar__avatar"
                aria-label={userName}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'user'}
                onClick={() => setOpenMenu(openMenu === 'user' ? null : 'user')}
                onKeyDown={userMenu.onButtonKeyDown}
              >
                {avatarInitials}
              </button>
              {openMenu === 'user' && (
                <div
                  ref={userMenu.panelRef}
                  className="user-menu__panel"
                  role="menu"
                  onKeyDown={userMenu.onPanelKeyDown}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="user-menu__item"
                    onClick={openSettings}
                  >
                    {t('settings:title')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="user-menu__item"
                    onClick={openHelp}
                  >
                    <span className="user-menu__icon" aria-hidden="true">
                      <IconHelp />
                    </span>
                    {t('help:nav')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="user-menu__item"
                    onClick={signOut}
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
          {showLeftRail && (
            <button
              type="button"
              className="app-left-rail"
              aria-label={t('common:expandTree')}
              title={t('common:expandTree')}
              onClick={toggleLeft}
            >
              <IconPanelExpand />
            </button>
          )}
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
            <div className="app-content">{children}</div>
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
    </SidebarToggleContext.Provider>
  );
}
