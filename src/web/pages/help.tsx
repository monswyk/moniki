import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useSearchParams } from 'react-router';
import { useAuthMe } from '../auth';
import { PageContent } from '../components/PageContent';
import { IconMoon, IconSearch } from '../components/icons';
import { Wordmark } from '../components/Wordmark';
import {
  buildHelpBundle,
  helpLanguages,
  searchHelp,
  type HelpIndexEntry,
} from '../help/help-content';
import { useTheme } from '../theme';
import { landingTarget } from './LoginPage';

/**
 * Endonymic language names — a language is always called this way in every
 * language, so these are display constants, not translatable UI text.
 */
const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
};

function tocEntryClass(entry: HelpIndexEntry): string {
  if (entry.level === 1) {
    return 'help-toc__item help-toc__item--doc';
  }
  if (entry.level === 2) {
    return 'help-toc__item help-toc__item--section';
  }
  return 'help-toc__item help-toc__item--sub';
}

/**
 * The help page (card E4): the bundled Markdown user guide rendered in the
 * normal content area. The left column carries the language picker, a
 * search within the help and the table of contents of every topic; the
 * wide column shows all files of the bundle one after another with
 * slug-stable heading anchors, so `#anchor` deep links survive a reload.
 * The shell mirrors the settings area (56 px header, wordmark home link
 * per spec 10 §8, --side navigation column).
 */
export function HelpPage() {
  const { t, i18n } = useTranslation();
  const me = useAuthMe();
  const { toggleTheme } = useTheme();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState('');

  const languageParam = searchParams.get('lang') ?? '';
  const bundle = useMemo(
    () => buildHelpBundle(languageParam !== '' ? languageParam : i18n.language),
    [languageParam, i18n.language],
  );
  const languages = useMemo(helpLanguages, []);

  const hash = decodeURIComponent(location.hash.replace(/^#/u, ''));
  useEffect(() => {
    if (hash === '') {
      return;
    }
    const target = document.getElementById(hash);
    if (target !== null) {
      target.scrollIntoView();
    }
  }, [hash, bundle]);

  const searchActive = query.trim() !== '';
  const results = searchActive ? searchHelp(bundle, query) : [];
  const entries = searchActive ? results : bundle.docs.flatMap((doc) => doc.entries);

  const homeTarget = me.data !== undefined ? landingTarget(me.data, null) : null;

  return (
    <div className="help-shell">
      <header className="help-header">
        {homeTarget !== null ? (
          <Link to={homeTarget} className="help-header__home">
            <Wordmark size="header" />
          </Link>
        ) : (
          <Wordmark size="header" />
        )}
        <span className="help-header__context">/ {t('help:title')}</span>
        <button
          type="button"
          className="help-header__icon"
          aria-label={t('common:themeToggle')}
          onClick={toggleTheme}
        >
          <IconMoon />
        </button>
      </header>
      <div className="help-body">
        <nav
          className="help-nav"
          aria-label={searchActive ? t('help:resultsLabel') : t('help:tocLabel')}
        >
          <label className="help-search">
            <IconSearch />
            <input
              type="search"
              value={query}
              aria-label={t('help:searchLabel')}
              placeholder={t('help:searchPlaceholder')}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <label className="help-lang">
            <span className="help-lang__label">{t('help:languageLabel')}</span>
            <select
              className="help-lang__select"
              value={languageParam}
              onChange={(event) => {
                const next = new URLSearchParams(searchParams);
                if (event.target.value === '') {
                  next.delete('lang');
                } else {
                  next.set('lang', event.target.value);
                }
                setSearchParams(next);
              }}
            >
              <option value="">{t('help:languageAuto')}</option>
              {languages.map((code) => (
                <option key={code} value={code}>
                  {LANGUAGE_NAMES[code] ?? code}
                </option>
              ))}
            </select>
          </label>
          <div className="help-toc">
            {searchActive && results.length === 0 && (
              <p className="help-toc__empty">{t('help:noResults')}</p>
            )}
            {entries.map((entry) => (
              <a
                key={`${entry.slug}`}
                href={`#${entry.slug}`}
                className={`${tocEntryClass(entry)}${hash === entry.slug ? ' is-active' : ''}`}
                aria-current={hash === entry.slug ? 'true' : undefined}
              >
                {entry.title}
              </a>
            ))}
          </div>
        </nav>
        <main className="help-main">
          {bundle.docs.map((doc) => (
            <article className="help-doc" key={doc.file} data-help-file={doc.file}>
              <PageContent contentJson={JSON.stringify(doc.doc)} />
            </article>
          ))}
        </main>
      </div>
    </div>
  );
}
