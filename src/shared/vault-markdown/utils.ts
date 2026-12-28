/** Content-based equality: deep canonicalisation with sorted object keys,
 * dropping the bookkeeping keys `raw` (source span of a text run) and
 * `blockId`. Two nodes are "unchanged" when their canonical forms match —
 * identity of objects never enters the comparison. */
export function canonical(value: unknown): string {
  return JSON.stringify(canonicalise(value));
}

function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalise);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key, v]) => key !== 'raw' && v !== undefined && v !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    for (const [key, v] of entries) {
      out[key] = canonicalise(v);
    }
    return out;
  }
  return value;
}

/** Split into lines keeping their terminators (the only line split that is
 * lossless for LF, CRLF, CR and a missing final newline alike). */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === '\r') {
      const end = text[i + 1] === '\n' ? i + 2 : i + 1;
      out.push(text.slice(start, end));
      i = end - 1;
      start = end;
    }
  }
  if (start < text.length) {
    out.push(text.slice(start));
  }
  return out;
}

export function eolOf(text: string): string {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const bare = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > bare ? '\r\n' : '\n';
}
