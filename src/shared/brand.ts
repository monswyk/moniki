// Brand artwork colours of the logo mark (docs/spec/design/README.md §Brand):
// fixed in every theme, therefore constants instead of theme tokens. They
// live outside src/web so the design-token discipline test (card 16: literal
// colours belong to tokens.css) keeps its claim on the UI stylesheet.

/** Lizard Green — rounded square of the mark. */
export const BRAND_MARK_GREEN = '#7AC943';
/** Ink — both pages of the "M", the right one at 62 % opacity. */
export const BRAND_INK = '#0F1B2D';
export const BRAND_INK_OPACITY = 0.62;
