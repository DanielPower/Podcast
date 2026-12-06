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

export async function createUser(db: Db, name: string): Promise<User> {
  const row = await db.get<{ id: number }>('INSERT INTO users (name, created_at) VALUES (?, ?) RETURNING id', name, now());
  return { id: row!.id, name };
}

export function findUser(db: Db, name: string): Promise<User | undefined> {
  return db.get<User>('SELECT id, name FROM users WHERE name = ?', name);
}

export async function createToken(db: Db, userId: number, label?: string): Promise<string> {
  const token = generateToken();
  await db.run('INSERT INTO api_tokens (user_id, token_hash, label, created_at) VALUES (?, ?, ?, ?)',
    userId, hashToken(token), label ?? null, now());
  return token;
}

/** The user a bearer token belongs to, or undefined if it's unknown or revoked. */
export async function authenticate(db: Db, token: string): Promise<User | undefined> {
  if (!token.startsWith(TOKEN_PREFIX)) return undefined;
  const row = await db.get<{ tokenId: number; lastUsedAt: number | null; id: number; name: string }>(`
    SELECT t.id AS "tokenId", t.last_used_at AS "lastUsedAt", u.id, u.name
    FROM api_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ? AND t.revoked_at IS NULL
  `, hashToken(token));
  if (!row) return undefined;
  // Record use at most once a minute, so busy clients don't turn every read into a write.
  const time = now();
  if (row.lastUsedAt === null || time - row.lastUsedAt > 60_000) {
    await db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', time, row.tokenId);
  }
  return { id: row.id, name: row.name };
}
