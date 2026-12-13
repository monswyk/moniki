/**
 * Sibling ordering positions (docs/spec/02-data-model.md: `position`
 * integer with gaps, step 1024, renumber a sibling list when gaps run out).
 *
 * Pure arithmetic only — no database access. The services pass in the
 * positions of the live sibling rows they already hold (rule g keeps every
 * read on `scoped()` builders). `renumber` returns the position updates for
 * a sibling list; the caller applies them with `scoped().updateTable(...)`
 * inside its own `db.transaction()` and then recomputes the midpoint, so
 * "if no gap → renumber inside the same transaction" (card 12) is a
 * property of the calling service, not hidden in these helpers. Keeping
 * them pure makes the whole gap logic unit-testable; the reorder services
 * of card 14b are the first callers of `positionBetween`/`renumber`.
 *
 * Usage contract at the call site (card 14b):
 *
 *   let position = positionBetween(beforePos, afterPos);
 *   if (position === null) {
 *     // same transaction: write every renumber update, then re-read the
 *     // two neighbours around the insertion point and call
 *     // positionBetween again — after a renumber the gap is guaranteed.
 *   }
 */

/** Gap step between neighbouring sibling positions (spec 02). */
export const POSITION_STEP = 1024;

/** Virtual position below every real one: inserting before the first
 * sibling halves the gap downwards from here, so it stays finite. */
const LOWER_ANCHOR = 0;

/** A row that carries a position, as `renumber` consumes it. */
export interface Positioned {
  id: string;
  position: number;
}

/** Position for a new sibling appended at the end: one full step past the
 * current maximum; an empty sibling list starts at `POSITION_STEP`. */
export function nextPosition(siblings: readonly number[]): number {
  if (siblings.length === 0) {
    return POSITION_STEP;
  }
  return Math.max(...siblings) + POSITION_STEP;
}

/** Midpoint between two neighbouring positions, or `null` when there is no
 * integer left between them — the caller must then `renumber` the sibling
 * list (in its transaction) and retry.
 *
 * - both sides given → midpoint; `before >= after` is a caller bug → throw;
 * - only `before` given (append at the end) → one full step after it;
 * - only `after` given (insert at the front) → midpoint with the lower
 *   anchor;
 * - neither given → same as `nextPosition([])`. */
export function positionBetween(before?: number, after?: number): number | null {
  if (before === undefined) {
    return after === undefined ? POSITION_STEP : midpoint(LOWER_ANCHOR, after);
  }
  if (after === undefined) {
    return before + POSITION_STEP;
  }
  return midpoint(before, after);
}

function midpoint(before: number, after: number): number | null {
  if (!(before < after)) {
    throw new Error(`positionBetween: before must be < after, got ${before} and ${after}`);
  }
  // `after - before < 2` leaves no integer strictly between them.
  return after - before < 2 ? null : Math.floor((before + after) / 2);
}

/** Fresh positions for a sibling list, step `POSITION_STEP` starting at
 * `POSITION_STEP`, in ascending position order (ties broken by id, so the
 * result is deterministic). Returns only the rows whose position actually
 * changes; the caller writes them inside the same transaction that needs
 * the gap. Equal ids in the input are a caller bug — ids are unique per
 * sibling list by construction. */
export function renumber(siblings: readonly Positioned[]): Positioned[] {
  const sorted = [...siblings].sort(
    (a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const updates: Positioned[] = [];
  sorted.forEach((sibling, index) => {
    const position = (index + 1) * POSITION_STEP;
    if (sibling.position !== position) {
      updates.push({ id: sibling.id, position });
    }
  });
  return updates;
}
