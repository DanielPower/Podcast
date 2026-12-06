import { serve } from '@hono/node-server';
import { createApi } from './api.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { log } from './log.ts';
import { runPoller } from './poller.ts';
import { resetInterrupted, runAnalysis, runDownloads, runRetention } from './workers.ts';

const config = loadConfig();
if (!config.chatUrl || !config.chatModel) {
  log.error('main', 'Set CHAT_URL and CHAT_MODEL (and TRANSCRIBE_URL / TRANSCRIBE_MODEL if they differ).');
  process.exit(1);
}
const db = openDb(config.databasePath);
resetInterrupted(db);

const controller = new AbortController();
const server = serve({ fetch: createApi({ db, config }).fetch, port: config.port }, ({ port }) => {
  log.info('main', `Listening on port ${port}`);
});

const workers = Promise.all([
  runPoller(db, config, controller.signal),
  runDownloads(db, config, controller.signal),
  runAnalysis(db, config, controller.signal),
  runRetention(db, config, controller.signal),
]);

function shutdown(): void {
  log.info('main', 'Shutting down');
  controller.abort();
  server.close();
  // In-flight downloads and model calls aren't awaited; they restart from scratch next time.
  setTimeout(() => process.exit(0), 2_000).unref();
  void workers.finally(() => { db.close(); process.exit(0); });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
