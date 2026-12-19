/**
 * Server-side key generation for create calls that omit the key
 * (docs/spec/10-lightweight-ux.md §2, card L3). The pure candidate selection
 * lives here so both `organizations.create` and `projects.create` share one
 * rule; each service loads the taken keys of its own scope and calls in.
 */
import { slugifyKey } from '../../../shared/hierarchy/createFields.js';

/** Longest key the schema allows (`keySchema` is `{2,32}`). */
const KEY_MAX = 32;

/**
 * First free key for `name` in the given `taken` set: the slugified name,
 * `fallback` (the type name) when the slug is shorter than two characters,
 * then `-2`, `-3`, … suffixes on conflict. Truncation keeps every candidate
 * inside the 32-character cap; a trailing hyphen cut out of the prefix is
 * dropped before the suffix is appended. The returned key always matches
 * `keySchema` because the slug alphabet is `a-z0-9-` and the fallbacks
 * (`org`, `project`) are valid keys themselves.
 */
export function firstFreeKey(name: string, fallback: string, taken: ReadonlySet<string>): string {
  const slug = slugifyKey(name);
  const base = slug.length < 2 ? fallback : slug;
  if (!taken.has(base)) {
    return base;
  }
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, KEY_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}
