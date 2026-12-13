import argon2 from 'argon2';

/**
 * Argon2id password hashing (docs/spec/03, Authentication). The library's
 * defaults follow the current OWASP recommendation (64 MiB memory, t=3, p=4)
 * and the encoded hash embeds algorithm and parameters, so verification keeps
 * working after future parameter changes.
 */
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

/** True when `password` matches the stored hash; malformed hashes verify as false. */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}
