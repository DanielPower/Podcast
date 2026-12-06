import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { openDb, type Db } from '../src/db.ts';
import { ensureFeed, parseFeed, storeFeed } from '../src/feeds.ts';
import { createStatus } from '../src/status.ts';

const FEED = `<?xml version="1.0"?>
<rss><channel><title>Test &lt;Show&gt;</title>
  <item><title>New</title><guid>ep-2</guid><pubDate>Sat, 05 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://example.com/2.mp3"/></item>
  <item><title>Old</title><guid>ep-1</guid><pubDate>Fri, 04 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://example.com/1.mp3"/></item>
</channel></rss>`;

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = { skip: DATABASE_URL ? false : 'TEST_DATABASE_URL is not set' };
const open: Db[] = [];
after(() => Promise.all(open.map((db) => db.close())));

async function setup() {
  const db = await openDb(DATABASE_URL!, `status_${process.pid}_${open.length}_${Date.now()}`);
  open.push(db);
  const config = { ...loadConfig({}), chatUrl: 'http://model', chatModel: 'm' };
  const feedId = await ensureFeed(db, 'https://example.com/feed.xml');
  await storeFeed(db, feedId, parseFeed(FEED), {});
  const refreshed: number[] = [];
  const app = createStatus({ db, config, refresh: async (id) => { refreshed.push(id); }, modelUp: async () => true });
  const post = (path: string, headers: Record<string, string> = {}) => app.request(path, {
    method: 'POST',
    headers: { Host: 'status.test', 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: `back=${encodeURIComponent(`/feeds/${feedId}`)}`,
  });
  const episode = async (guid: string) => (await db.get<{ id: number; audio: string; analysis: string }>(
    'SELECT id, audio_status AS audio, analysis_status AS analysis FROM episodes WHERE guid = ?', guid))!;
  return { db, app, feedId, post, episode, refreshed };
}

test('the overview and feed pages list episodes, escaping feed text', options, async () => {
  const { app, feedId } = await setup();
  const overview = await app.request('/');
  assert.equal(overview.status, 200);
  const text = await overview.text();
  assert.match(text, /Test &lt;Show&gt;/);
  assert.doesNotMatch(text, /Test <Show>/);
  assert.match(text, /Waiting to download|Download/);

  const feed = await (await app.request(`/feeds/${feedId}`)).text();
  assert.match(feed, /New/);
  assert.match(feed, /Not downloaded/);
  assert.match(feed, />Process</);
  const failedOnly = await (await app.request(`/feeds/${feedId}?filter=failed`)).text();
  assert.match(failedOnly, /No episodes here/);
  assert.equal((await app.request(`/feeds/${feedId}?filter=toString`)).status, 200);
  assert.equal((await app.request('/feeds/999999')).status, 404);
});

test('Process queues an episode, and Try again resets a failure', options, async () => {
  const { db, post, episode, feedId } = await setup();
  const old = await episode('ep-1');
  assert.equal(old.audio, 'none');
  const response = await post(`/episodes/${old.id}/process`);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), `/feeds/${feedId}`);
  assert.equal((await episode('ep-1')).audio, 'pending');

  await db.run(`UPDATE episodes SET audio_status = 'ready', analysis_status = 'failed', analysis_attempts = 3 WHERE id = ?`, old.id);
  await post(`/episodes/${old.id}/retry`);
  assert.deepEqual(await episode('ep-1'), { id: old.id, audio: 'ready', analysis: 'pending' });
});

test('Check now refreshes the feed', options, async () => {
  const { post, feedId, refreshed } = await setup();
  await post(`/feeds/${feedId}/check`);
  assert.deepEqual(refreshed, [feedId]);
});

test('posts from other sites are refused, and redirects stay on the server', options, async () => {
  const { app, post, episode } = await setup();
  const { id } = await episode('ep-1');
  assert.equal((await post(`/episodes/${id}/process`, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(`/episodes/${id}/process`, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await episode('ep-1')).audio, 'none');
  assert.equal((await post(`/episodes/${id}/process`, { Origin: 'http://status.test' })).status, 303);
  const offsite = await app.request(`/episodes/${id}/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'back=//evil.example/',
  });
  assert.equal(offsite.headers.get('Location'), '/');
});
