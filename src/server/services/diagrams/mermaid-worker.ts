/**
 * Mermaid validation worker (card D8, docs/spec/12). mermaid 12.4.1 parses
 * sequence and ER diagrams in plain Node, but flowchart, class, state and
 * gantt go through DOMPurify, which needs a DOM ("DOMPurify.addHook is not
 * a function" is an environment problem, never a user error). This module
 * therefore installs a minimal DOM into THIS worker thread's globals before
 * importing mermaid — the main thread never sees any of it — and answers
 * `{ id, ok, diagramType }` / `{ id, ok:false, message, line }` on the
 * worker port. The DOM is deliberately a stub: `parse` needs the Node and
 * Document surface DOMPurify probes for its support check plus the few
 * element operations the diagram databases perform; nothing renders, so no
 * HTML parser, layout or events are required. If a future mermaid version
 * needs more, replace this stub with a small DOM library rather than
 * growing it past sanity.
 */
import { parentPort } from 'node:worker_threads';

interface ParseRequest {
  id: number;
  source: string;
}

type ParseResponse =
  | { id: number; ok: true; diagramType: string }
  | { id: number; ok: false; message: string; line?: number };

/** Worker globals are only reachable through an untyped view of the global
 * object (no DOM lib is loaded for the server build). */
const globalScope = globalThis as unknown as Record<string, unknown>;

function makeStubElement(tag: string): Record<string, unknown> {
  const children: Record<string, unknown>[] = [];
  const attributes: Record<string, string> = {};
  const el: Record<string, unknown> = {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    tagName: tag.toUpperCase(),
    style: {},
    attributes,
    textContent: '',
    innerHTML: '',
    firstChild: null,
    lastChild: null,
    parentNode: null,
    ownerDocument: null,
    appendChild: (node: Record<string, unknown>) => {
      children.push(node);
      node['parentNode'] = el;
      el['firstChild'] = children[0];
      el['lastChild'] = children[children.length - 1];
      return node;
    },
    removeChild: (node: Record<string, unknown>) => {
      const at = children.indexOf(node);
      if (at >= 0) {
        children.splice(at, 1);
      }
      el['firstChild'] = children[0] ?? null;
      el['lastChild'] = children[children.length - 1] ?? null;
      return node;
    },
    insertBefore: (node: Record<string, unknown>) => {
      children.push(node);
      node['parentNode'] = el;
      return node;
    },
    setAttribute: (name: string, value: unknown) => {
      attributes[name] = String(value);
    },
    getAttribute: (name: string) => (name in attributes ? attributes[name]! : null),
    removeAttribute: (name: string) => {
      delete attributes[name];
    },
    hasAttribute: (name: string) => name in attributes,
    setAttributeNS: (_ns: string | null, name: string, value: unknown) => {
      attributes[name] = String(value);
    },
    getAttributeNS: (_ns: string | null, name: string) =>
      name in attributes ? attributes[name]! : null,
    removeAttributeNS: (_ns: string | null, name: string) => {
      delete attributes[name];
    },
    hasAttributeNS: (_ns: string | null, name: string) => name in attributes,
    cloneNode: () => makeStubElement(tag),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
    getElementsByTagNameNS: () => [],
    contains: () => false,
    remove: () => undefined,
  };
  return el;
}

function makeStubDocument(): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    title: '',
    documentElement: makeStubElement('html'),
    head: makeStubElement('head'),
    body: makeStubElement('body'),
    createElement: (tag: string) => makeStubElement(tag),
    createElementNS: (_ns: string | null, tag: string) => makeStubElement(tag),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: String(text) }),
    createComment: (text: string) => ({ nodeType: 8, textContent: String(text) }),
    createDocumentFragment: () => makeStubElement('#document-fragment'),
    createEvent: () => ({ initEvent: () => undefined }),
    // DOMPurify's support check demands a functional-looking range and the
    // tree-walking factories; none of them ever walks the stub tree.
    createRange: () => ({
      selectNodeContents: () => undefined,
      cloneContents: () => makeStubElement('#document-fragment'),
      createContextualFragment: () => makeStubElement('#document-fragment'),
    }),
    createTreeWalker: () => ({ nextNode: () => null }),
    createNodeIterator: () => ({ nextNode: () => null }),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    getElementsByTagName: () => [],
    implementation: {
      createHTMLDocument: (title: string) => {
        const fresh = makeStubDocument();
        fresh['title'] = title;
        return fresh;
      },
      createDocument: () => doc,
    },
  };
  return doc;
}

/** Node type constants — DOMPurify aborts (`isSupported === false`, hence
 * the missing `addHook`) unless these and the factories below exist. */
class StubNode {
  static ELEMENT_NODE = 1;
  static ATTRIBUTE_NODE = 2;
  static TEXT_NODE = 3;
  static CDATA_SECTION_NODE = 4;
  static ENTITY_REFERENCE_NODE = 5;
  static ENTITY_NODE = 6;
  static PROCESSING_INSTRUCTION_NODE = 7;
  static COMMENT_NODE = 8;
  static DOCUMENT_NODE = 9;
  static DOCUMENT_TYPE_NODE = 10;
  static DOCUMENT_FRAGMENT_NODE = 11;
  static NOTATION_NODE = 12;
}

function installMinimalDom(): void {
  const document = makeStubDocument();
  const window: Record<string, unknown> = {
    document,
    Node: StubNode,
    HTMLElement: StubNode,
    SVGElement: StubNode,
    Element: StubNode,
    DocumentFragment: class StubDocumentFragment extends StubNode {},
    NodeFilter: { SHOW_ALL: 42, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    location: { href: 'http://localhost/', protocol: 'http:' },
    navigator: { userAgent: 'node' },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    DOMParser: class StubDOMParser {
      parseFromString(): Record<string, unknown> {
        return document;
      }
    },
    XMLHttpRequest: class StubXMLHttpRequest {
      open(): void {}
      send(): void {}
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
    requestAnimationFrame: (fn: (now: number) => void) => setTimeout(() => fn(Date.now()), 16),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    getSelection: () => null,
  };
  window['window'] = window;
  window['self'] = window;
  document['defaultView'] = window;
  window['globalThis'] = globalScope;

  Object.assign(globalScope, {
    window,
    document,
    Node: StubNode,
    HTMLElement: StubNode,
    SVGElement: StubNode,
    Element: StubNode,
    DocumentFragment: window['DocumentFragment'],
    NodeFilter: window['NodeFilter'],
    DOMParser: window['DOMParser'],
    self: window,
  });
  // Node ≥ 22 defines navigator/location as getters — defineProperty wins.
  Object.defineProperty(globalScope, 'navigator', {
    value: window['navigator'],
    configurable: true,
  });
  Object.defineProperty(globalScope, 'location', { value: window['location'], configurable: true });
}

installMinimalDom();

interface MermaidLike {
  initialize(config: Record<string, unknown>): void;
  parse(source: string): Promise<unknown>;
}

let mermaidPromise: Promise<MermaidLike> | null = null;

async function loadMermaid(): Promise<MermaidLike> {
  if (mermaidPromise === null) {
    mermaidPromise = import('mermaid').then((module) => {
      const mermaid = module.default as unknown as MermaidLike;
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
      return mermaid;
    });
  }
  return mermaidPromise;
}

/** jison messages read "Parse error on line N" / "Lexical error on line N". */
function errorLine(message: string): number | undefined {
  const match = /error on line (\d+)/i.exec(message);
  return match === null ? undefined : Number(match[1]);
}

function errorMessage(error: unknown): string {
  const record = error as { message?: unknown; str?: unknown } | null;
  if (record !== null && typeof record === 'object' && typeof record['str'] === 'string') {
    // jison errors carry the human-readable message in `str`.
    return record['str'];
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function handle(request: ParseRequest): Promise<ParseResponse> {
  try {
    const mermaid = await loadMermaid();
    const parsed = (await mermaid.parse(request.source)) as { diagramType?: string } | false;
    const diagramType =
      parsed !== false && typeof parsed === 'object' && typeof parsed.diagramType === 'string'
        ? parsed.diagramType
        : 'unknown';
    return { id: request.id, ok: true, diagramType };
  } catch (error) {
    const message = errorMessage(error);
    return { id: request.id, ok: false, message, line: errorLine(message) };
  }
}

const port = parentPort;
if (port === null) {
  throw new Error('mermaid worker must run inside a worker thread');
}
port.on('message', (request: ParseRequest) => {
  void handle(request).then((response) => {
    port.postMessage(response);
  });
});
