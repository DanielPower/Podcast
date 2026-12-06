import type { Config } from './config.ts';
import { extractWav } from './media.ts';

export interface Segment {
  startMs: number;
  endMs: number;
  text: string;
}

const CHUNK_MS = 10 * 60_000;
const OVERLAP_MS = 5_000;

/** Where each chunk starts, with [OVERLAP_MS] of shared audio so no words are cut at an edge. */
export function chunkStarts(durationMs: number, chunkMs = CHUNK_MS, overlapMs = OVERLAP_MS): number[] {
  const starts: number[] = [];
  for (let start = 0; start < durationMs; start += chunkMs - overlapMs) {
    starts.push(start);
    if (start + chunkMs >= durationMs) break;
  }
  return starts;
}

/**
 * Joins chunk transcripts into one timeline. Within each overlap, segments starting before its
 * midpoint come from the earlier chunk and the rest from the later one, so nothing appears twice.
 */
export function stitch(chunks: { offsetMs: number; segments: Segment[] }[], overlapMs = OVERLAP_MS): Segment[] {
  const out: Segment[] = [];
  chunks.forEach((chunk, i) => {
    const from = i === 0 ? -Infinity : chunk.offsetMs + overlapMs / 2;
    const nextOffset = chunks[i + 1]?.offsetMs;
    const until = nextOffset === undefined ? Infinity : nextOffset + overlapMs / 2;
    for (const segment of chunk.segments) {
      const startMs = chunk.offsetMs + segment.startMs;
      if (startMs < from || startMs >= until) continue;
      const text = segment.text.trim();
      if (text) out.push({ startMs, endMs: chunk.offsetMs + segment.endMs, text });
    }
  });
  return out;
}

/** Reads segments from an OpenAI-style `verbose_json` transcription response. Times there are in seconds. */
export function parseTranscription(body: unknown, chunkMs: number): Segment[] {
  const response = body as { segments?: { start?: number; end?: number; text?: string }[]; text?: string };
  if (Array.isArray(response.segments) && response.segments.length > 0) {
    return response.segments
      .filter((s) => typeof s.start === 'number' && typeof s.end === 'number' && typeof s.text === 'string')
      .map((s) => ({ startMs: Math.round(s.start! * 1000), endMs: Math.round(s.end! * 1000), text: s.text! }));
  }
  if (typeof response.text === 'string' && response.text.trim()) {
    // No timestamps: the chunk becomes one segment. Detection still works, just with coarse edges.
    return [{ startMs: 0, endMs: chunkMs, text: response.text }];
  }
  return [];
}

async function transcribeChunk(config: Config, wav: Buffer, chunkMs: number): Promise<Segment[]> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'chunk.wav');
  form.append('model', config.transcribeModel);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  const headers: Record<string, string> = {};
  if (config.modelApiKey) headers.Authorization = `Bearer ${config.modelApiKey}`;
  const response = await fetch(`${config.transcribeUrl}/audio/transcriptions`, {
    method: 'POST', body: form, headers, signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!response.ok) throw new Error(`Transcription returned HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return parseTranscription(await response.json(), chunkMs);
}

/** Transcribes a whole file in overlapping 10-minute chunks. */
export async function transcribe(config: Config, path: string, durationMs: number): Promise<Segment[]> {
  const chunks: { offsetMs: number; segments: Segment[] }[] = [];
  for (const offsetMs of chunkStarts(durationMs)) {
    const length = Math.min(CHUNK_MS, durationMs - offsetMs);
    const wav = await extractWav(path, offsetMs, length);
    chunks.push({ offsetMs, segments: await transcribeChunk(config, wav, length) });
  }
  return stitch(chunks);
}
