import { describe, expect, it } from 'vitest';
import {
  descriptionSchema,
  keySchema,
  nameSchema,
  slugifyKey,
  titleSchema,
} from '../../src/shared/hierarchy/createFields.js';

/**
 * Card F1: one schema module drives client and server, so its exact limits
 * are pinned here — the web dialogs and the service inputs parse with these
 * very objects.
 */

describe('shared create field schemas', () => {
  it('accepts only lowercase a-z/0-9/hyphen keys of 2-32 characters', () => {
    expect(keySchema.safeParse('test').success).toBe(true);
    expect(keySchema.safeParse('test-org-7').success).toBe(true);
    expect(keySchema.safeParse('Test').success).toBe(false);
    expect(keySchema.safeParse('t').success).toBe(false);
    expect(keySchema.safeParse('x'.repeat(33)).success).toBe(false);
    expect(keySchema.safeParse('test_org').success).toBe(false);
  });

  it('requires trimmed non-empty names and titles up to 200 characters', () => {
    expect(nameSchema.safeParse('  ').success).toBe(false);
    expect(nameSchema.safeParse(' Anna ').success).toBe(true);
    expect(nameSchema.safeParse('x'.repeat(201)).success).toBe(false);
    expect(titleSchema.safeParse('x'.repeat(200)).success).toBe(true);
    expect(titleSchema.safeParse('x'.repeat(201)).success).toBe(false);
  });

  it('validates optional descriptions by content and length', () => {
    expect(descriptionSchema.safeParse('ok').success).toBe(true);
    expect(descriptionSchema.safeParse(' ').success).toBe(false);
    expect(descriptionSchema.safeParse('x'.repeat(2001)).success).toBe(false);
  });

  it('slugifies name suggestions into the key alphabet', () => {
    expect(slugifyKey('Test')).toBe('test');
    expect(slugifyKey('Test Org')).toBe('test-org');
    expect(slugifyKey('  Héllo, World!! ')).toBe('hello-world');
    expect(slugifyKey('---a b---')).toBe('a-b');
    expect(slugifyKey('x'.repeat(40))).toBe('x'.repeat(32));
    expect(slugifyKey('')).toBe('');
  });
});
