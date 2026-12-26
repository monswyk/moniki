import type BpmnViewer from 'bpmn-js/lib/NavigatedViewer';

/**
 * Lazy bpmn-js loader (card D7, docs/spec/12: "rendered in the browser with
 * the bpmn-js viewer, loaded lazily"). The library and its stylesheets enter
 * the bundle only through this module's dynamic `import()` — a page without
 * a bpmn node never fetches the chunk. The viewer is the NAVIGATED viewer
 * (pan/zoom), never the modeler: Moniki edits the source, not the canvas
 * (license condition: the bpmn.io watermark this build renders stays visible
 * and untouched, see the README license section).
 */

let api: Promise<typeof BpmnViewer> | null = null;

/** Load the viewer class and its stylesheets once per page. */
export function loadBpmnViewer(): Promise<typeof BpmnViewer> {
  if (api === null) {
    api = Promise.all([
      import('bpmn-js/lib/NavigatedViewer'),
      import('bpmn-js/dist/assets/diagram-js.css'),
      import('bpmn-js/dist/assets/bpmn-js.css'),
    ]).then(([viewerModule]) => viewerModule.default);
  }
  return api;
}

/** Diagram colors derived from the active design tokens. */
export interface BpmnThemeColors {
  fill: string;
  stroke: string;
  label: string;
}

/**
 * Read the renderer colors from the theme tokens of the element (docs/spec/
 * 09: every surface color is a token). Text/stroke share `--text`, shapes
 * fill with the panel color, so the diagram reads correctly in every theme
 * including the dark ones.
 */
export function bpmnColorsFromTokens(element: Element): Partial<BpmnThemeColors> {
  const style = getComputedStyle(element);
  const token = (name: string): string | undefined =>
    style.getPropertyValue(name).trim() === '' ? undefined : style.getPropertyValue(name).trim();
  const text = token('--text');
  // The tokens exist in every theme block (design-tokens test); if one were
  // missing the renderer keeps its own defaults instead of a duplicated
  // literal color — token discipline forbids literals outside tokens.css.
  return { fill: token('--panel'), stroke: text, label: text };
}

/**
 * Create a NavigatedViewer in `container`, tinted with the container's
 * current theme tokens. Rejections (chunk load failure, library error)
 * propagate to the caller, which shows the i18n failure message.
 */
export async function createBpmnViewer(container: HTMLElement): Promise<BpmnViewer> {
  const Viewer = await loadBpmnViewer();
  const colors = bpmnColorsFromTokens(container);
  return new Viewer({
    container,
    rendererConfig: {
      defaultFillColor: colors.fill,
      defaultStrokeColor: colors.stroke,
      defaultLabelColor: colors.label,
    },
  });
}
