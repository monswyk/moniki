import { api } from '../api/client';
import type { FontCombo } from './fonts';

/**
 * Custom font combinations on the web side (card U10). The server stores
 * the files and generates the @font-face CSS (fonts.css service); this
 * module fetches that CSS once per combination, injects it as a `<style>`
 * element and adapts the combination into the picker's `FontCombo` shape so
 * custom combinations behave like the built-in ten everywhere.
 */

/** One stored face file (manifest entry, src/server/services/fonts). */
export interface CustomFontFile {
  name: string;
  role: 'heading' | 'body' | 'code';
  family: string;
  originalFamily: string;
  weight: string;
  style: string;
  subset: string | null;
  unicodeRange: string | null;
  mime: string;
  format: string;
  size: number;
  url: string;
}

/** One combination as `fonts.list` returns it. */
export interface CustomFont {
  id: string;
  name: string;
  shared: boolean;
  mine: boolean;
  headingFamily: string;
  bodyFamily: string;
  codeFamily: string | null;
  headingFile: string;
  bodyFile: string;
  codeFile: string | null;
  createdAt: number;
  files: CustomFontFile[];
}

/** The stored `fontCombo` value of a combination. */
export function customComboId(font: CustomFont): string {
  return `custom:${font.id}`;
}

/** `customComboId` without fetching anything (FontSync hot path). */
export function isCustomComboId(id: string): boolean {
  return id.startsWith('custom:');
}

export async function listCustomFonts(): Promise<CustomFont[]> {
  const response = await api<{ fonts: CustomFont[] }>('/api/fonts');
  return response.fonts;
}

/** One `<style>` per combination for the lifetime of the page. */
const loadedFaces = new Map<string, Promise<void>>();

export function loadCustomFaces(id: string): Promise<void> {
  let promise = loadedFaces.get(id);
  if (promise === undefined) {
    promise = api<{ css: string }>(`/api/fonts/css/${id}`).then((response) => {
      if (response.css !== '') {
        const style = document.createElement('style');
        style.dataset.customFont = id;
        style.textContent = response.css;
        document.head.append(style);
      }
    });
    // A failed load must not be remembered — the next visit retries.
    promise = promise.catch((error: unknown) => {
      loadedFaces.delete(id);
      throw error;
    });
    loadedFaces.set(id, promise);
  }
  return promise;
}

/** Forget the loaded marker of a combination (after its files changed). */
export function resetCustomFaces(id: string): void {
  loadedFaces.delete(id);
  document.head.querySelector(`style[data-custom-font="${id}"]`)?.remove();
}

/** Whether a manifest weight value (single weight or range) covers 700. */
function covers700(weight: string): boolean {
  const numbers = weight.trim().split(/\s+/).map(Number);
  const min = numbers[0]!;
  const max = numbers.length > 1 ? numbers[1]! : min;
  return min <= 700 && 700 <= max;
}

/** Tile/preview label: the human-readable source families of the two
 * primary faces, e.g. `Fraunces / Work Sans`. */
export function customTileLabel(font: CustomFont): string {
  const original = (role: 'heading' | 'body'): string => {
    const latin = font.files.find((file) => file.role === role && file.subset === 'latin');
    const fallback = font.files.find((file) => file.role === role);
    return (latin ?? fallback)?.originalFamily ?? '';
  };
  return `${original('heading')} / ${original('body')}`;
}

/** The combination in the picker's registry shape. Faces load on demand
 * exactly like the built-in combinations (this time via the CSS service). */
export function customCombo(font: CustomFont): FontCombo {
  const headingWeight = font.files.some((file) => file.role === 'heading' && covers700(file.weight))
    ? 700
    : 400;
  return {
    id: customComboId(font) as FontCombo['id'],
    name: font.name,
    headingFamily: `'${font.headingFamily}'`,
    headingWeight,
    bodyFamily: `'${font.bodyFamily}'`,
    uppercaseHeadings: false,
    load: () => loadCustomFaces(font.id),
  };
}
