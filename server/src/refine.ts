import type { DetectedAd } from './detect.ts';
import type { Silence } from './media.ts';

export interface RefineOptions {
  minConfidence: number;
  minAdMs: number;
  joinGapMs: number;
  snapMs: number;
}

export const DEFAULT_REFINE: RefineOptions = { minConfidence: 0.5, minAdMs: 10_000, joinGapMs: 5_000, snapMs: 3_000 };

/** Moves an edge to the middle of the nearest pause within [range], so a skip lands between sentences. */
export function snap(edgeMs: number, silences: Silence[], rangeMs: number): number {
  let best = edgeMs;
  let bestDistance = rangeMs + 1;
  for (const silence of silences) {
    const middle = Math.round((silence.startMs + silence.endMs) / 2);
    const distance = Math.abs(middle - edgeMs);
    if (distance <= rangeMs && distance < bestDistance) {
      best = middle;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Cleans up raw detections: joins hits that overlap or sit close together (windows overlap, so one
 * ad is often found twice), drops weak or very short ones and snaps the edges to silences.
 */
export function refineAds(ads: DetectedAd[], silences: Silence[], durationMs: number, options: RefineOptions = DEFAULT_REFINE): DetectedAd[] {
  const sorted = ads.filter((a) => a.confidence >= options.minConfidence).sort((a, b) => a.startMs - b.startMs);
  const joined: DetectedAd[] = [];
  for (const ad of sorted) {
    const last = joined.at(-1);
    if (last && ad.startMs - last.endMs <= options.joinGapMs) {
      last.endMs = Math.max(last.endMs, ad.endMs);
      last.confidence = Math.max(last.confidence, ad.confidence);
      // Two different sponsors back to back stay one skip, named after the first.
      last.sponsor ??= ad.sponsor;
    } else {
      joined.push({ ...ad });
    }
  }
  return joined
    .map((ad) => ({
      ...ad,
      startMs: Math.max(0, snap(ad.startMs, silences, options.snapMs)),
      endMs: Math.min(durationMs, snap(ad.endMs, silences, options.snapMs)),
    }))
    .filter((ad) => ad.endMs - ad.startMs >= options.minAdMs);
}
