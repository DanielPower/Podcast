import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.ts';
import { now, type Db } from './db.ts';
import { log } from './log.ts';
import { probe } from './media.ts';

const MAX_ATTEMPTS = 4;

interface Job {
  id: number;
  feedId: number;
  url: string;
  attempts: number;
}

/** Takes the next episode waiting for download and marks it in progress, or returns undefined. */
export function claimDownload(db: Db): Job | undefined {
  const job = db.prepare(`
    SELECT id, feed_id AS feedId, enclosure_url AS url, audio_attempts AS attempts FROM episodes
    WHERE audio_status = 'pending' AND next_attempt_at <= ?
    ORDER BY priority DESC, published_at DESC LIMIT 1
  `).get(now()) as Job | undefined;
  if (!job) return undefined;
  db.prepare(`UPDATE episodes SET audio_status = 'downloading' WHERE id = ?`).run(job.id);
  return job;
}

const EXTENSIONS: Record<string, string> = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac',
};

/** Downloads one episode's audio into the media folder and records its size, hash and duration. */
export async function downloadEpisode(db: Db, config: Config, job: Job): Promise<void> {
  const dir = join(config.mediaDir, String(job.feedId));
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `${job.id}.part`);
  try {
    const response = await fetch(job.url, {
      headers: { 'User-Agent': config.userAgent },
      redirect: 'follow',
      signal: AbortSignal.timeout(60 * 60_000),
    });
    if (!response.ok || !response.body) throw new Error(`Audio returned HTTP ${response.status}`);
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? 'audio/mpeg';
    const extension = EXTENSIONS[type] ?? (/\.(mp3|m4a|aac|ogg|opus|wav|flac)(\?|$)/i.exec(job.url)?.[1]?.toLowerCase() ?? 'mp3');
    const hash = createHash('sha256');
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), hasher, createWriteStream(temp));
    const path = join(dir, `${job.id}.${extension}`);
    await rename(temp, path);
    const { size } = await stat(path);
    const { durationMs } = await probe(path);
    db.prepare(`
      UPDATE episodes SET audio_status = 'ready', audio_path = ?, audio_bytes = ?, audio_sha256 = ?, audio_type = ?,
        duration_ms = ?, audio_error = NULL, analysis_status = 'pending', analysis_attempts = 0, next_attempt_at = 0
      WHERE id = ?
    `).run(path, size, hash.digest('hex'), type.startsWith('audio/') ? type : 'audio/mpeg', durationMs, job.id);
    log.info('download', `Episode ${job.id}: ${(size / 1_048_576).toFixed(1)} MB`);
  } catch (error) {
    await rm(temp, { force: true });
    const attempts = job.attempts + 1;
    const message = error instanceof Error ? error.message : String(error);
    const failed = attempts >= MAX_ATTEMPTS;
    db.prepare(`UPDATE episodes SET audio_status = ?, audio_error = ?, audio_attempts = ?, next_attempt_at = ? WHERE id = ?`)
      .run(failed ? 'failed' : 'pending', message, attempts, now() + backoff(attempts), job.id);
    log.warn('download', `Episode ${job.id} attempt ${attempts} failed: ${message}`);
  }
}

/** 1, 4, 16 minutes between retries. */
export function backoff(attempts: number): number {
  return 60_000 * 4 ** Math.max(0, attempts - 1);
}
