/**
 * Vault Markdown model (docs/spec/13 §3, card V2).
 *
 * A vault file is split into complete source segments — frontmatter, blocks
 * and the separators between them — so that joining every segment reproduces
 * the input byte for byte, for every input. `serialize` rewrites only the
 * segments whose editor node changed; everything else is copied verbatim
 * from the original text.
 *
 * The node shapes follow the Moniki editor conventions (`paragraph`,
 * `heading`, `codeBlock`, `listItem`, `taskItem`, `image`, …) so the vault
 * editor can map them into its ProseMirror document; the vault-specific
 * additions are `wikiLink`, `embed`, `callout` and `raw`.
 */

/** Inline level of the model. Nodes carry `raw`: the exact source span they
 * were parsed from, which lets the renderer reuse untouched spans verbatim
 * even when a neighbour inside the same block was edited. `raw` is only
 * valid while the node is unedited — an editor that changes the content must
 * drop `raw`, otherwise the stored span wins. (For marked text runs the span
 * covers the inner text only; delimiters are re-rendered from the marks.) */
export type VaultInline =
  | { type: 'text'; text: string; raw?: string }
  | {
      type: 'wikiLink';
      target: string;
      alias?: string;
      heading?: string;
      embed?: boolean;
      raw?: string;
    }
  | { type: 'embed'; target: string; raw?: string }
  | { type: 'image'; url: string; alt?: string; raw?: string }
  | { type: 'hardBreak'; raw?: string };

export type VaultMark = 'bold' | 'italic' | 'strike' | 'code' | 'link';

/** A text run with its marks. */
export interface VaultTextRun {
  type: 'text';
  text: string;
  marks?: { type: VaultMark; href?: string; title?: string }[];
  raw?: string;
}

export type VaultInlineNode = VaultTextRun | Exclude<VaultInline, { type: 'text' }>;

/** Block-level editor nodes. */
export type VaultNode =
  | { type: 'heading'; level: number; content: VaultInlineNode[] }
  | { type: 'paragraph'; content: VaultInlineNode[] }
  | { type: 'blockquote'; content: VaultBlockNode[] }
  | {
      type: 'callout';
      kind: string;
      title?: string;
      foldable?: boolean;
      content: VaultBlockNode[];
    }
  | { type: 'codeBlock'; lang?: string; text: string }
  | { type: 'horizontalRule' }
  | { type: 'image'; url: string; alt?: string }
  | { type: 'bulletList'; items: VaultListItemNode[] }
  | { type: 'orderedList'; start?: number; items: VaultListItemNode[] }
  | {
      type: 'table';
      align: (string | null)[];
      header: VaultInlineNode[][];
      rows: VaultInlineNode[][][];
    }
  | { type: 'raw'; text: string };

export interface VaultListItemNode {
  type: 'listItem';
  checked?: boolean | null;
  content: VaultBlockNode[];
}

export type VaultBlockNode = VaultNode | VaultListItemNode;

/** Nested verbatim copy of a container: children again carry their own
 * segments, so editing one list item or one table row rewrites only that
 * segment. `marker` is the source prefix (list bullet with its indent,
 * quote marker, …) a re-rendered child is emitted under. `header` marks a
 * synthetic callout header segment. */
export interface VaultSegments {
  prefix: string;
  parts: {
    raw: string;
    node: VaultBlockNode | VaultInlineNode[][];
    gapBefore?: string;
    segments?: VaultSegments;
    marker?: string;
    header?: boolean;
  }[];
  suffix: string;
}

/** One top-level block of the file. */
export interface VaultBlock {
  id: string;
  /** Exact source range in the whole file text, UTF-16 code units
   * (frontmatter included). `raw` holds the verbatim block source. */
  start: number;
  end: number;
  /** Verbatim source of the block. */
  raw: string;
  node: VaultBlockNode;
  /** Present when the block can be rewritten at child granularity. */
  segments?: VaultSegments;
  /** Category of an unsupported construct when the node is raw. */
  rawKind?: string;
}

/** Scalar frontmatter value, or a simple list (card V8b): one flow line
 * `key: [a, b]` or a block sequence of `- item` lines below the key. */
export type VaultPropertyValue = string | number | boolean | VaultPropertyList;

export interface VaultPropertyList {
  items: (string | number | boolean | null)[];
  /** How the source wrote the list; a rewrite keeps the same shape. */
  style: 'flow' | 'block';
  /** Source lines the list occupies, INCLUDING the `key:` line (block
   * style only; flow lists span one line). */
  span: number;
}

export interface VaultFrontmatterLine {
  raw: string;
  /** Top-level `key:` of the line, when it is a simple scalar property. */
  key?: string;
  /** Parsed value of an editable property line. */
  value?: VaultPropertyValue;
  /** 'single' | 'double' | 'none' — the quote style of the original line. */
  quote?: 'single' | 'double' | 'none';
  /** Trailing `#` comment of a plain scalar, preserved on rewrite. */
  comment?: string;
  /** True on the `- item` lines a block list continues over; they belong
   * to the property of the `key:` line above and are never regions. */
  listContinuation?: boolean;
}

export interface VaultFrontmatter {
  /** Complete `---` … `---` region including both delimiter lines. */
  raw: string;
  opening: string;
  closing: string;
  lines: VaultFrontmatterLine[];
}

/** Style of the file, detected from its source, used for everything the
 * renderer has to write new. */
export interface VaultStyle {
  eol: string;
  finalNewline: boolean;
  bullet: string;
  orderedDelimiter: '.' | ')';
  indent: number;
  emphasis: '*' | '_';
  strong: '**' | '__';
  tablePadding: boolean;
  fence: string;
}

/** The full parse result: the source model of one file. */
export interface VaultSourceDoc {
  /** Content hash key of the parsed text; `serialize` only splices source
   * data from a doc parsed from exactly the text it is asked to rewrite. */
  text: string;
  frontmatter?: VaultFrontmatter;
  /** Text before the first block (or before the trailing part). */
  leading: string;
  blocks: VaultBlock[];
  /** Separator before `blocks[i]` for i > 0. */
  gaps: string[];
  /** Everything after the last block (final newline included). */
  trailing: string;
  style: VaultStyle;
}

/** What the editor hands back: the edited blocks, identified by the ids of
 * the parsed doc. */
export interface VaultEditedDoc {
  frontmatter?: {
    props: { key: string; value: VaultPropertyValue }[];
    /** Edited complex YAML regions, keyed by the source line index the
     * region starts at (card V8b); `text` holds the replacement lines
     * without their end-of-line markers, `''` deletes the region. */
    complex?: { id: number; text: string }[];
  };
  blocks: { id: string; node: VaultBlockNode }[];
}
