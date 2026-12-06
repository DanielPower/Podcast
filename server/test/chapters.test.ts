import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeChapters, parseChaptersJson } from '../src/chapters.ts';

const min = (m: number) => m * 60_000;
const s = (x: number) => x * 1000;

test('a chapter mostly inside an ad is marked, keeping its title and edges', () => {
  const chapters = [
    { startMs: 0, title: 'Intro' },
    { startMs: s(60), title: 'Squarespace' },
    { startMs: s(120), title: 'Interview' },
  ];
  const out = mergeChapters(chapters, [{ startMs: s(58), endMs: s(118), sponsor: 'Squarespace' }], min(10));
  assert.deepEqual(out.map((c) => [c.startTime, c.title, c.ad ?? false, c.source]), [
    [0, 'Intro', false, 'feed'],
    [60, 'Squarespace', true, 'feed'],
    [120, 'Interview', false, 'feed'],
  ]);
});

test('an ad inside a long chapter splits it into before, ad and after', () => {
  const out = mergeChapters([{ startMs: 0, title: 'Main' }], [{ startMs: min(10), endMs: min(11), sponsor: 'Acme' }], min(30));
  assert.deepEqual(out.map((c) => [c.startTime, c.endTime, c.title, c.ad ?? false, c.source]), [
    [0, 600, 'Main', false, 'feed'],
    [600, 660, 'Sponsor: Acme', true, 'detected'],
    [660, 1800, 'Main', false, 'feed'],
  ]);
});

test('an episode with no chapters gets untitled filler around the ads', () => {
  const out = mergeChapters([], [{ startMs: min(1), endMs: min(2), sponsor: null }], min(5));
  assert.deepEqual(out.map((c) => [c.startTime, c.endTime, c.title, c.ad ?? false]), [
    [0, 60, '', false],
    [60, 120, 'Sponsor', true],
    [120, 300, '', false],
  ]);
});

test('chapters titled like ads are marked even when nothing was detected', () => {
  const out = mergeChapters([
    { startMs: 0, title: 'Intro' },
    { startMs: min(1), title: 'Ad break' },
    { startMs: min(3), title: 'A word from our sponsors' },
    { startMs: min(4), title: 'Adventure time' },
  ], [], min(10));
  assert.deepEqual(out.map((c) => c.ad ?? false), [false, true, true, false]);
});

test('an ad split by the publisher across two chapters marks both', () => {
  const out = mergeChapters([
    { startMs: 0, title: 'Intro' },
    { startMs: s(100), title: 'Sponsor A' },
    { startMs: s(130), title: 'Sponsor B' },
    { startMs: s(160), title: 'Show' },
  ], [{ startMs: s(99), endMs: s(161), sponsor: null }], min(10));
  assert.deepEqual(out.map((c) => [c.title, c.ad ?? false]), [['Intro', false], ['Sponsor A', true], ['Sponsor B', true], ['Show', false]]);
});

test('the uncovered part of an ad is inserted next to a marked chapter', () => {
  const out = mergeChapters([
    { startMs: 0, title: 'Intro' },
    { startMs: s(100), title: 'Sponsor' },
    { startMs: s(130), title: 'Show' },
  ], [{ startMs: s(100), endMs: s(160), sponsor: 'Acme' }], min(10));
  assert.deepEqual(out.map((c) => [c.startTime, c.title, c.ad ?? false]), [
    [0, 'Intro', false], [100, 'Sponsor', true], [130, 'Sponsor: Acme', true], [160, 'Show', false],
  ]);
});

test('short ad leftovers are ignored, and slivers join their neighbour', () => {
  // The ad overshoots the marked chapter by 4 s (under 10 s), so nothing is inserted.
  const marked = mergeChapters([{ startMs: 0, title: 'Intro' }, { startMs: s(60), title: 'Ads' }, { startMs: s(90), title: 'Show' }],
    [{ startMs: s(60), endMs: s(94), sponsor: null }], min(10));
  assert.deepEqual(marked.map((c) => c.title), ['Intro', 'Ads', 'Show']);
  // The ad ends 3 s before the chapter does, so the 3 s sliver joins the next non-ad chapter.
  const sliver = mergeChapters([{ startMs: 0, title: 'A' }, { startMs: s(100), title: 'B' }],
    [{ startMs: s(40), endMs: s(97), sponsor: null }], min(10));
  assert.deepEqual(sliver.map((c) => [c.startTime, c.title, c.ad ?? false]), [[0, 'A', false], [40, 'Sponsor', true], [97, 'B', false]]);
});

test('an ad crossing a chapter edge becomes one inserted chapter', () => {
  const out = mergeChapters([{ startMs: 0, title: 'One' }, { startMs: min(5), title: 'Two' }],
    [{ startMs: s(280), endMs: s(320), sponsor: null }], min(10));
  assert.deepEqual(out.map((c) => [c.startTime, c.endTime, c.title]), [[0, 280, 'One'], [280, 320, 'Sponsor'], [320, 600, 'Two']]);
});

test('chapters JSON parsing skips toc:false and keeps images and links', () => {
  const parsed = parseChaptersJson({ version: '1.2.0', chapters: [
    { startTime: 0, title: 'Intro', img: 'https://x/i.jpg' },
    { startTime: 10.5, title: 'Hidden', toc: false },
    { startTime: 20, endTime: 30, title: 'Link', url: 'https://x' },
  ] });
  assert.deepEqual(parsed, [
    { startMs: 0, endMs: undefined, title: 'Intro', img: 'https://x/i.jpg', url: undefined },
    { startMs: 20_000, endMs: 30_000, title: 'Link', img: undefined, url: 'https://x' },
  ]);
});

test('an episode with no chapters and no ads gets no chapters', () => {
  assert.deepEqual(mergeChapters([], [], min(30)), []);
  assert.deepEqual(mergeChapters([], [{ startMs: s(10), endMs: s(12), sponsor: null }], min(30)), []);
  assert.equal(mergeChapters([{ startMs: 0, title: 'Main' }], [], min(30)).length, 1);
});
