import { analyseEpisode, analysisVersion } from './analysis.ts';
import { createToken, createUser, findUser } from './auth.ts';
import { loadConfig } from './config.ts';
import { now, openDb } from './db.ts';

const USAGE = `Usage: npm run admin -- <command>

  user:create <name>              Create a user and print their first API token
  user:list                       List users and their tokens
  token:create <name> [label]     Print a new API token for a user
  token:revoke <tokenId>          Revoke a token
  episode:analyse <episodeId>     Run ad detection on a downloaded episode and print the result
  episode:find <text>             Find episodes by title`;

const config = loadConfig();
const db = openDb(config.databasePath);
const [command, ...args] = process.argv.slice(2);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function clock(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

switch (command) {
  case 'user:create': {
    const name = args[0] ?? fail(USAGE);
    if (findUser(db, name)) fail(`User ${name} already exists`);
    const user = createUser(db, name);
    console.log(`Created user ${user.name}. Token (shown once):\n${createToken(db, user.id, 'first token')}`);
    break;
  }
  case 'token:create': {
    const user = findUser(db, args[0] ?? fail(USAGE)) ?? fail(`No user ${args[0]}`);
    console.log(createToken(db, user.id, args[1]));
    break;
  }
  case 'token:revoke': {
    const result = db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), Number(args[0]));
    console.log(result.changes ? 'Revoked' : 'No such active token');
    break;
  }
  case 'user:list': {
    const rows = db.prepare(`
      SELECT u.name, t.id, t.label, t.created_at AS created, t.last_used_at AS used, t.revoked_at AS revoked
      FROM users u LEFT JOIN api_tokens t ON t.user_id = u.id ORDER BY u.name, t.id
    `).all() as { name: string; id: number | null; label: string | null; created: number; used: number | null; revoked: number | null }[];
    for (const r of rows) {
      const date = (t: number | null) => (t ? new Date(t).toISOString().slice(0, 16) : '-');
      console.log(`${r.name}\ttoken ${r.id ?? '-'}\t${r.label ?? ''}\tcreated ${date(r.created)}\tused ${date(r.used)}${r.revoked ? '\tREVOKED' : ''}`);
    }
    break;
  }
  case 'episode:find': {
    const rows = db.prepare(`SELECT id, title, audio_status AS audio, analysis_status AS analysis FROM episodes WHERE title LIKE ? ORDER BY published_at DESC LIMIT 20`)
      .all(`%${args.join(' ')}%`) as { id: number; title: string; audio: string; analysis: string }[];
    for (const r of rows) console.log(`${r.id}\t${r.audio}/${r.analysis}\t${r.title}`);
    break;
  }
  case 'episode:analyse': {
    const id = Number(args[0]);
    const job = db.prepare(`
      SELECT id, audio_path AS path, duration_ms AS durationMs, description, chapters_url AS chaptersUrl, analysis_attempts AS attempts
      FROM episodes WHERE id = ? AND audio_status = 'ready'
    `).get(id) as Parameters<typeof analyseEpisode>[2] | undefined;
    if (!job) fail(`Episode ${id} has no downloaded audio`);
    console.log(`Analysing episode ${id} with ${analysisVersion(config)}...`);
    await analyseEpisode(db, config, job);
    const ads = db.prepare('SELECT start_ms AS s, end_ms AS e, sponsor, confidence FROM ad_segments WHERE episode_id = ? ORDER BY start_ms').all(id) as { s: number; e: number; sponsor: string | null; confidence: number }[];
    for (const ad of ads) console.log(`${clock(ad.s)}-${clock(ad.e)}\t${ad.sponsor ?? '(unnamed)'}\t${ad.confidence.toFixed(2)}`);
    if (ads.length === 0) console.log('No ads found');
    break;
  }
  default:
    console.log(USAGE);
}
db.close();
