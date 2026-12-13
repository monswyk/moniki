import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../../src/server/auth/password.js';

describe('password hashing (argon2id)', () => {
  it('produces an argon2id encoded hash that verifies', async () => {
    const hash = await hashPassword('correct-horse-battery');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'correct-horse-battery')).toBe(true);
  }, 30_000);

  it('rejects a wrong password', async () => {
    const hash = await hashPassword('correct-horse-battery');
    expect(await verifyPassword(hash, 'almost-right')).toBe(false);
  }, 30_000);

  it('a malformed hash never verifies and never throws', async () => {
    expect(await verifyPassword('argon2id-placeholder', 'anything')).toBe(false);
  });

  it('salts per call: the same password hashes differently every time', async () => {
    const [first, second] = await Promise.all([
      hashPassword('same-password'),
      hashPassword('same-password'),
    ]);
    expect(first).not.toBe(second);
  }, 30_000);
});
