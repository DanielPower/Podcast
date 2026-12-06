import { createHash, randomBytes } from 'node:crypto';
import { now, type Db } from './db.ts';

export interface User {
  id: number;
  name: string;
}

const TOKEN_PREFIX = 'psk_';

/** A new random API token. Only its hash is stored, so this is the one time it can be shown. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** Tokens are 256 random bits, so a plain SHA-256 is enough; no slow hash is needed. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createUser(db: Db, name: string): User {
  const result = db.prepare('INSERT INTO users (name, created_at) VALUES (?, ?)').run(name, now());
  return { id: Number(result.lastInsertRowid), name };
}

export function findUser(db: Db, name: string): User | undefined {
  return db.prepare('SELECT id, name FROM users WHERE name = ?').get(name) as User | undefined;
}

export function createToken(db: Db, userId: number, label?: string): string {
  const token = generateToken();
  db.prepare('INSERT INTO api_tokens (user_id, token_hash, label, created_at) VALUES (?, ?, ?, ?)')
    .run(userId, hashToken(token), label ?? null, now());
  return token;
}

/** The user a bearer token belongs to, or undefined if it's unknown or revoked. */
export function authenticate(db: Db, token: string): User | undefined {
  if (!token.startsWith(TOKEN_PREFIX)) return undefined;
  const row = db.prepare(`
    SELECT t.id AS tokenId, t.last_used_at AS lastUsedAt, u.id, u.name
    FROM api_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ? AND t.revoked_at IS NULL
  `).get(hashToken(token)) as { tokenId: number; lastUsedAt: number | null; id: number; name: string } | undefined;
  if (!row) return undefined;
  // Record use at most once a minute, so busy clients don't turn every read into a write.
  const time = now();
  if (row.lastUsedAt === null || time - row.lastUsedAt > 60_000) {
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(time, row.tokenId);
  }
  return { id: row.id, name: row.name };
}
