/**
 * Free-name allocation for vault restores and attachment uploads
 * (card V3b): a name clash yields `base (n)` before the extension, staying
 * within the vault name limit (docs/spec/13 §2).
 */

import { MAX_NODE_NAME_CHARS } from './guard.js';

/**
 * The first candidate name that `taken` accepts: the desired name, else
 * `base (1).ext`, `base (2).ext`, … The number is appended before the
 * extension; names without a dot get it appended at the end. The candidate
 * is shortened at the front of the base so the 200-character limit of
 * spec 13 §2 is never exceeded.
 */
export function uniqueName(desired: string, taken: (candidate: string) => boolean): string {
  if (!taken(desired)) {
    return desired;
  }
  const dot = desired.lastIndexOf('.');
  const base = dot > 0 ? desired.slice(0, dot) : desired;
  const extension = dot > 0 ? desired.slice(dot) : '';
  for (let n = 1; ; n += 1) {
    const suffix = ` (${n})${extension}`;
    const room = MAX_NODE_NAME_CHARS - suffix.length;
    const stem = base.length > room ? base.slice(0, Math.max(1, room)) : base;
    const candidate = `${stem}${suffix}`;
    if (!taken(candidate)) {
      return candidate;
    }
  }
}
