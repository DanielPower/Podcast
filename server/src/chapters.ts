/** A chapter as the server reads it from a feed or a file. */
export interface SourceChapter {
  startMs: number;
  /** Optional; chapters run to the next one's start (or the end) when missing. */
  endMs?: number;
  title: string;
  img?: string;
  url?: string;
}

export interface AdSegment {
  startMs: number;
  endMs: number;
  sponsor: string | null;
}

/** One chapter of the merged list served to the app (Podcasting 2.0 JSON plus `ad` and `source`). */
export interface OutputChapter {
  startTime: number;
  endTime: number;
  title: string;
  img?: string;
  url?: string;
  ad?: true;
  source: 'feed' | 'detected';
}

export interface MergeOptions {
  /** Share of a chapter that must sit inside ads for the whole chapter to be marked as one. */
  markRatio: number;
  /** Ad time left over after marking chapters, below which nothing is inserted. */
  minInsertMs: number;
  /** Non-ad pieces shorter than this, left by a split, join a neighbour. */
  minPieceMs: number;
}

export const DEFAULT_MERGE: MergeOptions = { markRatio: 0.7, minInsertMs: 10_000, minPieceMs: 5_000 };

const AD_TITLE = /\b(sponsor(s|ed)?|ad break|ads?|advert(isement)?s?|commercial( break)?|brought to you by|word from our sponsors?)\b/i;

interface Piece {
  startMs: number;
  endMs: number;
  title: string;
  img?: string;
  url?: string;
  ad: boolean;
  source: 'feed' | 'detected';
}

function overlap(a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }): number {
  return Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));
}

/** Parts of [range] not covered by [covers]. */
function subtract(range: { startMs: number; endMs: number }, covers: { startMs: number; endMs: number }[]): { startMs: number; endMs: number }[] {
  let parts = [range];
  for (const cover of covers) {
    parts = parts.flatMap((part) => {
      if (overlap(part, cover) === 0) return [part];
      const out: { startMs: number; endMs: number }[] = [];
      if (part.startMs < cover.startMs) out.push({ startMs: part.startMs, endMs: cover.startMs });
      if (part.endMs > cover.endMs) out.push({ startMs: cover.endMs, endMs: part.endMs });
      return out;
    });
  }
  return parts;
}

/**
 * Merges detected ads into an episode's own chapters:
 * 1. a chapter titled like an ad is marked as one;
 * 2. a chapter mostly inside detected ads is marked as one, keeping its title and exact edges;
 * 3. ad time left uncovered becomes a new "Sponsor" chapter, splitting the chapter around it;
 * 4. tiny leftovers from a split join a neighbouring non-ad chapter.
 * With no chapters at all, untitled filler chapters surround the ads.
 */
export function mergeChapters(source: SourceChapter[], ads: AdSegment[], durationMs: number, options: MergeOptions = DEFAULT_MERGE): OutputChapter[] {
  const sorted = source
    .filter((c) => c.startMs >= 0 && c.startMs < durationMs)
    .sort((a, b) => a.startMs - b.startMs);
  let pieces: Piece[] = sorted.map((c, i) => ({
    startMs: c.startMs,
    endMs: Math.min(durationMs, c.endMs && c.endMs > c.startMs ? Math.min(c.endMs, sorted[i + 1]?.startMs ?? durationMs) : (sorted[i + 1]?.startMs ?? durationMs)),
    title: c.title,
    img: c.img,
    url: c.url,
    ad: false,
    source: 'feed',
  }));
  // Fill a gap before the first chapter and between chapters with untitled pieces, so the list covers the whole episode.
  const filled: Piece[] = [];
  let cursor = 0;
  for (const piece of pieces) {
    if (piece.startMs > cursor) filled.push({ startMs: cursor, endMs: piece.startMs, title: '', ad: false, source: 'feed' });
    filled.push(piece);
    cursor = piece.endMs;
  }
  if (cursor < durationMs) filled.push({ startMs: cursor, endMs: durationMs, title: '', ad: false, source: 'feed' });
  pieces = filled.filter((p) => p.endMs > p.startMs);

  const cleanAds = ads
    .map((a) => ({ ...a, startMs: Math.max(0, a.startMs), endMs: Math.min(durationMs, a.endMs) }))
    .filter((a) => a.endMs > a.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  // Rules 1 and 2: mark whole chapters.
  for (const piece of pieces) {
    if (piece.title && AD_TITLE.test(piece.title)) {
      piece.ad = true;
      continue;
    }
    const length = piece.endMs - piece.startMs;
    const covered = cleanAds.reduce((sum, ad) => sum + overlap(piece, ad), 0);
    if (piece.title !== '' && covered / length >= options.markRatio) piece.ad = true;
  }

  // Rule 3: insert what's left of each ad.
  for (const ad of cleanAds) {
    const marked = pieces.filter((p) => p.ad);
    for (const gap of subtract(ad, marked)) {
      if (gap.endMs - gap.startMs < options.minInsertMs) continue;
      const next: Piece[] = [];
      for (const piece of pieces) {
        if (piece.ad || overlap(piece, gap) === 0) {
          next.push(piece);
          continue;
        }
        if (piece.startMs < gap.startMs) next.push({ ...piece, endMs: gap.startMs });
        next.push({
          startMs: Math.max(piece.startMs, gap.startMs),
          endMs: Math.min(piece.endMs, gap.endMs),
          title: ad.sponsor ? `Sponsor: ${ad.sponsor}` : 'Sponsor',
          ad: true,
          source: 'detected',
        });
        if (piece.endMs > gap.endMs) next.push({ ...piece, startMs: gap.endMs });
      }
      pieces = next;
    }
  }

  // Join adjacent detected pieces that came from one ad crossing a chapter edge.
  const joined: Piece[] = [];
  for (const piece of pieces) {
    const last = joined.at(-1);
    if (last && last.ad && piece.ad && last.source === 'detected' && piece.source === 'detected' && last.endMs === piece.startMs && last.title === piece.title) {
      last.endMs = piece.endMs;
    } else {
      joined.push({ ...piece });
    }
  }

  // Rule 4: slivers join a non-ad neighbour (the one before if it's the same chapter, else either).
  const result: Piece[] = [];
  for (let i = 0; i < joined.length; i++) {
    const piece = joined[i]!;
    const short = !piece.ad && piece.endMs - piece.startMs < options.minPieceMs;
    const previous = result.at(-1);
    const next = joined[i + 1];
    if (short && previous && !previous.ad) {
      previous.endMs = piece.endMs;
    } else if (short && next && !next.ad) {
      next.startMs = piece.startMs;
    } else if (previous && !previous.ad && !piece.ad && previous.title === piece.title && previous.source === piece.source && previous.endMs === piece.startMs && piece.title === '') {
      previous.endMs = piece.endMs;
    } else {
      result.push(piece);
    }
  }

  // A chapterless episode with no ads has no chapters, not one untitled chapter covering it all.
  if (result.every((p) => !p.ad && p.title === '')) return [];
  return result.map((p) => {
    const out: OutputChapter = { startTime: p.startMs / 1000, endTime: p.endMs / 1000, title: p.title, source: p.source };
    if (p.img) out.img = p.img;
    if (p.url) out.url = p.url;
    if (p.ad) out.ad = true;
    return out;
  });
}

/** Reads a Podcasting 2.0 chapters JSON document. Chapters with `"toc": false` are left out, as in the app. */
export function parseChaptersJson(json: unknown): SourceChapter[] {
  const chapters = (json as { chapters?: unknown[] })?.chapters;
  if (!Array.isArray(chapters)) return [];
  const out: SourceChapter[] = [];
  for (const raw of chapters) {
    const c = raw as { startTime?: unknown; endTime?: unknown; title?: unknown; img?: unknown; url?: unknown; toc?: unknown };
    if (c.toc === false || typeof c.startTime !== 'number') continue;
    out.push({
      startMs: Math.round(c.startTime * 1000),
      endMs: typeof c.endTime === 'number' ? Math.round(c.endTime * 1000) : undefined,
      title: typeof c.title === 'string' ? c.title : '',
      img: typeof c.img === 'string' ? c.img : undefined,
      url: typeof c.url === 'string' ? c.url : undefined,
    });
  }
  return out;
}
