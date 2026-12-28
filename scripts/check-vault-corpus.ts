#!/usr/bin/env tsx
/**
 * Vault Markdown corpus check (card V2).
 *
 * Reads every `.md` file of a folder READ-ONLY and reports, per file and in
 * total: byte-for-byte round trip `serialize(parse(x)) === x`, the number of
 * raw (source-only) blocks, the kinds of unsupported constructs, and — for
 * one simulated edit per block — that every other block still appears
 * byte-identical in the result, in order.
 *
 * Only counts and construct kinds are printed: file contents and file names
 * never leave this run (public repo rule, card V2).
 *
 * Usage: tsx scripts/check-vault-corpus.ts <folder>
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  VaultBlockNode,
  VaultInlineNode,
  VaultSourceDoc,
} from '../src/shared/vault-markdown/types.js';
import { parseVaultMarkdown, serializeVaultMarkdown } from '../src/shared/vault-markdown/index.js';

const SKIP_DIRS = new Set(['.obsidian', '.trash', '.git', 'node_modules']);

function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) {
      continue;
    }
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...markdownFiles(full));
    } else if (name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

/** Deterministic simulated edit: append " Z" to the first text run the node
 * carries (deep for containers, tables, code). */
function simulateEdit(node: VaultBlockNode): VaultBlockNode {
  const clone = structuredClone(node) as VaultBlockNode & Record<string, unknown>;
  const hit = { done: false };
  const walkInline = (runs: VaultInlineNode[]): void => {
    for (const run of runs) {
      if (hit.done) {
        return;
      }
      if (run.type === 'text') {
        run.text += ' Z';
        hit.done = true;
      }
    }
  };
  const walk = (n: VaultBlockNode): void => {
    if (hit.done) {
      return;
    }
    switch (n.type) {
      case 'paragraph':
      case 'heading':
        walkInline(n.content);
        break;
      case 'blockquote':
      case 'callout':
      case 'listItem':
        for (const child of n.content) {
          walk(child);
        }
        break;
      case 'bulletList':
      case 'orderedList':
        for (const item of n.items) {
          walk(item);
        }
        break;
      case 'table':
        for (const cell of n.header) {
          walkInline(cell);
        }
        for (const row of n.rows) {
          for (const cell of row) {
            walkInline(cell);
          }
        }
        break;
      case 'codeBlock':
        clone.text = `${n.text} Z`;
        hit.done = true;
        break;
      case 'raw':
        clone.text = `${n.text} Z`;
        hit.done = true;
        break;
      default:
        break;
    }
  };
  walk(clone);
  return clone;
}

interface Report {
  files: number;
  roundTripOk: number;
  roundTripFail: string[];
  blocks: number;
  rawBlocks: number;
  rawKinds: Record<string, number>;
  editChecked: number;
  editFail: string[];
  untouchedOk: boolean;
}

function checkFile(text: string): Pick<
  Report,
  'roundTripOk' | 'blocks' | 'rawBlocks' | 'rawKinds' | 'editChecked'
> & {
  roundTripFail: boolean;
  editFail: boolean;
} {
  const doc: VaultSourceDoc = parseVaultMarkdown(text);
  const rawKinds: Record<string, number> = {};
  let rawBlocks = 0;
  for (const block of doc.blocks) {
    if (block.node.type === 'raw') {
      rawBlocks += 1;
      const kind = block.rawKind ?? 'unknown';
      rawKinds[kind] = (rawKinds[kind] ?? 0) + 1;
    }
  }
  const edited = {
    blocks: doc.blocks.map((block) => ({ id: block.id, node: block.node })),
    ...(doc.frontmatter
      ? {
          frontmatter: {
            props: doc.frontmatter.lines
              .filter((line) => line.key !== undefined && line.value !== undefined)
              .map((line) => ({ key: line.key!, value: line.value! })),
          },
        }
      : {}),
  };
  const roundTripFail = serializeVaultMarkdown(text, doc, edited) !== text;

  // one simulated edit per block: all other blocks must survive byte-identical
  let editChecked = 0;
  let editFail = false;
  for (let index = 0; index < doc.blocks.length; index += 1) {
    const block = doc.blocks[index]!;
    if (block.node.type === 'horizontalRule' || block.node.type === 'image') {
      continue; // no text to edit
    }
    const editedBlocks = doc.blocks.map((other, i) => ({
      id: other.id,
      node: i === index ? simulateEdit(other.node) : other.node,
    }));
    const out = serializeVaultMarkdown(text, doc, {
      blocks: editedBlocks,
      ...(edited.frontmatter ? { frontmatter: edited.frontmatter } : {}),
    });
    editChecked += 1;
    let pos = doc.frontmatter ? doc.frontmatter.raw.length : 0;
    for (let i = 0; i < doc.blocks.length; i += 1) {
      if (i === index) {
        continue;
      }
      const needle = doc.blocks[i]!.raw;
      const at = out.indexOf(needle, pos);
      if (at < 0) {
        editFail = true;
        break;
      }
      pos = at + needle.length;
    }
    if (editFail) {
      break;
    }
  }
  return {
    roundTripOk: roundTripFail ? 0 : 1,
    roundTripFail,
    blocks: doc.blocks.length,
    rawBlocks,
    rawKinds,
    editChecked,
    editFail,
  };
}

function main(): void {
  const folder = process.argv[2];
  if (!folder) {
    console.error('usage: tsx scripts/check-vault-corpus.ts <folder>');
    process.exit(2);
  }
  const files = markdownFiles(folder).sort();
  const report: Report = {
    files: 0,
    roundTripOk: 0,
    roundTripFail: [],
    blocks: 0,
    rawBlocks: 0,
    rawKinds: {},
    editChecked: 0,
    editFail: [],
    untouchedOk: true,
  };
  files.forEach((file, index) => {
    const text = readFileSync(file, 'utf8');
    const one = checkFile(text);
    report.files += 1;
    report.roundTripOk += one.roundTripOk;
    report.blocks += one.blocks;
    report.rawBlocks += one.rawBlocks;
    report.editChecked += one.editChecked;
    for (const [kind, count] of Object.entries(one.rawKinds)) {
      report.rawKinds[kind] = (report.rawKinds[kind] ?? 0) + count;
    }
    if (one.roundTripFail) {
      report.roundTripFail.push(`#${index}`);
    }
    if (one.editFail) {
      report.editFail.push(`#${index}`);
      report.untouchedOk = false;
    }
  });
  const pct = report.files === 0 ? 0 : (report.roundTripOk / report.files) * 100;
  console.log(
    JSON.stringify(
      {
        folder,
        files: report.files,
        roundTripIdentical: `${report.roundTripOk}/${report.files}`,
        roundTripPercent: Number(pct.toFixed(2)),
        blocks: report.blocks,
        rawBlocks: report.rawBlocks,
        unsupportedKinds: report.rawKinds,
        simulatedEdits: report.editChecked,
        otherBlocksByteIdentical: report.untouchedOk ? 'yes' : 'NO',
        roundTripFailures: report.roundTripFail,
        editFailures: report.editFail,
      },
      null,
      2,
    ),
  );
  if (report.roundTripOk !== report.files || !report.untouchedOk) {
    process.exit(1);
  }
}

main();
