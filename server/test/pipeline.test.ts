import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAdsReply, windows } from '../src/detect.ts';
import { parseSilences } from '../src/media.ts';
import { refineAds, snap } from '../src/refine.ts';
import { chunkStarts, parseTranscription, stitch } from '../src/transcribe.ts';

test('chunks overlap and cover the whole episode', () => {
  assert.deepEqual(chunkStarts(25 * 60_000), [0, 595_000, 1_190_000]);
  assert.deepEqual(chunkStarts(5 * 60_000), [0]);
});

test('stitching keeps each overlapping segment once', () => {
  const out = stitch([
    { offsetMs: 0, segments: [{ startMs: 0, endMs: 5_000, text: 'a' }, { startMs: 596_000, endMs: 599_000, text: 'b' }, { startMs: 598_000, endMs: 600_000, text: 'c' }] },
    { offsetMs: 595_000, segments: [{ startMs: 1_000, endMs: 4_000, text: 'b again' }, { startMs: 3_000, endMs: 5_000, text: 'c again' }, { startMs: 6_000, endMs: 8_000, text: 'd' }] },
  ]);
  assert.deepEqual(out.map((s) => s.text), ['a', 'b', 'c again', 'd']);
});

test('transcription responses with and without segments', () => {
  assert.deepEqual(parseTranscription({ segments: [{ start: 1.5, end: 3, text: ' hi' }] }, 600_000), [{ startMs: 1500, endMs: 3000, text: ' hi' }]);
  assert.deepEqual(parseTranscription({ text: 'all of it' }, 600_000), [{ startMs: 0, endMs: 600_000, text: 'all of it' }]);
});

test('model replies are mapped from line numbers to times, clamped to the window', () => {
  const segments = Array.from({ length: 10 }, (_, i) => ({ startMs: i * 10_000, endMs: i * 10_000 + 9_000, text: `line ${i}` }));
  const reply = '```json\n{"ads":[{"start_line":2,"end_line":4,"sponsor":"Acme","confidence":0.9},{"start_line":8,"end_line":20,"sponsor":"null","confidence":2}]}\n```';
  assert.deepEqual(parseAdsReply(reply, segments, 0, 10), [
    { startMs: 20_000, endMs: 49_000, sponsor: 'Acme', confidence: 0.9 },
    { startMs: 80_000, endMs: 99_000, sponsor: null, confidence: 1 },
  ]);
  assert.deepEqual(parseAdsReply('no json here', segments, 0, 10), []);
});

test('transcript windows overlap', () => {
  const segments = Array.from({ length: 50 }, (_, i) => ({ startMs: i * 60_000, endMs: i * 60_000 + 59_000, text: '' }));
  assert.deepEqual(windows(segments, 20 * 60_000, 2 * 60_000), [[0, 20], [18, 38], [36, 50]]);
  // The default hour-long window takes a 50-minute episode in one go.
  assert.deepEqual(windows(segments), [[0, 50]]);
});

test('silencedetect output is parsed', () => {
  const output = '[silencedetect @ 0x1] silence_start: 12.5\n[silencedetect @ 0x1] silence_end: 13.25 | silence_duration: 0.75\n';
  assert.deepEqual(parseSilences(output), [{ startMs: 12_500, endMs: 13_250 }]);
});

test('refining joins, filters and snaps ads', () => {
  const ads = [
    { startMs: 100_000, endMs: 130_000, sponsor: null, confidence: 0.8 },
    { startMs: 132_000, endMs: 160_000, sponsor: 'Acme', confidence: 0.6 },
    { startMs: 300_000, endMs: 305_000, sponsor: 'Short', confidence: 0.9 },
    { startMs: 400_000, endMs: 460_000, sponsor: 'Weak', confidence: 0.2 },
  ];
  const silences = [{ startMs: 98_000, endMs: 99_000 }, { startMs: 161_000, endMs: 162_000 }];
  assert.deepEqual(refineAds(ads, silences, 600_000), [{ startMs: 98_500, endMs: 161_500, sponsor: 'Acme', confidence: 0.8 }]);
  assert.equal(snap(50_000, silences, 3_000), 50_000);
});
