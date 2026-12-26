/**
 * Paste cleanup (docs/spec/04 "Editing UX — Paste", card 27): the HTML that
 * Word, Confluence, Google Docs and plain browsers put on the clipboard is
 * mapped onto the Moniki schema BEFORE ProseMirror parses it (the web editor
 * registers this as `transformPastedHTML`). Markup the schema cannot hold —
 * styles, classes, ids, Office namespaces, conditional comments, scripts —
 * is dropped; source-aware structures are mapped to schema markup first
 * (Word heading/list paragraphs, Confluence macros, Google Docs wrappers).
 *
 * The function is pure with respect to its input string but uses the DOM
 * (`DOMParser`) internally, so it runs in the browser and in jsdom tests —
 * never on the server, which only ever sees already-cleaned documents.
 * `cleanPasteHtml(cleanPasteHtml(x)) === cleanPasteHtml(x)` over the markup
 * the schema itself renders: the web paste flow uploads `data:` images
 * asynchronously and re-pastes the final HTML through the same pipeline,
 * and a copy/paste INSIDE Moniki travels the same road, so the cleanup must
 * be idempotent over panel, details, status, task list and image markup.
 */

/** Class tokens of the schema's own rendered markup; they and the
 * `data-*` attributes of their parse rules survive, every other class
 * is dropped. */
const KEEP_CLASS_TOKENS = new Set([
  'editor-panel',
  'editor-details',
  'editor-details__body',
  'editor-image',
  'editor-status',
  'editor-mermaid',
  // Card D5: the BPMN block survives the Moniki copy/paste round trip
  // (its source rides the data-xml attribute, which the data-* rule keeps).
  'editor-bpmn',
  'editor-toc',
  // Card U3: the two-column layout survives a copy/paste round trip
  // (Moniki export -> Moniki paste) through these schema classes.
  'editor-columns',
  'editor-column',
  'tableWrapper',
  'attachment-link',
]);

/** Tags removed entirely, content included (nothing maps to a schema node). */
const DROP_TAGS = new Set([
  'script',
  'style',
  'meta',
  'link',
  'title',
  'head',
  'xml',
  'object',
  'embed',
  'applet',
  'frame',
  'frameset',
  'iframe',
  'video',
  'audio',
  'canvas',
  'svg',
  'math',
  'noscript',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'optgroup',
  'label',
  'base',
  'col',
  'colgroup',
]);

/** Inline elements the schema has no rule for: unwrap (keep the children). */
const UNWRAP_INLINE = new Set([
  'span',
  'font',
  'tt',
  'small',
  'big',
  'sub',
  'sup',
  'kbd',
  'samp',
  'var',
  'q',
  'cite',
  'dfn',
  'abbr',
  'acronym',
  'time',
  'bdi',
  'bdo',
  'dl',
  'dd',
]);

/** Inline elements the schema understands: kept as written. */
const KNOWN_INLINE = new Set([
  'a',
  'b',
  'strong',
  'i',
  'em',
  'u',
  'ins',
  's',
  'strike',
  'del',
  'code',
  'mark',
  'img',
  'br',
]);

/** Every tag that behaves as a block container, from the schema or from an
 * unknown source document (the unknown ones become paragraphs or get
 * unwrapped depending on their content). */
const BLOCKISH = new Set([
  'p',
  'div',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'main',
  'nav',
  'address',
  'figure',
  'blockquote',
  'pre',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'details',
  'summary',
  'center',
  'form',
  'fieldset',
  'dt',
]);

/** Block tags the schema knows as-is (kept containers). */
const KNOWN_BLOCK = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'blockquote',
  'pre',
  'details',
  'summary',
  'figure',
  'figcaption',
  'hr',
]);

/** Confluence information-macro kind → panel kind (card 27 mapping). */
const CONFLUENCE_PANEL_KINDS: Record<string, string> = {
  information: 'info',
  info: 'info',
  note: 'note',
  warning: 'warning',
  tip: 'success',
};

/** Confluence lozenge/status tokens → the five Moniki status colors. */
const CONFLUENCE_STATUS_COLORS: Record<string, string> = {
  success: 'green',
  green: 'green',
  complete: 'green',
  error: 'red',
  red: 'red',
  current: 'blue',
  blue: 'blue',
  inprogress: 'yellow',
  caution: 'yellow',
  yellow: 'yellow',
  grey: 'grey',
  gray: 'grey',
  moved: 'grey',
  new: 'grey',
  default: 'grey',
};

/** Internal markers the Word list tagging writes and grouping removes. */
const WORD_LEVEL_ATTR = 'data-moniki-word-level';
const WORD_ITEM_ATTR = 'data-moniki-word-item';

function classTokens(element: Element): string[] {
  return (element.getAttribute('class') ?? '').split(/\s+/).filter((token) => token !== '');
}

function keepsSchemaClass(element: Element): boolean {
  return classTokens(element).some((token) => KEEP_CLASS_TOKENS.has(token));
}

function unwrap(element: Element): void {
  const parent = element.parentNode;
  if (parent === null) {
    return;
  }
  while (element.firstChild !== null) {
    parent.insertBefore(element.firstChild, element);
  }
  parent.removeChild(element);
}

function removeNode(element: Element): void {
  element.parentNode?.removeChild(element);
}

function hasBlockChild(element: Element): boolean {
  for (const child of Array.from(element.children)) {
    if (BLOCKISH.has(child.tagName.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** Swaps the tag of `element`, keeping children (attributes are scrubbed by
 * the caller afterwards). */
function rename(element: Element, tag: string): Element {
  const next = element.ownerDocument.createElement(tag);
  while (element.firstChild !== null) {
    next.appendChild(element.firstChild);
  }
  element.replaceWith(next);
  return next;
}

/** True when the inline style declares bold/italic via font-weight /
 * font-style. Only the exact property names count: Word's
 * `mso-bidi-font-weight` looks close but is the opposite declaration and
 * must not trigger a mark. */
function styleMarks(style: string): { bold: boolean; italic: boolean } {
  let bold = false;
  let italic = false;
  for (const declaration of style.split(';')) {
    const separator = declaration.indexOf(':');
    if (separator === -1) {
      continue;
    }
    const property = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration
      .slice(separator + 1)
      .trim()
      .toLowerCase();
    if (property === 'font-weight') {
      const weight = Number.parseInt(value, 10);
      bold = value === 'bold' || value === 'bolder' || (Number.isFinite(weight) && weight >= 600);
    } else if (property === 'font-style') {
      italic = value === 'italic' || value === 'oblique';
    }
  }
  return { bold, italic };
}

function wrapElement(element: Element, tag: string): Element {
  const wrapper = element.ownerDocument.createElement(tag);
  element.replaceWith(wrapper);
  wrapper.appendChild(element);
  return wrapper;
}

function wrapChildren(container: Element, tag: string): Element {
  const wrapper = container.ownerDocument.createElement(tag);
  while (container.firstChild !== null) {
    wrapper.appendChild(container.firstChild);
  }
  container.appendChild(wrapper);
  return wrapper;
}

/** Wraps elements whose inline style says bold/italic in <strong>/<em> —
 * BEFORE styles are dropped, so the semantics survive (card 27: "bold /
 * italic from inline font-weight / font-style before styles are removed").
 * Google Docs spans and Word runs both arrive this way. Block containers
 * wrap their children (a whole bold Word paragraph), inline ones are
 * wrapped as a whole. */
function marksFromStyles(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('[style]'))) {
    const tag = element.tagName.toLowerCase();
    if (tag === 'b' || tag === 'strong' || tag === 'i' || tag === 'em') {
      continue; // already carries the mark
    }
    if (element.closest('pre, code') !== null) {
      continue; // code blocks are plain text by schema
    }
    const marks = styleMarks(element.getAttribute('style') ?? '');
    if (!marks.bold && !marks.italic) {
      continue;
    }
    const isBlock = BLOCKISH.has(tag);
    const wrap = (current: Element, tag2: string): Element =>
      isBlock && current === element ? wrapChildren(element, tag2) : wrapElement(current, tag2);
    let current: Element = element;
    if (marks.italic) {
      current = wrap(current, 'em');
    }
    if (marks.bold) {
      wrap(current, 'strong');
    }
  }
}

/** Word: paragraphs styled as headings become the matching h1–h4 (classes
 * `MsoHeading1…4` and `Heading 1…4`). */
function mapWordHeadings(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('p, div'))) {
    const tokens = classTokens(element);
    let level = 0;
    for (const token of tokens) {
      const match = /^mso-?heading-?([1-4])$/i.exec(token);
      if (match !== null) {
        level = Number(match[1]);
      }
    }
    if (level === 0 && tokens.length >= 2 && tokens[0]?.toLowerCase() === 'heading') {
      const second = Number.parseInt(tokens[1] ?? '', 10);
      if (second >= 1 && second <= 4) {
        level = second;
      }
    }
    if (level > 0 && !hasBlockChild(element)) {
      rename(element, `h${String(level)}`);
    }
  }
}

/** Word: tags `MsoListParagraph` paragraphs that carry an `mso-list` style
 * with their nesting level (the class is removed later by the scrub, so the
 * grouping pass reads the marker attributes instead). */
function tagWordListItems(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('p'))) {
    const isListClass = classTokens(element).some((token) => /^mso-?listparagraph/i.test(token));
    const style = element.getAttribute('style') ?? '';
    if (!isListClass || !/(^|;)\s*mso-list\s*:/i.test(style)) {
      continue;
    }
    const level = Number.parseInt(/level\s*(\d+)/i.exec(style)?.[1] ?? '1', 10);
    element.setAttribute(WORD_ITEM_ATTR, '1');
    element.setAttribute(WORD_LEVEL_ATTR, String(Number.isFinite(level) && level > 0 ? level : 1));
  }
}

const UNORDERED_MARKER = /^\s*\u00a0*(?:[·•◦▪]\s*|o\s+)/;
const ORDERED_MARKER = /^\s*\u00a0*(?:\d{1,3}[.)\]]|[ivxlcdm]+[.)\]])\s+/i;

/** Cuts the visible list marker Word keeps in the item text ("· ", "1. ")
 * and reports whether it was an ordered marker. */
function stripListMarker(paragraph: Element): boolean {
  const walker = paragraph.ownerDocument.createTreeWalker(paragraph, 4 /* NodeFilter.SHOW_TEXT */);
  let node = walker.nextNode();
  let firstText: Text | null = null;
  while (node !== null) {
    if (node.textContent !== null && node.textContent.trim() !== '') {
      firstText = node as Text;
      break;
    }
    node = walker.nextNode();
  }
  if (firstText === null) {
    return false;
  }
  const text = firstText.textContent;
  if (text === null || text === '') {
    return false;
  }
  const ordered = ORDERED_MARKER.exec(text);
  if (ordered !== null) {
    firstText.textContent = text.slice(ordered[0].length);
    return true;
  }
  const unordered = UNORDERED_MARKER.exec(text);
  if (unordered !== null) {
    firstText.textContent = text.slice(unordered[0].length);
  }
  return false;
}

interface WordListFrame {
  level: number;
  list: HTMLElement;
  ordered: boolean;
  lastItem: Element | null;
}

/** Groups tagged Word paragraphs into (nested) ul/ol runs: consecutive
 * siblings form one run, the `level` from the mso-list style drives the
 * nesting, the visible marker decides ul vs ol per list. */
function groupWordLists(root: Element): void {
  const document = root.ownerDocument;
  const tagged = Array.from(root.querySelectorAll(`p[${WORD_ITEM_ATTR}]`));
  let run: Element[] = [];

  const flush = (): void => {
    const anchor = run[0];
    const parent = anchor?.parentNode ?? null;
    const frames: WordListFrame[] = [];
    for (const paragraph of run) {
      const parsedLevel = Number.parseInt(paragraph.getAttribute(WORD_LEVEL_ATTR) ?? '1', 10);
      const level = Number.isFinite(parsedLevel) && parsedLevel > 1 ? parsedLevel : 1;
      paragraph.removeAttribute(WORD_ITEM_ATTR);
      paragraph.removeAttribute(WORD_LEVEL_ATTR);
      const ordered = stripListMarker(paragraph);
      while (frames.length > 0 && (frames[frames.length - 1]?.level ?? 0) > level) {
        frames.pop();
      }
      let frame = frames[frames.length - 1];
      if (frame !== undefined && frame.level === level && frame.ordered !== ordered) {
        // A differently marked run at the same level is a new sibling list.
        const list = document.createElement(ordered ? 'ol' : 'ul');
        frame.list.insertAdjacentElement('afterend', list);
        frames.pop();
        frame = undefined;
        frames.push({ level, list, ordered, lastItem: null });
      } else if (frame === undefined || frame.level < level) {
        const list = document.createElement(ordered ? 'ol' : 'ul');
        if (frame !== undefined && frame.lastItem !== null) {
          frame.lastItem.appendChild(list); // deeper level nests in the item
        } else if (parent !== null && anchor !== undefined) {
          parent.insertBefore(list, anchor);
        } else {
          break;
        }
        frame = { level, list, ordered, lastItem: null };
        frames.push(frame);
      }
      const current = frames[frames.length - 1];
      if (current === undefined) {
        break;
      }
      const item = document.createElement('li');
      while (paragraph.firstChild !== null) {
        item.appendChild(paragraph.firstChild);
      }
      current.list.appendChild(item);
      current.lastItem = item;
      removeNode(paragraph);
    }
    run = [];
  };

  for (const paragraph of tagged) {
    const previous = run[run.length - 1];
    const consecutive =
      previous !== undefined &&
      previous.parentNode === paragraph.parentNode &&
      previous.nextElementSibling === paragraph;
    if (!consecutive) {
      flush();
    }
    run.push(paragraph);
  }
  flush();
}

/** Confluence: information macros become panels of the mapped kind. */
function mapConfluencePanels(root: Element): void {
  const macros = Array.from(root.querySelectorAll('div')).filter((element) =>
    classTokens(element).some((token) => token.startsWith('confluence-information-macro')),
  );
  for (const macro of macros) {
    let kind: string | null = null;
    for (const token of classTokens(macro)) {
      const match = /^confluence-information-macro-(information|info|note|warning|tip)$/i.exec(
        token,
      );
      if (match !== null) {
        kind = CONFLUENCE_PANEL_KINDS[match[1]?.toLowerCase() ?? ''] ?? 'info';
      }
    }
    if (kind === null) {
      const named = (macro.getAttribute('data-macro-name') ?? '').toLowerCase();
      if (named in CONFLUENCE_PANEL_KINDS) {
        kind = CONFLUENCE_PANEL_KINDS[named] ?? 'info';
      }
    }
    if (kind === null) {
      continue; // e.g. the plain base class: no kind to map
    }
    const panel = macro.ownerDocument.createElement('div');
    panel.setAttribute('class', 'editor-panel');
    panel.setAttribute('data-kind', kind);
    const body = macro.querySelector('.confluence-information-macro-body');
    const sources = body !== null ? Array.from(body.childNodes) : Array.from(macro.childNodes);
    for (const child of sources) {
      if (child instanceof Element && child.classList.contains('aui-icon')) {
        continue; // decorative icon; the panel renders its own
      }
      panel.appendChild(child);
    }
    macro.replaceWith(panel);
  }
}

/** Confluence: expand macros become open collapsible sections. */
function mapConfluenceExpands(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('div.expand-container'))) {
    const control = element.querySelector('.expand-control');
    const content =
      element.querySelector('.expand-content-main') ?? element.querySelector('.expand-content');
    const document = element.ownerDocument;
    const details = document.createElement('details');
    details.setAttribute('class', 'editor-details');
    details.setAttribute('open', 'true');
    const summary = document.createElement('summary');
    if (control !== null) {
      for (const child of Array.from(control.childNodes)) {
        if (child instanceof Element && child.classList.contains('expand-control-icon')) {
          continue; // "+/−" decoration
        }
        summary.appendChild(child);
      }
    }
    const body = document.createElement('div');
    body.setAttribute('class', 'editor-details__body');
    if (content !== null) {
      while (content.firstChild !== null) {
        body.appendChild(content.firstChild);
      }
    }
    details.appendChild(summary);
    details.appendChild(body);
    element.replaceWith(details);
  }
}

/** Confluence: status macros become the Moniki status pill. */
function mapConfluenceStatus(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('span.status-macro'))) {
    let color = 'grey';
    for (const token of classTokens(element)) {
      const match = /^aui-lozenge-(\w+)$/i.exec(token);
      const named =
        match !== null ? CONFLUENCE_STATUS_COLORS[match[1]?.toLowerCase() ?? ''] : undefined;
      if (named !== undefined) {
        color = named;
      }
    }
    const pill = element.ownerDocument.createElement('span');
    pill.setAttribute('class', 'editor-status');
    pill.setAttribute('data-color', color);
    while (element.firstChild !== null) {
      pill.appendChild(element.firstChild);
    }
    element.replaceWith(pill);
  }
}

/** Confluence: `pre.syntaxhighlighter-pre` (code macro and code panel)
 * becomes `pre > code.language-X` with the brush as the language. */
function mapConfluenceCode(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('pre[class~="syntaxhighlighter-pre"]'))) {
    const params = element.getAttribute('data-syntaxhighlighter-params') ?? '';
    element.removeAttribute('data-syntaxhighlighter-params');
    element.removeAttribute('syntaxhighlighter');
    const brush = /brush:\s*([a-z0-9+#._-]+)/i.exec(params)?.[1]?.toLowerCase();
    const code = element.ownerDocument.createElement('code');
    if (brush !== undefined && brush !== '') {
      code.setAttribute('class', `language-${brush}`);
    }
    while (element.firstChild !== null) {
      code.appendChild(element.firstChild);
    }
    element.appendChild(code);
  }
}

/** Confluence task lists become the Moniki task list markup. */
function mapConfluenceTaskLists(root: Element): void {
  for (const list of Array.from(root.querySelectorAll('ul.confluence-task-list'))) {
    list.setAttribute('data-type', 'taskList');
    for (const item of Array.from(list.children)) {
      if (item.tagName.toLowerCase() !== 'li') {
        continue;
      }
      const checkbox = item.querySelector('input[type="checkbox"]');
      const statusAttr =
        item.querySelector('[data-operation-status]')?.getAttribute('data-operation-status') ??
        item.querySelector('[data-item-status]')?.getAttribute('data-item-status') ??
        '';
      const checked =
        checkbox !== null &&
        (checkbox.hasAttribute('checked') || /complete|done/i.test(statusAttr));
      item.setAttribute('data-type', 'taskItem');
      item.setAttribute('data-checked', checked ? 'true' : 'false');
      const source = item.querySelector('.content-wrapper') ?? item;
      const wrapper = item.ownerDocument.createElement('div');
      for (const child of Array.from(source.childNodes)) {
        if (child instanceof Element && child.classList.contains('splitter-handle')) {
          continue; // drag handle decoration
        }
        if (child instanceof Element && child.tagName.toLowerCase() === 'input') {
          continue; // the checkbox state is carried by data-checked
        }
        if (child instanceof Element && child.tagName.toLowerCase() === 'label') {
          // The label wraps the item text; the label element itself is not
          // a schema tag — move its content up.
          while (child.firstChild !== null) {
            wrapper.appendChild(child.firstChild);
          }
          continue;
        }
        wrapper.appendChild(child);
      }
      // A nested task list can sit outside the content-wrapper.
      for (const nested of Array.from(item.children)) {
        if (nested.tagName.toLowerCase() === 'ul' && !wrapper.contains(nested)) {
          wrapper.appendChild(nested);
        }
      }
      while (item.firstChild !== null) {
        item.removeChild(item.firstChild);
      }
      item.appendChild(wrapper);
    }
  }
}

/**
 * Confluence two-column layouts -> the Moniki two columns block (card U3).
 * The storage format wraps side-by-side content in a layout table
 * (`table.layout` with two `td.layout-cell` cells, each holding a
 * `div.layout-content`); newer markup nests the same `layout-cell` class in
 * plain `div.layout`/`div.layout-section` containers. EXACTLY two cells map
 * to the block — any other count is left to the general rules, because the
 * Moniki block is fixed at exactly two columns. An empty cell still becomes
 * a column: the schema's column requires one block, so it gets an empty
 * paragraph.
 */
function mapConfluenceLayouts(root: Element): void {
  const containers = Array.from(
    root.querySelectorAll('table.layout, div.layout, div.layout-section'),
  ).filter((element) => element.closest('.editor-columns') === null);
  for (const container of containers) {
    const cells = Array.from(container.querySelectorAll('.layout-cell')).filter(
      (cell) => cell.closest('table.layout, div.layout, div.layout-section') === container,
    );
    if (cells.length !== 2) {
      continue;
    }
    const doc = container.ownerDocument;
    const columns = doc.createElement('div');
    columns.className = 'editor-columns';
    for (const cell of cells) {
      const column = doc.createElement('div');
      column.className = 'editor-column';
      const inner = cell.querySelector('div.layout-content') ?? cell;
      while (inner.firstChild !== null) {
        column.appendChild(inner.firstChild);
      }
      if (column.firstElementChild === null) {
        column.appendChild(doc.createElement('p'));
      }
      columns.appendChild(column);
    }
    container.replaceWith(columns);
  }
}

/** Google Docs wraps the whole paste in a fake-bold `<b>` (or another
 * element) carrying a `docs-internal-guid-*` id: a container, never a mark. */
function unwrapGoogleWrapper(root: Element): void {
  for (const element of Array.from(root.querySelectorAll('[id^="docs-internal-guid"]'))) {
    unwrap(element);
  }
}

/** True when the style explicitly NEITHER bold nor italic: Google Docs uses
 * `<b style="font-weight: normal;">` and `<i style="font-style: normal">`
 * as list/paragraph containers — containers, never marks. */
function styleNormalizesMark(tag: string, style: string): boolean {
  if (tag === 'b' || tag === 'strong') {
    return /(?:^|;)\s*font-weight\s*:\s*(?:normal|400)\s*(?:;|$)/i.test(style);
  }
  if (tag === 'i' || tag === 'em') {
    return /(?:^|;)\s*font-style\s*:\s*normal\s*(?:;|$)/i.test(style);
  }
  return false;
}

function isAllowedHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('mailto:')
  );
}

/** Attribute allow-list scrub. Every `data-*` attribute survives: the schema
 * stores its attributes in data-* (data-block-id, data-kind, data-checked,
 * data-attachment-id, data-pm-slice …), so a copy/paste inside Moniki
 * round-trips through this cleanup. */
function scrubAttributes(element: Element): void {
  const tag = element.tagName.toLowerCase();
  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.name.toLowerCase();
    const keep =
      name.startsWith('data-') ||
      (name === 'href' && tag === 'a') ||
      ((name === 'src' || name === 'alt' || name === 'loading' || name === 'width') &&
        tag === 'img') ||
      ((name === 'colspan' || name === 'rowspan' || name === 'colwidth') &&
        (tag === 'td' || tag === 'th')) ||
      (name === 'open' && tag === 'details') ||
      ((name === 'type' || name === 'start') && tag === 'ol') ||
      (name === 'class' && (tag === 'code' || keepsSchemaClass(element)));
    if (!keep) {
      element.removeAttribute(attribute.name);
    }
  }
  if (tag === 'code') {
    const languages = classTokens(element).filter((token) => /^language-[-\w+#.]+$/.test(token));
    if (languages.length > 0) {
      element.setAttribute('class', languages[0] ?? '');
    } else {
      element.removeAttribute('class');
    }
  } else if (element.hasAttribute('class')) {
    const kept = classTokens(element).filter((token) => KEEP_CLASS_TOKENS.has(token));
    if (kept.length > 0) {
      element.setAttribute('class', kept.join(' '));
    } else {
      element.removeAttribute('class');
    }
  }
}

/** The normalizing walk: depth-first, so unwrapped children are already
 * clean when their container is remapped. */
function normalizeTree(parent: Element): void {
  for (const element of Array.from(parent.children)) {
    const tag = element.tagName.toLowerCase();
    if (element.hasAttribute('data-pm-slice')) {
      // ProseMirror's own copy marker: this element and its attributes must
      // survive untouched or an internal paste loses its open start/end.
      normalizeTree(element);
      continue;
    }
    if (tag.includes(':')) {
      // Office namespaces: text carriers unwrap, drawings disappear.
      if (/^(o:p|w:)/i.test(tag)) {
        normalizeTree(element);
        unwrap(element);
      } else {
        removeNode(element);
      }
      continue;
    }
    if (DROP_TAGS.has(tag)) {
      removeNode(element);
      continue;
    }
    normalizeTree(element);
    if (element.parentNode === null) {
      continue; // a nested pass already removed it
    }
    if (tag === 'h5' || tag === 'h6') {
      rename(element, 'h4');
      scrubAttributes(element);
      continue;
    }
    if (tag === 'span' || tag === 'font') {
      if (element.children.length === 0 && element.textContent === '') {
        removeNode(element); // empty spans/fonts carry nothing (card 27)
        continue;
      }
      if (!keepsSchemaClass(element)) {
        unwrap(element);
        continue;
      }
      // a span carrying schema markup (the status pill) keeps its class
      scrubAttributes(element);
      continue;
    }
    if (
      (tag === 'b' ||
        tag === 'strong' ||
        tag === 'i' ||
        tag === 'em' ||
        tag === 'u' ||
        tag === 's' ||
        tag === 'del' ||
        tag === 'strike' ||
        tag === 'ins' ||
        tag === 'mark' ||
        tag === 'a') &&
      element.children.length === 0 &&
      (element.textContent ?? '') === ''
    ) {
      removeNode(element); // leftover empty mark (stripped Word marker runs)
      continue;
    }
    if (tag === 'figure' && element.querySelector('img') === null) {
      unwrap(element); // a figure without an image is just a wrapper
      scrubAttributes(element);
      continue;
    }
    if (tag === 'b' || tag === 'strong' || tag === 'i' || tag === 'em') {
      if (styleNormalizesMark(tag, element.getAttribute('style') ?? '')) {
        unwrap(element); // Google Docs container element wearing a mark tag
        continue;
      }
    }
    if (tag === 'a') {
      const href = element.getAttribute('href');
      // The attachment chip links through data-attachment-id and may keep
      // its (relative) href; every other link must be http(s) or mailto.
      if (!element.hasAttribute('data-attachment-id') && (href === null || !isAllowedHref(href))) {
        unwrap(element);
        continue;
      }
    }
    if (tag === 'img' && (element.getAttribute('src') ?? '') === '') {
      removeNode(element);
      continue;
    }
    if (KNOWN_INLINE.has(tag) || tag === 'figcaption') {
      scrubAttributes(element);
      continue;
    }
    if (UNWRAP_INLINE.has(tag)) {
      unwrap(element);
      continue;
    }
    if (BLOCKISH.has(tag) && !KNOWN_BLOCK.has(tag) && !keepsSchemaClass(element)) {
      // Unknown block element: a paragraph when it only holds inline
      // content, otherwise transparent (its block children move up).
      if (hasBlockChild(element)) {
        unwrap(element);
      } else {
        rename(element, 'p');
      }
      scrubAttributes(element);
      continue;
    }
    if (!KNOWN_BLOCK.has(tag) && !keepsSchemaClass(element) && !KNOWN_INLINE.has(tag)) {
      // Unknown element (custom tags, leftovers): transparent wrapper.
      unwrap(element);
      continue;
    }
    scrubAttributes(element);
  }
}

/** Removes mark elements that lost all content (the stripped Word marker
 * runs leave `<b></b>` behind). Runs after list grouping. */
function dropEmptyMarks(root: Element): void {
  for (const element of Array.from(
    root.querySelectorAll('b,strong,i,em,u,s,del,strike,ins,mark,a'),
  )) {
    if (element.children.length === 0 && (element.textContent ?? '').trim() === '') {
      removeNode(element);
    }
  }
}

/** Word wraps standalone images in `<p>`; the schema's image is a block, so
 * an image-only paragraph is replaced by its images instead of losing them
 * when ProseMirror refuses an image inside a textblock. */
function promoteStandaloneImages(root: Element): void {
  for (const block of Array.from(root.children)) {
    if (block.tagName !== 'P') {
      continue;
    }
    const images = Array.from(block.children).filter((child) => child.tagName === 'IMG');
    if (images.length === 0 || block.children.length !== images.length) {
      continue;
    }
    if ((block.textContent ?? '').trim() !== '') {
      continue;
    }
    for (const image of images) {
      block.parentNode?.insertBefore(image, block);
    }
    block.remove();
  }
}

/**
 * Cleans clipboard HTML for the Moniki editor (see the module docstring for
 * the contract). Pure string → string; `data:` image srcs are KEPT here —
 * the web paste extension turns them into attachment uploads afterwards.
 */
export function cleanPasteHtml(html: string): string {
  if (html.trim() === '') {
    return '';
  }
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const body = parsed.body;

  // Comments first: Word conditional comments — both the downlevel-hidden
  // `<!--[if …]>…<![endif]-->` and the downlevel-revealed
  // `<![if !supportLists]>`, which HTML parsers surface as comment nodes —
  // carry nothing the schema can keep.
  const comments: Comment[] = [];
  const commentWalker = parsed.createTreeWalker(body, 128 /* NodeFilter.SHOW_COMMENT */);
  let comment = commentWalker.nextNode();
  while (comment !== null) {
    comments.push(comment as Comment);
    comment = commentWalker.nextNode();
  }
  for (const node of comments) {
    node.parentNode?.removeChild(node);
  }

  // Head-level garbage (Word ships a <style> block and <meta> set in the
  // head): serializing only <body> drops it; body-level script/style/meta
  // are removed by the walk.
  unwrapGoogleWrapper(body);
  mapWordHeadings(body);
  tagWordListItems(body);
  mapConfluencePanels(body);
  mapConfluenceExpands(body);
  mapConfluenceStatus(body);
  mapConfluenceCode(body);
  mapConfluenceTaskLists(body);
  // Card U3: the two-column layout table maps onto the columns block while
  // the table tags are still in the tree (the walk drops them afterwards).
  mapConfluenceLayouts(body);
  marksFromStyles(body);
  normalizeTree(body);
  groupWordLists(body);
  promoteStandaloneImages(body);
  dropEmptyMarks(body);
  // Whitespace at the very edges sits between blocks at best and produces
  // stray empty paragraphs at worst; inside kept blocks (pre) it is part of
  // the element and untouched by the trim.
  return body.innerHTML.trim();
}
