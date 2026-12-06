import type { Config } from './config.ts';
import { mergeChapters, parseChaptersJson, type SourceChapter } from './chapters.ts';
import { now, type Db } from './db.ts';
import { detectAds, PROMPT_VERSION } from './detect.ts';
import { backoff } from './download.ts';
import { log } from './log.ts';
import { detectSilences, probe } from './media.ts';
import { refineAds } from './refine.ts';
import { transcribe, type Segment } from './transcribe.ts';

const MAX_ATTEMPTS = 3;

export interface Job {
  id: number;
  path: string;
  durationMs: number | null;
  description: string | null;
  chaptersUrl: string | null;
  attempts: number;
}

export function analysisVersion(config: Config): string {
  return `${config.transcribeModel}|${config.chatModel}|prompt${PROMPT_VERSION}`;
}

export const JOB_COLUMNS = `id, audio_path AS path, duration_ms AS "durationMs", description, chapters_url AS "chaptersUrl", analysis_attempts AS attempts`;

export function claimAnalysis(db: Db): Promise<Job | undefined> {
  return db.get<Job>(`
    UPDATE episodes SET analysis_status = 'running', analysis_stage = 'transcribing', analysis_started_at = ?
    WHERE id = (
      SELECT id FROM episodes
      WHERE analysis_status = 'pending' AND audio_status = 'ready' AND next_attempt_at <= ?
      ORDER BY priority DESC, published_at DESC NULLS LAST LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING ${JOB_COLUMNS}
  `, now(), now());
}

/** The episode's own chapters: its podcast:chapters JSON if it has one, else chapters embedded in the file. */
async function sourceChapters(config: Config, job: Job, embedded: SourceChapter[]): Promise<SourceChapter[]> {
  if (job.chaptersUrl) {
    try {
      const response = await fetch(job.chaptersUrl, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(60_000) });
      if (response.ok) {
        const chapters = parseChaptersJson(await response.json());
        if (chapters.length > 0) return chapters;
      }
    } catch (error) {
      log.warn('analysis', `Episode ${job.id}: chapters JSON unavailable (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return embedded;
}

async function loadTranscript(db: Db, episodeId: number, model: string): Promise<Segment[] | undefined> {
  const row = await db.get<{ segments: string }>('SELECT segments FROM transcripts WHERE episode_id = ? AND model = ?', episodeId, model);
  return row ? JSON.parse(row.segments) as Segment[] : undefined;
}

/** Transcribes an episode (or reuses its transcript), finds its ads and stores the merged chapters. */
export async function analyseEpisode(db: Db, config: Config, job: Job): Promise<{ ads: number }> {
  const info = await probe(job.path);
  const durationMs = info.durationMs ?? job.durationMs;
  if (!durationMs) throw new Error('Unknown duration');
  let segments = await loadTranscript(db, job.id, config.transcribeModel);
  if (!segments) {
    const started = Date.now();
    segments = await transcribe(config, job.path, durationMs);
    await db.run(`
      INSERT INTO transcripts (episode_id, model, segments, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (episode_id) DO UPDATE SET model = EXCLUDED.model, segments = EXCLUDED.segments, created_at = EXCLUDED.created_at
    `, job.id, config.transcribeModel, JSON.stringify(segments), now());
    log.info('analysis', `Episode ${job.id}: transcribed ${Math.round(durationMs / 60_000)} min in ${Math.round((Date.now() - started) / 1000)} s`);
  }
  await db.run(`UPDATE episodes SET analysis_stage = 'detecting' WHERE id = ?`, job.id);
  const raw = await detectAds(config, segments, job.description);
  const silences = await detectSilences(job.path);
  const ads = refineAds(raw, silences, durationMs);
  const chapters = mergeChapters(await sourceChapters(config, job, info.chapters), ads, durationMs);
  const version = analysisVersion(config);
  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM ad_segments WHERE episode_id = ?', job.id);
    for (const ad of ads) {
      await tx.run('INSERT INTO ad_segments (episode_id, start_ms, end_ms, sponsor, confidence, analysis_version) VALUES (?, ?, ?, ?, ?, ?)',
        job.id, ad.startMs, ad.endMs, ad.sponsor, ad.confidence, version);
    }
    await tx.run(`
      INSERT INTO chapters (episode_id, version, json) VALUES (?, 1, ?)
      ON CONFLICT (episode_id) DO UPDATE SET version = chapters.version + 1, json = EXCLUDED.json
    `, job.id, JSON.stringify({ version: '1.2.0', chapters }));
    await tx.run(`UPDATE episodes SET analysis_status = 'ready', analysis_stage = NULL, analysis_error = NULL, analysis_version = ?, duration_ms = ?, analysed_at = ?
      WHERE id = ?`, version, durationMs, now(), job.id);
  });
  return { ads: ads.length };
}

export async function runAnalysisJob(db: Db, config: Config, job: Job): Promise<void> {
  try {
    const { ads } = await analyseEpisode(db, config, job);
    log.info('analysis', `Episode ${job.id}: ${ads} ad(s)`);
  } catch (error) {
    const attempts = job.attempts + 1;
    const message = error instanceof Error ? error.message : String(error);
    await db.run('UPDATE episodes SET analysis_status = ?, analysis_stage = NULL, analysis_error = ?, analysis_attempts = ?, next_attempt_at = ? WHERE id = ?',
      attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', message, attempts, now() + backoff(attempts), job.id);
    log.warn('analysis', `Episode ${job.id} attempt ${attempts} failed: ${message}`);
  }
}
