import { now, type Db } from './db.ts';
import { normalizeFeedUrl } from './feeds.ts';

/**
 * What the app sees for one episode:
 * - unknown: the server hasn't seen this GUID in the feed
 * - not_requested: known, but nobody asked for its audio yet
 * - downloading: the server is fetching the audio
 * - failed: the server couldn't get the audio
 * - analysing: audio ready to download; ads not found yet
 * - ready: audio and ad chapters ready
 * - analysis_failed: audio ready, but ad detection gave up
 */
export type EpisodeStatus = 'unknown' | 'not_requested' | 'downloading' | 'failed' | 'analysing' | 'ready' | 'analysis_failed';

export interface EpisodeView {
  id: number | null;
  feedUrl: string;
  guid: string;
  status: EpisodeStatus;
  audio: { url: string; bytes: number; sha256: string; type: string; durationMs: number | null } | null;
  chapters: { url: string; version: number; ads: number } | null;
  error: string | null;
}

interface Row {
  id: number;
  guid: string;
  feedUrl: string;
  audioStatus: string;
  audioBytes: number | null;
  audioSha256: string | null;
  audioType: string | null;
  durationMs: number | null;
  audioError: string | null;
  analysisStatus: string;
  analysisError: string | null;
  chaptersVersion: number | null;
  ads: number;
}

const SELECT = `
  SELECT e.id, e.guid, f.url AS "feedUrl", e.audio_status AS "audioStatus", e.audio_bytes AS "audioBytes",
    e.audio_sha256 AS "audioSha256", e.audio_type AS "audioType", e.duration_ms AS "durationMs", e.audio_error AS "audioError",
    e.analysis_status AS "analysisStatus", e.analysis_error AS "analysisError", c.version AS "chaptersVersion",
    (SELECT COUNT(*) FROM ad_segments a WHERE a.episode_id = e.id) AS ads
  FROM episodes e JOIN feeds f ON f.id = e.feed_id LEFT JOIN chapters c ON c.episode_id = e.id
`;

function statusOf(row: Row): EpisodeStatus {
  switch (row.audioStatus) {
    case 'pending':
    case 'downloading':
      return 'downloading';
    case 'failed':
      return 'failed';
    case 'ready':
      if (row.analysisStatus === 'ready') return 'ready';
      if (row.analysisStatus === 'failed') return 'analysis_failed';
      return 'analysing';
    default:
      return 'not_requested';
  }
}

export function toView(row: Row): EpisodeView {
  const status = statusOf(row);
  const audioReady = row.audioStatus === 'ready' && row.audioBytes !== null && row.audioSha256 !== null;
  return {
    id: row.id,
    feedUrl: row.feedUrl,
    guid: row.guid,
    status,
    audio: audioReady
      ? { url: `/v1/episodes/${row.id}/audio`, bytes: row.audioBytes!, sha256: row.audioSha256!, type: row.audioType ?? 'audio/mpeg', durationMs: row.durationMs }
      : null,
    chapters: row.chaptersVersion !== null && row.analysisStatus === 'ready'
      ? { url: `/v1/episodes/${row.id}/chapters`, version: row.chaptersVersion, ads: row.ads }
      : null,
    error: status === 'failed' ? row.audioError : status === 'analysis_failed' ? row.analysisError : null,
  };
}

export async function findEpisode(db: Db, feedUrl: string, guid: string): Promise<EpisodeView | undefined> {
  let normalized: string;
  try {
    normalized = normalizeFeedUrl(feedUrl);
  } catch {
    return undefined;
  }
  const row = await db.get<Row>(`${SELECT} WHERE f.url = ? AND e.guid = ?`, normalized, guid);
  return row ? toView(row) : undefined;
}

export async function episodeById(db: Db, id: number): Promise<EpisodeView | undefined> {
  const row = await db.get<Row>(`${SELECT} WHERE e.id = ?`, id);
  return row ? toView(row) : undefined;
}

export function unknownView(feedUrl: string, guid: string): EpisodeView {
  return { id: null, feedUrl, guid, status: 'unknown', audio: null, chapters: null, error: null };
}

/** Notes that someone used the episode, which keeps its audio from being evicted. */
export async function touch(db: Db, id: number): Promise<void> {
  await db.run('UPDATE episodes SET last_accessed_at = ? WHERE id = ?', now(), id);
}
