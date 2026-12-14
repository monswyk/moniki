// The Moniki wordmark (docs/spec/design/README.md §Brand): the logo mark plus
// "MONIKI" in Julius Sans One — the only place that font is allowed. The two
// texts are fixed brand wording from the approved design, not translatable UI
// copy, so they are constants instead of i18n keys.

import { BRAND_INK, BRAND_INK_OPACITY, BRAND_MARK_GREEN } from '../../shared/brand';

const WORDMARK_WORD = 'MONIKI';
const WORDMARK_TAGLINE = 'Lightweight Wiki System';

export interface WordmarkProps {
  size: 'header' | 'login';
  /** Stack the wordmark over the tagline, both centred (brand lockup). */
  withTagline?: boolean;
}

/** Mark edge in px: header 28 (Page.dc.html top bar), login 36 (Login.dc.html). */
const MARK_SIZE: Record<WordmarkProps['size'], number> = { header: 28, login: 36 };

export function Wordmark({ size, withTagline = false }: WordmarkProps) {
  const markSize = MARK_SIZE[size];
  return (
    <span className={`wordmark wordmark--${size}${withTagline ? ' wordmark--tagline' : ''}`}>
      <svg
        className="wordmark__mark"
        width={markSize}
        height={markSize}
        viewBox="0 0 100 100"
        aria-hidden="true"
      >
        <rect width="100" height="100" rx="24" fill={BRAND_MARK_GREEN} />
        <path
          d="M19 30.5c0-3 2.6-5 5.4-4.3L46 32v44l-21.6-5.4C21.4 69.9 19 67.7 19 65z"
          fill={BRAND_INK}
        />
        <path
          d="M81 30.5c0-3-2.6-5-5.4-4.3L54 32v44l21.6-5.4c3-.7 5.4-2.9 5.4-5.6z"
          fill={BRAND_INK}
          fillOpacity={BRAND_INK_OPACITY}
        />
      </svg>
      {withTagline ? (
        <span className="wordmark__stack">
          <span className="wordmark__text">{WORDMARK_WORD}</span>
          <span className="wordmark__tagline">{WORDMARK_TAGLINE}</span>
        </span>
      ) : (
        <span className="wordmark__text">{WORDMARK_WORD}</span>
      )}
    </span>
  );
}
