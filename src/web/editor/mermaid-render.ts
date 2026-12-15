import type { Mermaid } from 'mermaid';

/**
 * Lazy mermaid loader (card 26, docs/spec/09: "editor and mermaid
 * code-split"). The library enters the bundle only through this module's
 * dynamic `import()` — a page without a mermaid node never fetches the
 * chunk. `securityLevel: 'strict'` (card) sanitises labels and disables
 * click handlers and foreign objects.
 */

let api: Promise<Mermaid> | null = null;
let renderSeq = 0;

/** Load and configure mermaid once per page. */
export function loadMermaid(): Promise<Mermaid> {
  if (api === null) {
    api = import('mermaid').then((module) => {
      const mermaid = module.default;
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
      return mermaid;
    });
  }
  return api;
}

export interface MermaidRenderResult {
  /** Serialized SVG on success. */
  svg?: string;
  /** True when mermaid rejected the source — the view shows its i18n
   * message instead; the error never escapes this function. */
  error: boolean;
}

/** Render diagram source to SVG; failures resolve as `{ error: true }`. */
export async function renderMermaid(code: string): Promise<MermaidRenderResult> {
  try {
    const mermaid = await loadMermaid();
    renderSeq += 1;
    const { svg } = await mermaid.render(`moniki-mermaid-${renderSeq}`, code);
    return { svg, error: false };
  } catch {
    return { error: true };
  }
}
