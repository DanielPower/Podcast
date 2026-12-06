import type { Config } from './config.ts';
import { mergeChapters, parseChaptersJson, type SourceChapter } from './chapters.ts';
import { now, transaction, type Db } from './db.ts';
import { detectAds, PROMPT_VERSION } from './detect.ts';
import { backoff } from './download.ts';
import { log } from './log.ts';
import { detectSilences, probe } from './media.ts';
import { refineAds } from './refine.ts';
import { transcribe, type Segment } from './transcribe.ts';

const MAX_ATTEMPTS = 3;

interface Job {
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

export function claimAnalysis(db: Db): Job | undefined {
  const job = db.prepare(`
    SELECT id, audio_path AS path, duration_ms AS durationMs, description, chapters_url AS chaptersUrl, analysis_attempts AS attempts
    FROM episodes
    WHERE analysis_status = 'pending' AND audio_status = 'ready' AND next_attempt_at <= ?
    ORDER BY priority DESC, published_at DESC LIMIT 1
  `).get(now()) as Job | undefined;
  if (!job) return undefined;
  db.prepare(`UPDATE episodes SET analysis_status = 'running' WHERE id = ?`).run(job.id);
  return job;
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

function loadTranscript(db: Db, episodeId: number, model: string): Segment[] | undefined {
  const row = db.prepare('SELECT segments FROM transcripts WHERE episode_id = ? AND model = ?').get(episodeId, model) as { segments: string } | undefined;
  return row ? JSON.parse(row.segments) as Segment[] : undefined;
}

/** Transcribes an episode (or reuses its transcript), finds its ads and stores the merged chapters. */
export async function analyseEpisode(db: Db, config: Config, job: Job): Promise<{ ads: number }> {
  const info = await probe(job.path);
  const durationMs = info.durationMs ?? job.durationMs;
  if (!durationMs) throw new Error('Unknown duration');
  let segments = loadTranscript(db, job.id, config.transcribeModel);
  if (!segments) {
    const started = Date.now();
    segments = await transcribe(config, job.path, durationMs);
    db.prepare('INSERT OR REPLACE INTO transcripts (episode_id, model, segments, created_at) VALUES (?, ?, ?, ?)')
      .run(job.id, config.transcribeModel, JSON.stringify(segments), now());
    log.info('analysis', `Episode ${job.id}: transcribed ${Math.round(durationMs / 60_000)} min in ${Math.round((Date.now() - started) / 1000)} s`);
  }
  const raw = await detectAds(config, segments, job.description);
  const silences = await detectSilences(job.path);
  const ads = refineAds(raw, silences, durationMs);
  const chapters = mergeChapters(await sourceChapters(config, job, info.chapters), ads, durationMs);
  const version = analysisVersion(config);
  transaction(db, () => {
    db.prepare('DELETE FROM ad_segments WHERE episode_id = ?').run(job.id);
    const insert = db.prepare('INSERT INTO ad_segments (episode_id, start_ms, end_ms, sponsor, confidence, analysis_version) VALUES (?, ?, ?, ?, ?, ?)');
    for (const ad of ads) insert.run(job.id, ad.startMs, ad.endMs, ad.sponsor, ad.confidence, version);
    const previous = db.prepare('SELECT version FROM chapters WHERE episode_id = ?').get(job.id) as { version: number } | undefined;
    db.prepare('INSERT OR REPLACE INTO chapters (episode_id, version, json) VALUES (?, ?, ?)')
      .run(job.id, (previous?.version ?? 0) + 1, JSON.stringify({ version: '1.2.0', chapters }));
    db.prepare(`UPDATE episodes SET analysis_status = 'ready', analysis_error = NULL, analysis_version = ?, duration_ms = ? WHERE id = ?`)
      .run(version, durationMs, job.id);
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
    db.prepare(`UPDATE episodes SET analysis_status = ?, analysis_error = ?, analysis_attempts = ?, next_attempt_at = ? WHERE id = ?`)
      .run(attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', message, attempts, now() + backoff(attempts), job.id);
    log.warn('analysis', `Episode ${job.id} attempt ${attempts} failed: ${message}`);
  }
}
