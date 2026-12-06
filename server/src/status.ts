import { Hono, type Context } from 'hono';
import type { Config } from './config.ts';
import { now, type Db } from './db.ts';
import { markWanted } from './feeds.ts';
import { ago, bytes, clock, duration, html, page, until, type Html } from './html.ts';
import { log } from './log.ts';
import { refreshFeed } from './poller.ts';
import { downloads } from './progress.ts';

/**
 * The status pages: an overview of the server's work and one page per feed. They have no login,
 * so they're served on their own port (STATUS_PORT), which should only be reachable from home.
 */
export interface StatusDeps {
  db: Db;
  config: Config;
  /** Fetches a feed now; swapped out in tests. */
  refresh?: (feedId: number) => Promise<void>;
  /** Whether a model answers; swapped out in tests. */
  modelUp?: (url: string, model: string) => Promise<boolean>;
}

const PAGE_SIZE = 50;
const REQUEST_PRIORITY = 10;

interface EpisodeRow {
  id: number;
  title: string | null;
  feedId: number;
  feed: string | null;
  publishedAt: number | null;
  durationMs: number | null;
  audioStatus: string;
  audioError: string | null;
  audioAttempts: number;
  analysisStatus: string;
  analysisStage: string | null;
  analysisError: string | null;
  analysisAttempts: number;
  downloadStartedAt: number | null;
  analysisStartedAt: number | null;
  analysedAt: number | null;
  nextAttemptAt: number;
  transcribed: boolean;
  ads: number;
  adMs: number;
}

const EPISODE = `
  SELECT e.id, e.title, f.id AS "feedId", COALESCE(f.title, f.url) AS feed, e.published_at AS "publishedAt",
    e.duration_ms AS "durationMs", e.audio_status AS "audioStatus", e.audio_error AS "audioError",
    e.audio_attempts AS "audioAttempts", e.analysis_status AS "analysisStatus", e.analysis_stage AS "analysisStage",
    e.analysis_error AS "analysisError", e.analysis_attempts AS "analysisAttempts",
    e.download_started_at AS "downloadStartedAt", e.analysis_started_at AS "analysisStartedAt",
    e.analysed_at AS "analysedAt", e.next_attempt_at AS "nextAttemptAt",
    EXISTS (SELECT 1 FROM transcripts t WHERE t.episode_id = e.id) AS transcribed,
    COALESCE(a.ads, 0) AS ads, COALESCE(a.ms, 0) AS "adMs"
  FROM episodes e
  JOIN feeds f ON f.id = e.feed_id
  LEFT JOIN (SELECT episode_id, COUNT(*) AS ads, SUM(end_ms - start_ms) AS ms FROM ad_segments GROUP BY episode_id) a
    ON a.episode_id = e.id
`;

const WORKING = `(e.audio_status = 'downloading' OR e.analysis_status = 'running')`;
const WAITING = `(e.audio_status = 'pending' OR (e.audio_status = 'ready' AND e.analysis_status = 'pending'))`;
const FAILED = `(e.audio_status = 'failed' OR e.analysis_status = 'failed')`;

const FILTERS = {
  all: { label: 'All', where: 'TRUE' },
  ready: { label: 'Ready', where: `e.analysis_status = 'ready'` },
  working: { label: 'Working', where: WORKING },
  waiting: { label: 'Waiting', where: WAITING },
  failed: { label: 'Failed', where: FAILED },
  none: { label: 'Not downloaded', where: `e.audio_status IN ('none', 'evicted')` },
} as const;
type Filter = keyof typeof FILTERS;

/** What an episode is doing, in words, with the colour class to show it in. */
function describe(e: EpisodeRow, at: number): { label: string; tone: string; note?: string } {
  const retry = e.nextAttemptAt > at ? `Trying again ${until(e.nextAttemptAt, at)}` : undefined;
  switch (e.audioStatus) {
    case 'failed':
      return { label: 'Download failed', tone: 'bad', note: e.audioError ?? undefined };
    case 'downloading': {
      const progress = downloads.get(e.id);
      const note = progress?.total ? `${bytes(progress.bytes)} of ${bytes(progress.total)}` : progress ? bytes(progress.bytes) : undefined;
      return { label: 'Downloading', tone: 'work', note };
    }
    case 'pending':
      return { label: 'Waiting to download', tone: 'muted', note: retry ?? (e.audioError ? `Last try: ${e.audioError}` : undefined) };
    case 'evicted':
      return { label: 'Audio removed', tone: 'muted', note: 'Not downloaded for a while; processed again if asked for' };
    case 'ready':
      switch (e.analysisStatus) {
        case 'ready':
          return { label: 'Ready', tone: 'ok' };
        case 'running':
          return { label: e.analysisStage === 'detecting' ? 'Finding sponsors' : 'Transcribing', tone: 'work' };
        case 'failed':
          return { label: 'Analysis failed', tone: 'bad', note: e.analysisError ?? undefined };
        default:
          return { label: e.transcribed ? 'Waiting to find sponsors' : 'Waiting to transcribe', tone: 'muted', note: retry ?? (e.analysisError ? `Last try: ${e.analysisError}` : undefined) };
      }
    default:
      return { label: 'Not downloaded', tone: 'muted' };
  }
}

function sponsors(e: EpisodeRow): Html {
  if (e.analysisStatus !== 'ready') return html`<span class="muted">—</span>`;
  if (e.ads === 0) return html`<span class="muted">None</span>`;
  return html`<span class="ad"></span>${e.ads} · ${clock(e.adMs)}`;
}

function episodeName(e: EpisodeRow, at: number, withFeed: boolean): Html {
  const bits = [withFeed ? e.feed : null, e.durationMs ? duration(e.durationMs) : null].filter(Boolean).join(' · ');
  return html`<div>${e.title ?? 'Untitled'}</div>${bits ? html`<div class="tiny muted">${bits}</div>` : ''}`;
}

function action(path: string, label: string, back: string, primary = false): Html {
  return html`<form method="post" action="${path}"><input type="hidden" name="back" value="${back}"><button type="submit"${primary ? html` class="primary"` : ''}>${label}</button></form>`;
}

function rowAction(e: EpisodeRow, back: string): Html | '' {
  if (e.audioStatus === 'failed' || (e.audioStatus === 'ready' && e.analysisStatus === 'failed')) return action(`/episodes/${e.id}/retry`, 'Try again', back);
  if (e.audioStatus === 'none' || e.audioStatus === 'evicted') return action(`/episodes/${e.id}/process`, 'Process', back);
  return '';
}

/** Whether each model's server answers and lists the model, checked at most every 30 seconds. */
function modelChecker(config: Config): (url: string, model: string) => Promise<boolean> {
  const cache = new Map<string, { at: number; up: Promise<boolean> }>();
  return (url, model) => {
    const key = `${url}|${model}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.up;
    const up = (async () => {
      try {
        const response = await fetch(`${url}/models`, {
          headers: config.modelApiKey ? { Authorization: `Bearer ${config.modelApiKey}` } : {},
          signal: AbortSignal.timeout(3_000),
        });
        if (!response.ok) return false;
        const body = await response.json() as { data?: { id?: string }[] };
        return !Array.isArray(body.data) || body.data.length === 0 || body.data.some((m) => m.id === model);
      } catch {
        return false;
      }
    })();
    cache.set(key, { at: Date.now(), up });
    return up;
  };
}

export function createStatus({ db, config, refresh, modelUp }: StatusDeps): Hono {
  const refreshNow = refresh ?? ((feedId: number) => refreshFeed(db, config, feedId));
  const checkModel = modelUp ?? modelChecker(config);
  const app = new Hono();

  // The forms post back to this server; refuse posts from other sites.
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST') {
      const origin = c.req.header('Origin');
      const crossSite = c.req.header('Sec-Fetch-Site') === 'cross-site';
      let otherOrigin = false;
      try {
        otherOrigin = origin !== undefined && origin !== 'null' && new URL(origin).host !== c.req.header('Host');
      } catch {
        otherOrigin = true;
      }
      if (crossSite || otherOrigin || origin === 'null') return c.text('Forbidden', 403);
    }
    await next();
  });

  app.onError((error, c) => {
    log.error('status', error instanceof Error ? error.message : String(error));
    return c.html(page('Podcast server', html`<header><div><h1>Podcast server</h1><p class="sub bad">Something went wrong: ${error instanceof Error ? error.message : String(error)}</p></div></header>`), 500);
  });

  app.get('/', async (c) => {
    const at = now();
    const dayAgo = at - 86_400_000;
    const [chat, transcribe, totals, found, working, waiting, recent, failed, feeds] = await Promise.all([
      checkModel(config.chatUrl, config.chatModel),
      checkModel(config.transcribeUrl, config.transcribeModel),
      db.get<{ toDownload: number; toAnalyse: number; done: number; failed: number; stored: number; held: number }>(`
        SELECT
          COUNT(*) FILTER (WHERE audio_status = 'pending') AS "toDownload",
          COUNT(*) FILTER (WHERE audio_status = 'ready' AND analysis_status = 'pending') AS "toAnalyse",
          COUNT(*) FILTER (WHERE analysed_at >= ?) AS done,
          COUNT(*) FILTER (WHERE audio_status = 'failed' OR analysis_status = 'failed') AS failed,
          COALESCE(SUM(audio_bytes) FILTER (WHERE audio_status = 'ready'), 0) AS stored,
          COUNT(*) FILTER (WHERE audio_status = 'ready') AS held
        FROM episodes
      `, dayAgo),
      db.get<{ ads: number; ms: number }>(`
        SELECT COUNT(*) AS ads, COALESCE(SUM(a.end_ms - a.start_ms), 0) AS ms
        FROM ad_segments a JOIN episodes e ON e.id = a.episode_id WHERE e.analysed_at >= ?
      `, dayAgo),
      db.all<EpisodeRow>(`${EPISODE} WHERE ${WORKING} ORDER BY e.id`),
      db.all<EpisodeRow>(`${EPISODE} WHERE ${WAITING} ORDER BY e.priority DESC, e.published_at DESC NULLS LAST LIMIT 10`),
      db.all<EpisodeRow>(`${EPISODE} WHERE e.analysed_at IS NOT NULL ORDER BY e.analysed_at DESC LIMIT 10`),
      db.all<EpisodeRow>(`${EPISODE} WHERE ${FAILED} ORDER BY e.id DESC LIMIT 50`),
      db.all<{ id: number; title: string | null; url: string; checkedAt: number | null; nextAt: number; error: string | null; listeners: number; ready: number; total: number }>(`
        SELECT f.id, f.title, f.url, f.last_checked_at AS "checkedAt", f.next_check_at AS "nextAt", f.last_error AS error,
          (SELECT COUNT(*) FROM subscriptions s WHERE s.feed_id = f.id) AS listeners,
          (SELECT COUNT(*) FROM episodes e WHERE e.feed_id = f.id AND e.analysis_status = 'ready') AS ready,
          (SELECT COUNT(*) FROM episodes e WHERE e.feed_id = f.id) AS total
        FROM feeds f ORDER BY lower(COALESCE(f.title, f.url))
      `),
    ]);
    const t = totals!;
    const waitingTotal = t.toDownload + t.toAnalyse;
    const downloading = working.filter((e) => e.audioStatus === 'downloading').length;
    const workingNote = working.length === 0 ? 'Idle'
      : [working.length - downloading ? `${working.length - downloading} analysing` : '', downloading ? `${downloading} downloading` : ''].filter(Boolean).join(' · ');

    const body = html`
<header>
  <div><h1>Podcast server</h1><p class="sub">Updates every 5 seconds · last at <span id="updated"></span></p></div>
  <div class="chips">
    <span class="health ok">Database</span>
    <span class="health ${transcribe ? 'ok' : 'bad'}">Transcription${transcribe ? '' : ' unreachable'}</span>
    <span class="health ${chat ? 'ok' : 'bad'}">Chat model${chat ? '' : ' unreachable'}</span>
  </div>
</header>

<section class="tiles">
  <div class="card tile"><div class="small muted">Working now</div><div class="n work">${working.length}</div><div class="small muted">${workingNote}</div></div>
  <div class="card tile"><div class="small muted">Waiting</div><div class="n">${waitingTotal}</div><div class="small muted">${t.toDownload} to download · ${t.toAnalyse} to analyse</div></div>
  <div class="card tile"><div class="small muted">Done in the last 24 h</div><div class="n ok">${t.done}</div><div class="small muted">${found!.ads} sponsors found · ${clock(found!.ms)}</div></div>
  <div class="card tile"><div class="small muted">Failed</div><div class="n ${t.failed ? 'bad' : ''}">${t.failed}</div><div class="small muted">Audio stored: ${bytes(t.stored)}, ${t.held} episodes</div></div>
</section>

<section>
  <h2>Working now</h2>
  <div class="card">
    ${working.length === 0 ? html`<div class="empty">Nothing is running.</div>` : working.map((e) => {
      const state = describe(e, at);
      const started = e.audioStatus === 'downloading' ? e.downloadStartedAt : e.analysisStartedAt;
      const progress = downloads.get(e.id);
      const percent = e.audioStatus === 'downloading' && progress?.total ? Math.min(100, Math.round(progress.bytes / progress.total * 100)) : null;
      return html`<div class="row">
        <div class="grow">${episodeName(e, at, true)}</div>
        <div class="small work" style="flex:0 0 140px;font-weight:500">${state.label}</div>
        <div style="flex:1 1 220px">${percent !== null ? html`<div class="bar"><div style="width:${percent}%"></div></div>` : ''}
          <div class="tiny muted" style="margin-top:4px">${[state.note, started ? `Started ${ago(started, at)}` : null].filter(Boolean).join(' · ')}</div></div>
      </div>`;
    })}
  </div>
</section>

<div class="pair">
  <section>
    <h2>Waiting</h2>
    <div class="card scroll">
      ${waiting.length === 0 ? html`<div class="empty">Nothing is waiting.</div>` : html`<table>
        <thead><tr><th>Episode</th><th>Next step</th></tr></thead>
        <tbody>${waiting.map((e) => {
          const state = describe(e, at);
          return html`<tr><td>${episodeName(e, at, true)}</td><td>${state.label.replace('Waiting to ', '').replace(/^./, (c) => c.toUpperCase())}${state.note ? html`<div class="tiny muted">${state.note}</div>` : ''}</td></tr>`;
        })}</tbody>
      </table>${waitingTotal > waiting.length ? html`<div class="more muted">and ${waitingTotal - waiting.length} more</div>` : ''}`}
    </div>
  </section>
  <section>
    <h2>Recently finished</h2>
    <div class="card scroll">
      ${recent.length === 0 ? html`<div class="empty">Nothing yet.</div>` : html`<table>
        <thead><tr><th>Episode</th><th>Sponsors</th><th>Took</th></tr></thead>
        <tbody>${recent.map((e) => {
          const started = e.downloadStartedAt ?? e.analysisStartedAt;
          return html`<tr><td><div>${e.title ?? 'Untitled'}</div><div class="tiny muted">${e.feed} · ${ago(e.analysedAt, at)}</div></td>
            <td style="white-space:nowrap">${sponsors(e)}</td><td style="white-space:nowrap">${started ? duration(e.analysedAt! - started) : '—'}</td></tr>`;
        })}</tbody>
      </table>`}
    </div>
  </section>
</div>

${failed.length > 0 ? html`<section>
  <h2>Problems</h2>
  <div class="card" style="border-color:#D9A5A0">
    ${failed.map((e) => {
      const state = describe(e, at);
      const attempts = e.audioStatus === 'failed' ? e.audioAttempts : e.analysisAttempts;
      return html`<div class="row">
        <div class="grow"><div>${e.title ?? 'Untitled'}</div><div class="small muted"><a href="/feeds/${e.feedId}">${e.feed}</a> · ${state.label} after ${attempts} ${attempts === 1 ? 'try' : 'tries'}</div>
          ${state.note ? html`<div class="small bad" style="margin-top:4px">${state.note}</div>` : ''}</div>
        ${rowAction(e, '/')}
      </div>`;
    })}
  </div>
</section>` : ''}

<section>
  <h2>Feeds</h2>
  <div class="card scroll">
    ${feeds.length === 0 ? html`<div class="empty">No feeds yet. They appear once the app syncs its subscriptions.</div>` : html`<table>
      <thead><tr><th>Podcast</th><th>Listeners</th><th>Checked</th><th>Next check</th><th>Episodes ready</th></tr></thead>
      <tbody>${feeds.map((f) => html`<tr>
        <td><a href="/feeds/${f.id}">${f.title ?? f.url}</a>${f.error ? html`<div class="tiny bad">Last check failed: ${f.error}</div>` : ''}</td>
        <td>${f.listeners}</td>
        <td style="white-space:nowrap">${ago(f.checkedAt, at)}</td>
        <td style="white-space:nowrap">${f.listeners > 0 ? until(f.nextAt, at) : html`<span class="muted">Not followed</span>`}</td>
        <td>${f.ready} of ${f.total}</td>
      </tr>`)}</tbody>
    </table>`}
  </div>
</section>`;
    return c.html(page('Podcast server', body));
  });

  app.get('/feeds/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id)) return c.notFound();
    const feed = await db.get<{ id: number; title: string | null; url: string; checkedAt: number | null; nextAt: number; error: string | null; listeners: number }>(`
      SELECT f.id, f.title, f.url, f.last_checked_at AS "checkedAt", f.next_check_at AS "nextAt", f.last_error AS error,
        (SELECT COUNT(*) FROM subscriptions s WHERE s.feed_id = f.id) AS listeners
      FROM feeds f WHERE f.id = ?
    `, id);
    if (!feed) return c.notFound();
    const asked = c.req.query('filter') ?? 'all';
    const filter: Filter = Object.hasOwn(FILTERS, asked) ? asked as Filter : 'all';
    const pageNumber = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const at = now();
    const counts = (await db.get<Record<Filter, number>>(`
      SELECT ${Object.entries(FILTERS).map(([key, f]) => `COUNT(*) FILTER (WHERE ${f.where}) AS "${key}"`).join(', ')}
      FROM episodes e WHERE e.feed_id = ?
    `, id))!;
    const episodes = await db.all<EpisodeRow>(
      `${EPISODE} WHERE e.feed_id = ? AND ${FILTERS[filter].where} ORDER BY e.published_at DESC NULLS LAST, e.id DESC LIMIT ? OFFSET ?`,
      id, PAGE_SIZE, (pageNumber - 1) * PAGE_SIZE);
    const shown = counts[filter];
    const first = (pageNumber - 1) * PAGE_SIZE + 1;
    const last = Math.min(shown, pageNumber * PAGE_SIZE);
    const link = (f: Filter, p = 1) => `/feeds/${id}?filter=${f}${p > 1 ? `&page=${p}` : ''}`;
    const back = link(filter, pageNumber);

    const body = html`
<a href="/" class="small">&larr; Podcast server</a>
<div class="feedhead">
  <div class="grow" style="flex-basis:400px">
    <h1 style="font-size:30px">${feed.title ?? 'Untitled feed'}</h1>
    <p class="sub url"><a href="${feed.url}" rel="noreferrer">${feed.url}</a></p>
    <p style="margin:8px 0 0;font-size:14px">${feed.listeners} ${feed.listeners === 1 ? 'listener' : 'listeners'} · checked ${ago(feed.checkedAt, at)}${feed.listeners > 0 ? ` · next check ${until(feed.nextAt, at)}` : ''} · ${counts.ready} of ${counts.all} episodes processed</p>
    ${feed.error ? html`<p class="small bad" style="margin:6px 0 0">Last check failed: ${feed.error}</p>` : ''}
  </div>
  ${action(`/feeds/${id}/check`, 'Check now', back, true)}
</div>
<section>
  <div class="chips" style="margin-bottom:12px">
    ${(Object.keys(FILTERS) as Filter[]).map((f) => html`<a class="filter${f === filter ? ' on' : ''}" href="${link(f)}">${FILTERS[f].label} ${counts[f]}</a>`)}
  </div>
  <div class="card scroll">
    ${episodes.length === 0 ? html`<div class="empty">No episodes here.</div>` : html`<table>
      <thead><tr><th>Episode</th><th>Published</th><th>Status</th><th>Sponsors</th><th></th></tr></thead>
      <tbody>${episodes.map((e) => {
        const state = describe(e, at);
        return html`<tr>
          <td>${episodeName(e, at, false)}</td>
          <td style="white-space:nowrap">${e.publishedAt ? new Date(e.publishedAt).toISOString().slice(0, 10) : '—'}</td>
          <td><span class="${state.tone}" style="font-weight:500">${state.label}</span>${state.note ? html`<div class="tiny muted">${state.note}</div>` : ''}</td>
          <td style="white-space:nowrap">${sponsors(e)}</td>
          <td style="text-align:right">${rowAction(e, back)}</td>
        </tr>`;
      })}</tbody>
    </table>
    <div class="more"><span class="muted">${first}–${last} of ${shown}, newest first</span>
      <span>${pageNumber > 1 ? html`<a href="${link(filter, pageNumber - 1)}">&larr; Newer</a>` : ''} ${last < shown ? html`<a href="${link(filter, pageNumber + 1)}">Older &rarr;</a>` : ''}</span></div>`}
  </div>
  <p class="small muted" style="margin:12px 0 0">Process downloads an episode and finds its sponsors. Older episodes aren't processed until someone asks for them.</p>
</section>`;
    return c.html(page(feed.title ?? 'Feed', body));
  });

  const backTo = async (c: Context) => {
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const back = typeof form.back === 'string' && /^\/(?![/\\])/.test(form.back) ? form.back : '/';
    return c.redirect(back, 303);
  };

  const episodeId = (c: Context) => {
    const id = Number(c.req.param('id'));
    return Number.isSafeInteger(id) ? id : null;
  };

  app.post('/episodes/:id/retry', async (c) => {
    const id = episodeId(c);
    if (id === null) return c.notFound();
    await db.run(`
      UPDATE episodes SET
        audio_status = CASE WHEN audio_status = 'failed' THEN 'pending' ELSE audio_status END,
        audio_attempts = CASE WHEN audio_status = 'failed' THEN 0 ELSE audio_attempts END,
        analysis_status = CASE WHEN audio_status = 'ready' AND analysis_status = 'failed' THEN 'pending' ELSE analysis_status END,
        analysis_attempts = CASE WHEN audio_status = 'ready' AND analysis_status = 'failed' THEN 0 ELSE analysis_attempts END,
        next_attempt_at = 0
      WHERE id = ? AND (audio_status = 'failed' OR (audio_status = 'ready' AND analysis_status = 'failed'))
    `, id);
    return backTo(c);
  });

  app.post('/episodes/:id/process', async (c) => {
    const id = episodeId(c);
    if (id === null) return c.notFound();
    await markWanted(db, id, REQUEST_PRIORITY);
    return backTo(c);
  });

  app.post('/feeds/:id/check', async (c) => {
    const id = episodeId(c);
    if (id === null) return c.notFound();
    // A failed fetch is recorded on the feed and shown on its page.
    await refreshNow(id).catch((error: unknown) => log.warn('status', `Feed ${id}: ${error instanceof Error ? error.message : String(error)}`));
    return backTo(c);
  });

  return app;
}
