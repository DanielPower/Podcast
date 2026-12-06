import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { claimAnalysis } from '../src/analysis.ts';
import { createApi, parseRange } from '../src/api.ts';
import { createToken, createUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { openDb, type Db } from '../src/db.ts';
import { claimDownload } from '../src/download.ts';
import { ensureFeed, parseFeed, storeFeed } from '../src/feeds.ts';

const FEED = `<?xml version="1.0"?>
<rss xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
  <title>Test Show</title>
  <item><title>New</title><guid isPermaLink="false">ep-2</guid><pubDate>Sat, 05 Dec 2026 10:00:00 GMT</pubDate>
    <enclosure url="https://example.com/2.mp3" type="audio/mpeg" length="1"/>
    <podcast:chapters url="https://example.com/2.json" type="application/json+chapters"/>
    <content:encoded><![CDATA[<p>Sponsored by <b>Acme</b></p>]]></content:encoded></item>
  <item><title>Old</title><pubDate>Fri, 04 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://example.com/1.mp3" type="audio/mpeg"/></item>
  <item><title>No audio</title><guid>ep-0</guid></item>
</channel></rss>`;

// Each test gets its own schema in the database at TEST_DATABASE_URL (CI runs a Postgres service).
const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = { skip: DATABASE_URL ? false : 'TEST_DATABASE_URL is not set' };
const open: Db[] = [];
after(() => Promise.all(open.map((db) => db.close())));

async function setup() {
  const db = await openDb(DATABASE_URL!, `test_${process.pid}_${open.length}_${Date.now()}`);
  open.push(db);
  const config = { ...loadConfig({}), chatUrl: 'http://model', chatModel: 'm' };
  const user = await createUser(db, 'daniel');
  const token = await createToken(db, user.id);
  const refreshed: number[] = [];
  const app = createApi({ db, config, refresh: async (feedId) => {
    refreshed.push(feedId);
    await storeFeed(db, feedId, parseFeed(FEED), {});
    await db.run('UPDATE feeds SET last_checked_at = ? WHERE id = ?', Date.now(), feedId);
  } });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { db, call, refreshed, app };
}

test('feeds are parsed, with the GUID falling back to the audio URL', () => {
  const feed = parseFeed(FEED);
  assert.equal(feed.title, 'Test Show');
  assert.deepEqual(feed.episodes.map((e) => [e.guid, e.chaptersUrl]), [['ep-2', 'https://example.com/2.json'], ['https://example.com/1.mp3', null]]);
  assert.match(feed.episodes[0]!.description!, /Acme/);
});

test('requests without a valid token are refused, health is open', options, async () => {
  const { app } = await setup();
  assert.equal((await app.request('/v1/me')).status, 401);
  assert.equal((await app.request('/v1/me', { headers: { Authorization: 'Bearer psk_nope' } })).status, 401);
  assert.equal((await app.request('/v1/health')).status, 200);
});

test('me and subscriptions', options, async () => {
  const { call } = await setup();
  const put = await call('PUT', '/v1/subscriptions', { feeds: [{ url: 'HTTPS://Example.com/feed' }, 'https://example.com/feed'] });
  assert.deepEqual(await put.json(), { subscriptions: 1, added: 1 });
  assert.deepEqual(await (await call('GET', '/v1/me')).json(), { name: 'daniel', subscriptions: 1 });
  assert.deepEqual(await (await call('PUT', '/v1/subscriptions', { feeds: [] })).json(), { subscriptions: 0, added: 0 });
  assert.equal((await call('PUT', '/v1/subscriptions', { feeds: ['ftp://x'] })).status, 400);
});

test('first fetch wants only the newest episode; later ones want every new episode', options, async () => {
  const { db } = await setup();
  const feedId = await ensureFeed(db, 'https://example.com/feed');
  await storeFeed(db, feedId, parseFeed(FEED), {});
  const wanted = () => db.all<{ guid: string; s: string }>('SELECT guid, audio_status AS s FROM episodes ORDER BY id');
  assert.deepEqual((await wanted()).map((r) => r.s), ['pending', 'none']);
  await storeFeed(db, feedId, parseFeed(FEED.replace('<item><title>New', '<item><title>Newer</title><guid>ep-3</guid><enclosure url="https://example.com/3.mp3"/></item><item><title>New')), {});
  assert.deepEqual((await wanted()).map((r) => [r.guid, r.s]), [['ep-2', 'pending'], ['https://example.com/1.mp3', 'none'], ['ep-3', 'pending']]);
});

test('requesting an unknown episode fetches the feed, then queues it', options, async () => {
  const { call, refreshed } = await setup();
  const res = await call('POST', '/v1/episodes/request', { feedUrl: 'https://example.com/feed', guid: 'https://example.com/1.mp3' });
  assert.equal(res.status, 200);
  const body = await res.json() as { status: string; audio: unknown };
  assert.equal(body.status, 'downloading');
  assert.equal(body.audio, null);
  assert.equal(refreshed.length, 1);
  // A GUID that isn't in the feed: no refetch within a minute, and a 404.
  const missing = await call('POST', '/v1/episodes/request', { feedUrl: 'https://example.com/feed', guid: 'nope' });
  assert.equal(missing.status, 404);
  assert.equal(refreshed.length, 1);
});

test('lookup reports audio and chapters as they become ready, and serves byte ranges', options, async () => {
  const { db, call } = await setup();
  const feedId = await ensureFeed(db, 'https://example.com/feed');
  await storeFeed(db, feedId, parseFeed(FEED), {});
  const unknown = await (await call('POST', '/v1/episodes/lookup', { items: [{ feedUrl: 'https://example.com/feed', guid: 'x' }] })).json() as { items: { status: string }[] };
  assert.equal(unknown.items[0]!.status, 'unknown');

  const dir = mkdtempSync(join(tmpdir(), 'podcast-test-'));
  const path = join(dir, 'a.mp3');
  writeFileSync(path, Buffer.from('0123456789'));
  await db.run(`UPDATE episodes SET audio_status = 'ready', audio_path = ?, audio_bytes = 10, audio_sha256 = 'abc', audio_type = 'audio/mpeg', duration_ms = 1000, analysis_status = 'pending' WHERE guid = 'ep-2'`, path);
  const lookup = async () => (await (await call('POST', '/v1/episodes/lookup', { items: [{ feedUrl: 'https://example.com/feed', guid: 'ep-2' }] })).json() as { items: { id: number; status: string; audio: { url: string } | null; chapters: { url: string; version: number; ads: number } | null }[] }).items[0]!;
  let item = await lookup();
  assert.equal(item.status, 'analysing');
  assert.equal(item.audio?.url, `/v1/episodes/${item.id}/audio`);
  assert.equal(item.chapters, null);

  const full = await call('GET', item.audio!.url);
  assert.equal(full.status, 200);
  assert.equal(await full.text(), '0123456789');
  const part = await call('GET', item.audio!.url, undefined, { Range: 'bytes=2-4' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await part.text(), '234');

  await db.run(`INSERT INTO chapters (episode_id, version, json) VALUES (?, 1, '{"version":"1.2.0","chapters":[]}')`, item.id);
  await db.run(`INSERT INTO ad_segments (episode_id, start_ms, end_ms, analysis_version) VALUES (?, 0, 1, 'v')`, item.id);
  await db.run(`UPDATE episodes SET analysis_status = 'ready' WHERE id = ?`, item.id);
  item = await lookup();
  assert.equal(item.status, 'ready');
  assert.deepEqual(item.chapters, { url: `/v1/episodes/${item.id}/chapters`, version: 1, ads: 1 });
  const chapters = await call('GET', item.chapters!.url);
  assert.deepEqual(await chapters.json(), { version: '1.2.0', chapters: [] });
});

test('range parsing', () => {
  assert.equal(parseRange(undefined, 10), null);
  assert.deepEqual(parseRange('bytes=5-', 10), { start: 5, end: 9 });
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.deepEqual(parseRange('bytes=0-100', 10), { start: 0, end: 9 });
  assert.equal(parseRange('bytes=10-', 10), 'invalid');
  assert.equal(parseRange('items=1-2', 10), 'invalid');
});

test('download and analysis jobs are each taken once', options, async () => {
  const { db } = await setup();
  const feedId = await ensureFeed(db, 'https://example.com/feed');
  await storeFeed(db, feedId, parseFeed(FEED), {});
  const [first, second] = await Promise.all([claimDownload(db), claimDownload(db)]);
  assert.equal([first, second].filter(Boolean).length, 1);
  assert.equal((first ?? second)!.url, 'https://example.com/2.mp3');
  assert.equal(await claimDownload(db), undefined);
  await db.run(`UPDATE episodes SET audio_status = 'ready', audio_path = '/a.mp3', analysis_status = 'pending' WHERE guid = 'ep-2'`);
  assert.equal((await claimAnalysis(db))?.path, '/a.mp3');
  assert.equal(await claimAnalysis(db), undefined);
});
