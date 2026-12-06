/** Settings read from the environment once at startup. */
export interface Config {
  port: number;
  /** Port for the status pages. Keep it off the public internet: they have no login. 0 turns them off. */
  statusPort: number;
  /** Postgres connection string, e.g. postgresql://podcast:secret@postgres:5432/podcast */
  databaseUrl: string;
  mediaDir: string;
  /** OpenAI-compatible base URL for transcription, e.g. http://llama-swap:8080/v1 */
  transcribeUrl: string;
  transcribeModel: string;
  /** OpenAI-compatible base URL for chat completions. */
  chatUrl: string;
  chatModel: string;
  /** Optional bearer key for the model endpoints. */
  modelApiKey: string | undefined;
  pollMinutes: number;
  audioRetentionDays: number;
  downloadConcurrency: number;
  analysisConcurrency: number;
  userAgent: string;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const trim = (value: string | undefined) => value?.trim().replace(/\/+$/, '') ?? '';
  const chatUrl = trim(env.CHAT_URL);
  return {
    port: int('PORT', 8080),
    statusPort: int('STATUS_PORT', 8081),
    databaseUrl: env.DATABASE_URL ?? '',
    mediaDir: env.MEDIA_DIR ?? 'data/media',
    transcribeUrl: trim(env.TRANSCRIBE_URL) || chatUrl,
    transcribeModel: env.TRANSCRIBE_MODEL ?? 'whisper',
    chatUrl,
    chatModel: env.CHAT_MODEL ?? '',
    modelApiKey: env.MODEL_API_KEY || undefined,
    pollMinutes: int('POLL_MINUTES', 30),
    audioRetentionDays: int('AUDIO_RETENTION_DAYS', 30),
    downloadConcurrency: Math.max(1, int('DOWNLOAD_CONCURRENCY', 2)),
    analysisConcurrency: Math.max(1, int('ANALYSIS_CONCURRENCY', 1)),
    userAgent: env.USER_AGENT ?? 'PodcastSponsorServer/1.0 (+https://github.com/DanielPower/podcast)',
  };
}
