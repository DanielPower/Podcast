import type { Config } from './config.ts';
import { now, type Db } from './db.ts';
import { fetchFeed, storeFeed } from './feeds.ts';
import { log } from './log.ts';

/** Fetches one feed now and stores what's new. Errors are recorded on the feed and rethrown. */
export async function refreshFeed(db: Db, config: Config, feedId: number): Promise<void> {
  const feed = await db.get<{ url: string; etag: string | null; lastModified: string | null }>(
    'SELECT url, etag, last_modified AS "lastModified" FROM feeds WHERE id = ?', feedId);
  if (!feed) throw new Error(`No feed ${feedId}`);
  const nextCheck = now() + config.pollMinutes * 60_000;
  try {
    const result = await fetchFeed(feed.url, config.userAgent, feed);
    if (result.status === 'ok' && result.feed) {
      const created = await storeFeed(db, feedId, result.feed, result);
      if (created.length > 0) log.info('feed', `${created.length} new episode(s) in ${feed.url}`);
    }
    await db.run('UPDATE feeds SET last_checked_at = ?, next_check_at = ?, last_error = NULL WHERE id = ?', now(), nextCheck, feedId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.run('UPDATE feeds SET last_checked_at = ?, next_check_at = ?, last_error = ? WHERE id = ?', now(), nextCheck, message, feedId);
    throw error;
  }
}

/** Feeds someone follows that are due for a check. */
async function dueFeeds(db: Db): Promise<number[]> {
  const rows = await db.all<{ id: number }>(`
    SELECT f.id FROM feeds f
    WHERE f.next_check_at <= ? AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.feed_id = f.id)
    ORDER BY f.next_check_at LIMIT 20
  `, now());
  return rows.map((r) => r.id);
}

/** Polls followed feeds forever, a few at a time. */
export async function runPoller(db: Db, config: Config, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    let due: number[];
    try {
      due = await dueFeeds(db);
    } catch (error) {
      log.error('feed', `Couldn't list due feeds: ${error instanceof Error ? error.message : String(error)}`);
      await sleep(30_000, signal);
      continue;
    }
    await Promise.all(due.map((id) => refreshFeed(db, config, id).catch((error: unknown) => {
      log.warn('feed', `Feed ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
    })));
    if (due.length === 0) await sleep(15_000, signal);
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}
