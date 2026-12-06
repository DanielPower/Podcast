import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { authenticate, type User } from './auth.ts';
import type { Config } from './config.ts';
import { now, type Db } from './db.ts';
import { ensureFeed, markWanted, normalizeFeedUrl, setSubscriptions } from './feeds.ts';
import { episodeById, findEpisode, touch, unknownView } from './episodes.ts';
import { log } from './log.ts';
import { refreshFeed } from './poller.ts';

type Env = { Variables: { user: User } };

export interface ApiDeps {
  db: Db;
  config: Config;
  /** Fetches a feed now; swapped out in tests. */
  refresh?: (feedId: number) => Promise<void>;
}

const MAX_LOOKUP = 200;
const REQUEST_PRIORITY = 10;

export function createApi({ db, config, refresh }: ApiDeps): Hono<Env> {
  const refreshNow = refresh ?? ((feedId: number) => refreshFeed(db, config, feedId));
  const app = new Hono<Env>();

  app.get('/v1/health', (c) => c.json({ ok: true }));

  app.use('/v1/*', async (c, next) => {
    const header = c.req.header('Authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    const user = match ? await authenticate(db, match[1]!) : undefined;
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    c.set('user', user);
    await next();
  });

  app.get('/v1/me', async (c) => {
    const user = c.get('user');
    const row = await db.get<{ count: number }>('SELECT COUNT(*) AS count FROM subscriptions WHERE user_id = ?', user.id);
    return c.json({ name: user.name, subscriptions: row!.count });
  });

  app.put('/v1/subscriptions', async (c) => {
    const body = await c.req.json().catch(() => null) as { feeds?: unknown } | null;
    if (!body || !Array.isArray(body.feeds)) return c.json({ error: 'Expected {"feeds": [{"url": ...}]}' }, 400);
    const urls: string[] = [];
    for (const feed of body.feeds) {
      const url = typeof feed === 'string' ? feed : (feed as { url?: unknown })?.url;
      if (typeof url !== 'string') return c.json({ error: 'Each feed needs a url' }, 400);
      try {
        normalizeFeedUrl(url);
      } catch {
        return c.json({ error: `Invalid feed URL: ${url}` }, 400);
      }
      urls.push(url);
    }
    const { feedIds, added } = await setSubscriptions(db, c.get('user').id, urls);
    return c.json({ subscriptions: feedIds.length, added: added.length });
  });

  app.post('/v1/episodes/lookup', async (c) => {
    const body = await c.req.json().catch(() => null) as { items?: unknown } | null;
    if (!body || !Array.isArray(body.items)) return c.json({ error: 'Expected {"items": [{"feedUrl", "guid"}]}' }, 400);
    if (body.items.length > MAX_LOOKUP) return c.json({ error: `At most ${MAX_LOOKUP} items` }, 400);
    const items = [];
    for (const raw of body.items) {
      const { feedUrl, guid } = (raw ?? {}) as { feedUrl?: unknown; guid?: unknown };
      if (typeof feedUrl !== 'string' || typeof guid !== 'string') return c.json({ error: 'Each item needs feedUrl and guid' }, 400);
      items.push((await findEpisode(db, feedUrl, guid)) ?? unknownView(feedUrl, guid));
    }
    return c.json({ items });
  });

  /** Asks for an episode's audio (and so its analysis). Fetches the feed first if the GUID is new to the server. */
  app.post('/v1/episodes/request', async (c) => {
    const body = await c.req.json().catch(() => null) as { feedUrl?: unknown; guid?: unknown } | null;
    if (typeof body?.feedUrl !== 'string' || typeof body.guid !== 'string') return c.json({ error: 'Expected {"feedUrl", "guid"}' }, 400);
    const { feedUrl, guid } = body as { feedUrl: string; guid: string };
    let feedId: number;
    try {
      feedId = await ensureFeed(db, feedUrl);
    } catch {
      return c.json({ error: 'Invalid feed URL' }, 400);
    }
    let episode = await findEpisode(db, feedUrl, guid);
    if (!episode) {
      const feed = await db.get<{ checked: number | null }>('SELECT last_checked_at AS checked FROM feeds WHERE id = ?', feedId);
      // Don't refetch a feed more than once a minute however often the app asks.
      if (!feed || feed.checked === null || now() - feed.checked > 60_000) {
        try {
          await refreshNow(feedId);
        } catch (error) {
          log.warn('api', `Couldn't fetch ${feedUrl}: ${error instanceof Error ? error.message : String(error)}`);
          return c.json({ error: 'The server could not fetch this feed' }, 502);
        }
      }
      episode = await findEpisode(db, feedUrl, guid);
      if (!episode) return c.json(unknownView(feedUrl, guid), 404);
    }
    await markWanted(db, episode.id!, REQUEST_PRIORITY);
    return c.json(await episodeById(db, episode.id!));
  });

  app.get('/v1/episodes/:id/chapters', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id)) return c.json({ error: 'not found' }, 404);
    const row = await db.get<{ version: number; json: string }>('SELECT version, json FROM chapters WHERE episode_id = ?', id);
    if (!row) return c.json({ error: 'not found' }, 404);
    c.header('ETag', `"${row.version}"`);
    c.header('Content-Type', 'application/json+chapters');
    return c.body(row.json);
  });

  app.get('/v1/episodes/:id/audio', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id)) return c.json({ error: 'not found' }, 404);
    const row = await db.get<{ path: string; type: string | null; sha: string }>(
      `SELECT audio_path AS path, audio_type AS type, audio_sha256 AS sha FROM episodes WHERE id = ? AND audio_status = 'ready'`, id);
    if (!row) return c.json({ error: 'not found' }, 404);
    let size: number;
    try {
      size = (await stat(row.path)).size;
    } catch {
      return c.json({ error: 'not found' }, 404);
    }
    await touch(db, id);
    c.header('Accept-Ranges', 'bytes');
    c.header('ETag', `"${row.sha}"`);
    c.header('Content-Type', row.type ?? 'audio/mpeg');
    const range = parseRange(c.req.header('Range'), size);
    if (range === 'invalid') {
      c.header('Content-Range', `bytes */${size}`);
      return c.body(null, 416);
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    c.header('Content-Length', String(end - start + 1));
    if (range) c.header('Content-Range', `bytes ${start}-${end}/${size}`);
    if (c.req.method === 'HEAD') return c.body(null, range ? 206 : 200);
    const stream = Readable.toWeb(createReadStream(row.path, { start, end })) as ReadableStream;
    return c.body(stream, range ? 206 : 200);
  });

  return app;
}

/** One `bytes=` range, or null for the whole file. Multiple ranges aren't supported. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const [, from, to] = match;
  let start: number;
  let end: number;
  if (from === '') {
    if (to === '') return 'invalid';
    start = Math.max(0, size - Number(to));
    end = size - 1;
  } else {
    start = Number(from);
    end = to === '' ? size - 1 : Math.min(Number(to), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}
