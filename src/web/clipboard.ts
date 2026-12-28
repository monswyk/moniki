/**
 * Clipboard write with fallback (card F6; extracted from the SecretCard of
 * settings-tokens, card E1). Prefers the async Clipboard API and falls back
 * to a hidden read-only textarea plus `document.execCommand('copy')` in
 * plain-http contexts and in jsdom. Never throws: when no clipboard exists
 * at all the caller may still show its feedback and the surrounding
 * read-only values stay selectable by hand.
 */
export async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // fall through to the textarea fallback
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
  } catch {
    // No clipboard at all — nothing more to do.
  }
  area.remove();
}
