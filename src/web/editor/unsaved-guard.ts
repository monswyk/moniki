import { useEffect, useRef } from 'react';

/**
 * Unsaved-changes protection (card 20): while `active`, leaving the page
 * asks first. Two paths are covered — closing/reloading the tab via
 * `beforeunload`, and in-app navigation via a document-level capture-click
 * listener on same-origin links. (React Router's `useBlocker` needs a data
 * router; the app runs declaratively, and the collaboration cards (23–24)
 * replace the local editing state wholesale, so the click guard is the
 * deliberate minimal solution. The browser "back" button cannot be
 * intercepted without a data router and is covered by `beforeunload` on a
 * real reload/navigation away from the SPA.)
 */
export function useUnsavedChangesGuard(active: boolean, onBlocked: (href: string) => void): void {
  const blockedRef = useRef(onBlocked);
  blockedRef.current = onBlocked;

  useEffect(() => {
    if (!active) {
      return;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
    };
    const onClick = (event: MouseEvent): void => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const anchor = target.closest('a');
      if (anchor === null || anchor.target === '_blank' || anchor.hasAttribute('download')) {
        return;
      }
      const href = anchor.getAttribute('href');
      if (href === null || href === '' || href.startsWith('#')) {
        return;
      }
      let url: URL;
      try {
        url = new URL(href, window.location.href);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) {
        return;
      }
      if (url.pathname === window.location.pathname && url.search === window.location.search) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      blockedRef.current(href);
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [active]);
}
