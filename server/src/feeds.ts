import { XMLParser } from 'fast-xml-parser';
import { now, type Db } from './db.ts';

export interface ParsedEpisode {
  guid: string;
  title: string | null;
  description: string | null;
  enclosureUrl: string;
  publishedAt: number | null;
  chaptersUrl: string | null;
}

export interface ParsedFeed {
  title: string | null;
  episodes: ParsedEpisode[];
}

/**
 * The form feed URLs are stored and matched in, so the app and server agree on a feed even if
 * the scheme or host case differs. Paths and queries are kept as they are.
 */
export function normalizeFeedUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported feed URL: ${raw}`);
  url.hash = '';
  return url.toString();
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  trimValues: true,
  isArray: (name) => name === 'item',
  processEntities: true,
});

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return text(value[0]);
  if (typeof value === 'object' && '#text' in value) return text((value as Record<string, unknown>)['#text']);
  return null;
}

function attr(value: unknown, name: string): string | null {
  if (Array.isArray(value)) value = value[0];
  if (value && typeof value === 'object') return text((value as Record<string, unknown>)[`@_${name}`]);
  return null;
}

/** Parses an RSS feed. Items without an enclosure are skipped; the GUID falls back to the audio URL, as in the app. */
export function parseFeed(xml: string): ParsedFeed {
  const doc = parser.parse(xml) as { rss?: { channel?: Record<string, unknown> } };
  const channel = doc.rss?.channel;
  if (!channel) throw new Error('Not an RSS feed');
  const items = (channel.item as Record<string, unknown>[] | undefined) ?? [];
  const episodes: ParsedEpisode[] = [];
  for (const item of items) {
    const enclosureUrl = attr(item.enclosure, 'url');
    if (!enclosureUrl) continue;
    const pubDate = text(item.pubDate);
    const published = pubDate ? Date.parse(pubDate) : Number.NaN;
    episodes.push({
      guid: text(item.guid) ?? enclosureUrl,
      title: text(item.title),
      description: text(item['content:encoded']) ?? text(item.description) ?? text(item['itunes:summary']),
      enclosureUrl,
      publishedAt: Number.isFinite(published) ? published : null,
      chaptersUrl: attr(item['podcast:chapters'], 'url'),
    });
  }
  return { title: text(channel.title), episodes };
}

export interface FetchResult {
  status: 'ok' | 'not-modified';
  feed?: ParsedFeed;
  etag?: string | null;
  lastModified?: string | null;
}

export async function fetchFeed(
  url: string,
  userAgent: string,
  cache: { etag?: string | null; lastModified?: string | null } = {},
): Promise<FetchResult> {
  const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/rss+xml, application/xml, text/xml, */*' };
  if (cache.etag) headers['If-None-Match'] = cache.etag;
  if (cache.lastModified) headers['If-Modified-Since'] = cache.lastModified;
  const response = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(60_000) });
  if (response.status === 304) return { status: 'not-modified' };
  if (!response.ok) throw new Error(`Feed returned HTTP ${response.status}`);
  return {
    status: 'ok',
    feed: parseFeed(await response.text()),
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
  };
}

/** The feed's row id, creating it if it's new. */
export async function ensureFeed(db: Db, url: string): Promise<number> {
  const normalized = normalizeFeedUrl(url);
  await db.run('INSERT INTO feeds (url) VALUES (?) ON CONFLICT (url) DO NOTHING', normalized);
  const row = await db.get<{ id: number }>('SELECT id FROM feeds WHERE url = ?', normalized);
  return row!.id;
}

/**
 * Stores a fetched feed's episodes. On the first fetch only the newest episode is marked wanted,
 * matching the app, which downloads only the newest episode on subscribe. After that every new
 * episode is wanted, so it's ready before the app asks.
 */
export function storeFeed(db: Db, feedId: number, feed: ParsedFeed, cache: { etag?: string | null; lastModified?: string | null }): Promise<number[]> {
  return db.transaction(async (tx) => {
    const state = await tx.get<{ initialized: number }>('SELECT initialized FROM feeds WHERE id = ? FOR UPDATE', feedId);
    const created: number[] = [];
    for (const episode of feed.episodes) {
      const row = await tx.get<{ id: number }>('SELECT id FROM episodes WHERE feed_id = ? AND guid = ?', feedId, episode.guid);
      if (row) {
        // Metadata can change after release (fixed titles, chapters added later). The enclosure URL is
        // only updated while we don't hold the audio, so a stored file always matches its row.
        await tx.run(`
          UPDATE episodes SET title = ?, description = ?, published_at = ?, chapters_url = ?,
            enclosure_url = CASE WHEN audio_status IN ('none', 'failed', 'evicted') THEN ? ELSE enclosure_url END
          WHERE id = ?
        `, episode.title, episode.description, episode.publishedAt, episode.chaptersUrl, episode.enclosureUrl, row.id);
      } else {
        const inserted = await tx.get<{ id: number }>(`
          INSERT INTO episodes (feed_id, guid, title, description, enclosure_url, published_at, chapters_url, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id
        `, feedId, episode.guid, episode.title, episode.description, episode.enclosureUrl, episode.publishedAt, episode.chaptersUrl, now());
        created.push(inserted!.id);
      }
    }
    if (state?.initialized) {
      for (const id of created) await markWanted(tx, id, 0);
    } else {
      const newest = await tx.get<{ id: number }>('SELECT id FROM episodes WHERE feed_id = ? ORDER BY published_at DESC NULLS LAST, id DESC LIMIT 1', feedId);
      if (newest) await markWanted(tx, newest.id, 0);
    }
    await tx.run('UPDATE feeds SET title = COALESCE(?, title), etag = ?, last_modified = ?, initialized = 1, last_error = NULL WHERE id = ?',
      feed.title, cache.etag ?? null, cache.lastModified ?? null, feedId);
    return created;
  });
}

/** Queues an episode's audio for download if it isn't already held or on the way. */
export async function markWanted(db: Db, episodeId: number, priority: number): Promise<void> {
  await db.run(`
    UPDATE episodes SET
      wanted = 1,
      priority = GREATEST(priority, ?),
      last_accessed_at = ?,
      audio_status = CASE WHEN audio_status IN ('none', 'evicted') THEN 'pending' ELSE audio_status END,
      next_attempt_at = CASE WHEN audio_status IN ('none', 'evicted') THEN 0 ELSE next_attempt_at END
    WHERE id = ?
  `, priority, now(), episodeId);
}

/** Replaces a user's subscriptions with [urls]. Returns the ids of feeds that are new to the server. */
export function setSubscriptions(db: Db, userId: number, urls: string[]): Promise<{ feedIds: number[]; added: number[] }> {
  return db.transaction(async (tx) => {
    const feedIds: number[] = [];
    for (const url of urls) {
      const id = await ensureFeed(tx, url);
      if (!feedIds.includes(id)) feedIds.push(id);
    }
    const rows = await tx.all<{ feed_id: number }>('SELECT feed_id FROM subscriptions WHERE user_id = ?', userId);
    const before = new Set(rows.map((r) => r.feed_id));
    const keep = new Set(feedIds);
    for (const id of before) if (!keep.has(id)) await tx.run('DELETE FROM subscriptions WHERE user_id = ? AND feed_id = ?', userId, id);
    const added: number[] = [];
    for (const id of feedIds) {
      if (!before.has(id)) {
        await tx.run('INSERT INTO subscriptions (user_id, feed_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', userId, id, now());
        // Fetch newly followed feeds soon rather than on their old schedule.
        await tx.run('UPDATE feeds SET next_check_at = 0 WHERE id = ?', id);
        added.push(id);
      }
    }
    return { feedIds, added };
  });
}
