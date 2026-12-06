import { rm } from 'node:fs/promises';
import { claimAnalysis, runAnalysisJob } from './analysis.ts';
import type { Config } from './config.ts';
import { now, type Db } from './db.ts';
import { claimDownload, downloadEpisode } from './download.ts';
import { log } from './log.ts';
import { sleep } from './poller.ts';

/** Runs [count] loops that each take a job, run it, and wait a little when there's none. */
async function pool<T>(count: number, signal: AbortSignal, claim: () => T | undefined, work: (job: T) => Promise<void>): Promise<void> {
  const loop = async () => {
    while (!signal.aborted) {
      const job = claim();
      if (job === undefined) await sleep(5_000, signal);
      else await work(job);
    }
  };
  await Promise.all(Array.from({ length: count }, loop));
}

export function runDownloads(db: Db, config: Config, signal: AbortSignal): Promise<void> {
  return pool(config.downloadConcurrency, signal, () => claimDownload(db), (job) => downloadEpisode(db, config, job));
}

export function runAnalysis(db: Db, config: Config, signal: AbortSignal): Promise<void> {
  return pool(config.analysisConcurrency, signal, () => claimAnalysis(db), (job) => runAnalysisJob(db, config, job));
}

/** Jobs left mid-way by a crash or restart go back to waiting. */
export function resetInterrupted(db: Db): void {
  db.exec(`UPDATE episodes SET audio_status = 'pending' WHERE audio_status = 'downloading'`);
  db.exec(`UPDATE episodes SET analysis_status = 'pending' WHERE analysis_status = 'running'`);
}

/**
 * Deletes audio nobody has downloaded for [audioRetentionDays]. Transcripts and ads are small and
 * kept. An evicted episode that's requested again is downloaded and analysed afresh, since a
 * new download may carry different ads.
 */
export async function evictOldAudio(db: Db, config: Config): Promise<number> {
  const cutoff = now() - config.audioRetentionDays * 86_400_000;
  const rows = db.prepare(`
    SELECT id, audio_path AS path FROM episodes
    WHERE audio_status = 'ready' AND COALESCE(last_accessed_at, created_at) < ?
  `).all(cutoff) as { id: number; path: string }[];
  for (const row of rows) {
    await rm(row.path, { force: true });
    db.prepare(`
      UPDATE episodes SET audio_status = 'evicted', audio_path = NULL, wanted = 0, priority = 0,
        analysis_status = 'none', audio_attempts = 0, analysis_attempts = 0
      WHERE id = ?
    `).run(row.id);
    db.prepare('DELETE FROM chapters WHERE episode_id = ?').run(row.id);
    db.prepare('DELETE FROM transcripts WHERE episode_id = ?').run(row.id);
  }
  if (rows.length > 0) log.info('retention', `Deleted audio of ${rows.length} episode(s)`);
  return rows.length;
}

export async function runRetention(db: Db, config: Config, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    await evictOldAudio(db, config).catch((error: unknown) => log.error('retention', String(error)));
    await sleep(3_600_000, signal);
  }
}
