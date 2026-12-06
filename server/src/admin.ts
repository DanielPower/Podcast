import { analyseEpisode, analysisVersion, JOB_COLUMNS, type Job } from './analysis.ts';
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
if (!config.databaseUrl) fail('Set DATABASE_URL to a Postgres connection string.');
const db = await openDb(config.databaseUrl);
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
    if (await findUser(db, name)) fail(`User ${name} already exists`);
    const user = await createUser(db, name);
    console.log(`Created user ${user.name}. Token (shown once):\n${await createToken(db, user.id, 'first token')}`);
    break;
  }
  case 'token:create': {
    const user = (await findUser(db, args[0] ?? fail(USAGE))) ?? fail(`No user ${args[0]}`);
    console.log(await createToken(db, user.id, args[1]));
    break;
  }
  case 'token:revoke': {
    const changed = await db.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now(), Number(args[0]));
    console.log(changed ? 'Revoked' : 'No such active token');
    break;
  }
  case 'user:list': {
    const rows = await db.all<{ name: string; id: number | null; label: string | null; created: number; used: number | null; revoked: number | null }>(`
      SELECT u.name, t.id, t.label, t.created_at AS created, t.last_used_at AS used, t.revoked_at AS revoked
      FROM users u LEFT JOIN api_tokens t ON t.user_id = u.id ORDER BY u.name, t.id
    `);
    for (const r of rows) {
      const date = (t: number | null) => (t ? new Date(t).toISOString().slice(0, 16) : '-');
      console.log(`${r.name}\ttoken ${r.id ?? '-'}\t${r.label ?? ''}\tcreated ${date(r.created)}\tused ${date(r.used)}${r.revoked ? '\tREVOKED' : ''}`);
    }
    break;
  }
  case 'episode:find': {
    const rows = await db.all<{ id: number; title: string; audio: string; analysis: string }>(
      'SELECT id, title, audio_status AS audio, analysis_status AS analysis FROM episodes WHERE title ILIKE ? ORDER BY published_at DESC NULLS LAST LIMIT 20',
      `%${args.join(' ')}%`);
    for (const r of rows) console.log(`${r.id}\t${r.audio}/${r.analysis}\t${r.title}`);
    break;
  }
  case 'episode:analyse': {
    const id = Number(args[0]);
    const job = await db.get<Job>(`SELECT ${JOB_COLUMNS} FROM episodes WHERE id = ? AND audio_status = 'ready'`, id);
    if (!job) fail(`Episode ${id} has no downloaded audio`);
    console.log(`Analysing episode ${id} with ${analysisVersion(config)}...`);
    await analyseEpisode(db, config, job);
    const ads = await db.all<{ s: number; e: number; sponsor: string | null; confidence: number }>(
      'SELECT start_ms AS s, end_ms AS e, sponsor, confidence FROM ad_segments WHERE episode_id = ? ORDER BY start_ms', id);
    for (const ad of ads) console.log(`${clock(ad.s)}-${clock(ad.e)}\t${ad.sponsor ?? '(unnamed)'}\t${ad.confidence.toFixed(2)}`);
    if (ads.length === 0) console.log('No ads found');
    break;
  }
  default:
    console.log(USAGE);
}
await db.close();
