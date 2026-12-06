import type { Config } from './config.ts';
import type { Segment } from './transcribe.ts';

export interface DetectedAd {
  startMs: number;
  endMs: number;
  sponsor: string | null;
  confidence: number;
}

/** Bump when the prompt or parsing changes, so older results can be told apart and re-run. */
export const PROMPT_VERSION = 2;

// Almost every episode goes in one request, so the model sees the whole show: an ad is easier to
// spot against the rest of it. An hour of transcript is roughly 15k tokens, so 4 hours (~60k) stays
// inside one llama-server slot even when its context is split between parallel requests. Only
// longer episodes are split.
const WINDOW_MS = 4 * 60 * 60_000;
const WINDOW_OVERLAP_MS = 5 * 60_000;

const SYSTEM_PROMPT = `You find advertising in podcast transcripts.

Each transcript line looks like "[n] mm:ss text": n is the line number and mm:ss is when the line starts.

Mark every stretch that is advertising:
- sponsor reads by the hosts ("this episode is brought to you by", promo codes, "go to example.com/show")
- pre-recorded or inserted ads, which often sound unrelated to the show
- promos for other podcasts or shows

Do not mark the show's own content, guest introductions, or the hosts briefly thanking listeners.
Include the lead-in ("let's take a quick break", "and now a word from our sponsor") and the hand-back to the show only if they are part of the ad.

Reply with JSON only: {"ads":[{"start_line":n,"end_line":m,"sponsor":"Name or null","confidence":0.0-1.0}]}. Use {"ads":[]} when there are none.`;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    ads: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
          sponsor: { type: ['string', 'null'] },
          confidence: { type: 'number' },
        },
        required: ['start_line', 'end_line', 'sponsor', 'confidence'],
      },
    },
  },
  required: ['ads'],
};

function clock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? `${h}:${String(m).padStart(2, '0')}` : String(m);
  return `${mm}:${String(s).padStart(2, '0')}`;
}

/** Index ranges of segments for each window of the transcript. */
export function windows(segments: Segment[], windowMs = WINDOW_MS, overlapMs = WINDOW_OVERLAP_MS): [number, number][] {
  if (segments.length === 0) return [];
  const out: [number, number][] = [];
  const end = segments.at(-1)!.endMs;
  for (let start = 0; start < end; start += windowMs - overlapMs) {
    const from = segments.findIndex((s) => s.endMs > start);
    let to = segments.findIndex((s) => s.startMs >= start + windowMs);
    if (to === -1) to = segments.length;
    if (from !== -1 && to > from) out.push([from, to]);
    if (start + windowMs >= end) break;
  }
  return out;
}

/** Pulls the JSON object out of a model reply, tolerating code fences or stray text around it. */
export function parseAdsReply(reply: string, segments: Segment[], from: number, to: number): DetectedAd[] {
  const match = /\{[\s\S]*\}/.exec(reply);
  if (!match) return [];
  let parsed: { ads?: { start_line?: unknown; end_line?: unknown; sponsor?: unknown; confidence?: unknown }[] };
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  const out: DetectedAd[] = [];
  for (const ad of parsed.ads ?? []) {
    let start = Number(ad.start_line);
    let end = Number(ad.end_line);
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    if (end < start) [start, end] = [end, start];
    start = Math.max(start, from);
    end = Math.min(end, to - 1);
    if (start > end) continue;
    const confidence = typeof ad.confidence === 'number' ? Math.max(0, Math.min(1, ad.confidence)) : 0.5;
    const sponsor = typeof ad.sponsor === 'string' && ad.sponsor.trim() && ad.sponsor.trim().toLowerCase() !== 'null' ? ad.sponsor.trim() : null;
    out.push({ startMs: segments[start]!.startMs, endMs: segments[end]!.endMs, sponsor, confidence });
  }
  return out;
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

async function ask(config: Config, user: string): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.modelApiKey) headers.Authorization = `Bearer ${config.modelApiKey}`;
  const response = await fetch(`${config.chatUrl}/chat/completions`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(15 * 60_000),
    body: JSON.stringify({
      model: config.chatModel,
      // No temperature: sampling is left to the model server's settings (Qwen's recommended ones
      // in llama-swap), since thinking models loop at temperature 0.
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: user }],
      response_format: { type: 'json_schema', json_schema: { name: 'ads', schema: RESPONSE_SCHEMA } },
    }),
  });
  if (!response.ok) throw new Error(`Chat returned HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[] };
  return body.choices?.[0]?.message?.content ?? '';
}

/** Asks the model for ads in each window of the transcript. Show notes go along as a hint, since they often list sponsors. */
export async function detectAds(config: Config, segments: Segment[], showNotes: string | null): Promise<DetectedAd[]> {
  const notes = showNotes ? stripHtml(showNotes).slice(0, 2_000) : '';
  const found: DetectedAd[] = [];
  for (const [from, to] of windows(segments)) {
    const lines = segments.slice(from, to).map((s, i) => `[${from + i}] ${clock(s.startMs)} ${s.text.trim()}`).join('\n');
    const user = (notes ? `Show notes (may name this episode's sponsors):\n${notes}\n\n` : '') + `Transcript:\n${lines}`;
    found.push(...parseAdsReply(await ask(config, user), segments, from, to));
  }
  return found;
}
