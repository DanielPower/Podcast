import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

/**
 * Schema migrations, applied in order. Each runs once; the count applied is kept in
 * `PRAGMA user_version`. Only ever append.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE feeds (
    id INTEGER PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    title TEXT,
    etag TEXT,
    last_modified TEXT,
    -- 0 until the first successful fetch; that fetch doesn't auto-download the back catalogue.
    initialized INTEGER NOT NULL DEFAULT 0,
    last_checked_at INTEGER,
    next_check_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
  CREATE TABLE subscriptions (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, feed_id)
  );
  CREATE TABLE episodes (
    id INTEGER PRIMARY KEY,
    feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    guid TEXT NOT NULL,
    title TEXT,
    description TEXT,
    enclosure_url TEXT NOT NULL,
    published_at INTEGER,
    chapters_url TEXT,
    -- Whether anyone wants the audio: new releases of followed feeds, and episodes the app requests.
    wanted INTEGER NOT NULL DEFAULT 0,
    priority INTEGER NOT NULL DEFAULT 0,
    -- none | pending | downloading | ready | failed | evicted
    audio_status TEXT NOT NULL DEFAULT 'none',
    audio_path TEXT,
    audio_bytes INTEGER,
    audio_sha256 TEXT,
    audio_type TEXT,
    duration_ms INTEGER,
    audio_error TEXT,
    audio_attempts INTEGER NOT NULL DEFAULT 0,
    -- none | pending | running | ready | failed
    analysis_status TEXT NOT NULL DEFAULT 'none',
    analysis_error TEXT,
    analysis_attempts INTEGER NOT NULL DEFAULT 0,
    analysis_version TEXT,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_accessed_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (feed_id, guid)
  );
  CREATE INDEX episodes_audio_work ON episodes (audio_status, next_attempt_at);
  CREATE INDEX episodes_analysis_work ON episodes (analysis_status, next_attempt_at);
  CREATE TABLE transcripts (
    episode_id INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    segments TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE ad_segments (
    id INTEGER PRIMARY KEY,
    episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    sponsor TEXT,
    confidence REAL,
    analysis_version TEXT NOT NULL
  );
  CREATE INDEX ad_segments_episode ON ad_segments (episode_id);
  CREATE TABLE chapters (
    episode_id INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  `,
];

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function now(): number {
  return Date.now();
}

/** Runs [fn] in a transaction, rolling back if it throws. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
