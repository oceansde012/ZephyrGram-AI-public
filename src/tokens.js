import { createHash, randomBytes } from 'node:crypto';

export const TOKEN_PREFIX = 'zgai_';

/** Generate a new API token (shown to the user once; only the hash is stored). */
export function generateToken() {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** Tokens are 256-bit random, so a peppered SHA-256 is sufficient (no slow KDF needed). */
export function hashToken(token, pepper = '') {
  return createHash('sha256').update(pepper).update('\0').update(token).digest('hex');
}
