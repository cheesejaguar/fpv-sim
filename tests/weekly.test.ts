import { afterEach, describe, expect, test, vi } from 'vitest';
import { hasTrack, packLap, trackKey, unpackLap } from '../server/src/leaderboardCore';
import { WEEK_MS, WEEKLY_EPOCH, weeklyEventAt, weeklyEventById, weeklyOpen } from '../server/src/weeklyCore';
import { WeeklyTrials } from '../src/app/weekly';
import { CLASS_IDS } from '../src/builder/droneClass';
import { syntheticLap } from './helpers/replayLap';
import { sqliteStorage } from './helpers/sqliteStorage';

const first = weeklyEventAt(WEEKLY_EPOCH)!;
const second = weeklyEventAt(WEEKLY_EPOCH + WEEK_MS)!;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('weekly IDs are UTC Mondays and each rotation uses a stock class on an official course', () => {
  expect(weeklyEventAt(WEEKLY_EPOCH - 1)).toBeNull();
  expect(first).toMatchObject({ id: '2026-11-30', opensAt: WEEKLY_EPOCH, closesAt: WEEKLY_EPOCH + WEEK_MS });
  expect(weeklyEventAt(first.closesAt - 1)).toEqual(first);
  expect(second.id).toBe('2026-12-07');
  expect(weeklyOpen(first, first.opensAt - 1)).toBe(false);
  expect(weeklyOpen(first, first.opensAt)).toBe(true);
  expect(weeklyOpen(first, first.closesAt)).toBe(false);
  expect(weeklyEventById('2026-11-31')).toBeNull();
  expect(weeklyEventById('2026-12-01')).toBeNull();
  for (let n = 0; n < 20; n++) {
    const event = weeklyEventAt(WEEKLY_EPOCH + n * WEEK_MS)!;
    expect(weeklyEventById(event.id)).toEqual(event);
    expect(hasTrack(event.map, event.course)).toBe(true);
    expect(event.cls).not.toBe('custom');
    expect(CLASS_IDS).toContain(event.cls);
  }
});

test('weekly attempts keep the fastest recorded lap, survive a retry, and post to the named event', async () => {
  const trials = new WeeklyTrials(null);
  const lap = { ...first, summary: 'Freestyle', lapMs: 14_500.2, splitsMs: [6200.5, 7200, 8200, 9200, 10_200, 11_200, 12_200, 14_500.2], date: first.opensAt, invalid: null, replay: Promise.resolve(Uint8Array.of(1, 2)) };
  trials.onLap(lap);
  trials.start(first);
  trials.onLap({ ...lap, invalid: 'paused', lapMs: 3000 });
  trials.onLap({ ...lap, course: 'slalom', lapMs: 4000 });
  trials.onLap({ ...lap, date: first.opensAt - 1, lapMs: 3000 });
  trials.onLap({ ...lap, date: first.closesAt, lapMs: 3000 });
  trials.onLap({ ...lap, lapMs: 3000, splitsMs: [300, 500, 700, 900, 1200, 1600, 2000, 3000] });
  expect(trials.status(first.id).bestMs).toBeNull();
  expect(trials.status(first.id).processing).toBe(false);
  let encode!: (bytes: Uint8Array | null) => void;
  trials.onLap({ ...lap, replay: new Promise((resolve) => { encode = resolve; }) });
  trials.onLap({ ...lap, lapMs: 15_000 });
  expect(trials.status(first.id).processing).toBe(true);
  await vi.waitFor(() => expect(trials.status(first.id).bestMs).toBe(15_000));
  encode(Uint8Array.of(3));
  await vi.waitFor(() => expect(trials.status(first.id)).toEqual({ bestMs: 14_500, processing: false, posted: false }));
  trials.stop();
  trials.onLap({ ...lap, lapMs: 13_000 });
  trials.start(first);
  trials.onLap({ ...lap, lapMs: 13_000, replay: Promise.resolve(null) });
  await vi.waitFor(() => expect(trials.status(first.id)).toEqual({ bestMs: 14_500, processing: false, posted: false }));

  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ ok: true, stored: true, rank: 1, id: 42, entries: [] })));
  vi.stubGlobal('location', { hostname: 'fpv.example' });
  vi.stubGlobal('fetch', fetcher);
  expect(await trials.submit(first.id, 'ACE')).toMatchObject({ ok: true, stored: true, rank: 1 });
  const [url, init] = fetcher.mock.calls[0];
  expect(new URL(url).pathname).toBe(`/leaderboard/weekly/${first.id}`);
  const sent = unpackLap(init.body as Uint8Array)!;
  expect(JSON.parse(sent.json)).toMatchObject({ map: first.map, class: first.cls, initials: 'ACE', lapMs: 14_500, splitsMs: [6201, 7200, 8200, 9200, 10_200, 11_200, 12_200, 14_500] });
  expect(sent.replay).toEqual(Uint8Array.of(3));
  expect(trials.status(first.id).posted).toBe(true);
  trials.start(second);
  expect(trials.status(first.id).bestMs).toBeNull();
});

let sqlite: typeof import('node:sqlite') | undefined;
try { sqlite = await import('node:sqlite'); } catch { /* Node without SQLite support */ }
const INDEX = '../server/src/index';
const ORIGIN = 'https://fpv-sim-gamma.vercel.app';

async function server() {
  const mod = await import(/* @vite-ignore */ INDEX);
  const db = new sqlite!.DatabaseSync(':memory:');
  // A live deployment already has this table without the event column.
  db.exec(`CREATE TABLE laps (
    id INTEGER PRIMARY KEY AUTOINCREMENT, map TEXT NOT NULL, course TEXT NOT NULL, cls TEXT NOT NULL,
    owner TEXT NOT NULL, net TEXT NOT NULL, initials TEXT NOT NULL, lap_ms INTEGER NOT NULL,
    splits TEXT NOT NULL, summary TEXT NOT NULL, at INTEGER NOT NULL
  )`);
  db.prepare('INSERT INTO laps (map, course, cls, owner, net, initials, lap_ms, splits, summary, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(first.map, first.course, first.cls, 'legacy', '', 'OLD', 42_000, '[]', 'Original lap', 1);
  const storage = sqliteStorage(db);
  const obj = new mod.Leaderboard({ storage }, {});
  const stub = { fetch: (url: string, init?: RequestInit) => obj.fetch(new Request(url, init)) };
  const env = { LEADERBOARD: { idFromName: () => 'global', get: () => stub }, ALLOWED_ORIGINS: ORIGIN };
  const ask = (path: string, body?: Uint8Array<ArrayBuffer>) => mod.default.fetch(new Request(`https://relay.example/leaderboard${path}`, {
    method: body ? 'POST' : 'GET', body, headers: { Origin: ORIGIN },
  }), env) as Promise<Response>;
  return { ask, obj, db, reopen: () => new mod.Leaderboard({ storage }, {}) };
}

describe.skipIf(!sqlite)('weekly relay and SQLite board', () => {
  test('enforces the window and route, verifies replays, and preserves an isolated archive', async () => {
    const { ask, db, reopen } = await server();
    const track = trackKey(first.map, first.course);
    const l = await syntheticLap(track, first.cls, { date: first.opensAt });
    const raw = { v: 2, client: '0123456789abcdef0123456789abcdef', map: l.map, course: l.course, class: l.cls, initials: 'ACE', lapMs: l.lapMs, splitsMs: l.splitsMs, timeScale: 1 };
    const encode = (data = raw, replay = l.replay) => packLap(JSON.stringify(data), replay);
    const path = `/weekly/${first.id}`;
    vi.setSystemTime(first.opensAt - 1);
    expect((await ask(path, encode())).status).toBe(409);
    expect((await ask(path)).status).toBe(404);
    vi.setSystemTime(first.opensAt);
    expect((await ask('/weekly')).headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(await (await ask('/weekly')).json()).toMatchObject({ event: first, current: first, archive: [], entries: [], now: first.opensAt });
    expect((await ask(path, encode({ ...raw, class: 'race5' }))).status).toBe(400);
    const invalidReplay = await ask(path, encode(raw, Uint8Array.of(3)));
    expect(invalidReplay.status).toBe(400);
    expect(await invalidReplay.json()).toMatchObject({ error: expect.stringMatching(/^replay: /) });
    for (const date of [first.opensAt - 1, first.closesAt]) {
      const otherWeek = await syntheticLap(track, first.cls, { date });
      const bad = await ask(path, encode(raw, otherWeek.replay));
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ ok: false, error: 'the replay was recorded outside this weekly event' });
    }

    const post = await ask(path, encode());
    expect(post.status).toBe(200);
    const result = await post.json();
    expect(result).toMatchObject({ stored: true, rank: 1, entries: [{ initials: 'ACE', replay: true }] });
    expect((await (await ask(path, encode())).json())).toMatchObject({ stored: false, reason: 'slower', id: result.id });
    const normalPath = `?map=${first.map}&class=${first.cls}`;
    expect(await (await ask(normalPath)).json()).toMatchObject({ entries: [{ initials: 'OLD' }] });
    expect(new Uint8Array(await (await ask(`/${result.id}/replay`)).arrayBuffer())).toEqual(l.replay);
    expect(await (await ask(`/entry/${result.id}`)).json()).toMatchObject({ rank: 1, total: 1 });

    vi.setSystemTime(first.closesAt);
    expect((await ask(path, encode())).status).toBe(409);
    expect((await ask(`/weekly/${second.id}`, encode())).status).toBe(400);
    expect(await (await ask('/weekly')).json()).toMatchObject({ event: second, current: second, archive: [first], entries: [] });
    expect(await (await ask(path)).json()).toMatchObject({ event: first, current: second, entries: [{ id: result.id }] });
    expect(db.prepare('SELECT event FROM laps ORDER BY id').all()).toEqual([{ event: '' }, { event: first.id }]);
    const archive = await reopen().fetch(new Request(`https://board/weekly?event=${first.id}`));
    expect(await archive.json()).toMatchObject({ event: first, entries: [{ id: result.id, replay: true }] });
    db.close();
  });

  test('the Durable Object rejects a write if validation reached it after the week closed', async () => {
    const { obj, db } = await server();
    const lap = await syntheticLap(trackKey(first.map, first.course), first.cls);
    const raw = { v: 2, client: '0123456789abcdef0123456789abcdef', map: lap.map, course: lap.course, class: lap.cls, initials: 'ACE', lapMs: lap.lapMs, splitsMs: lap.splitsMs, timeScale: 1 };
    const body = packLap(JSON.stringify({ raw, owner: 'pilot', net: '' }), lap.replay);
    vi.setSystemTime(first.closesAt);
    const response = await obj.fetch(new Request(`https://board/submit?event=${first.id}`, { method: 'POST', body }));
    expect(response.status).toBe(409);
    expect(db.prepare('SELECT COUNT(*) AS count FROM laps').get()).toEqual({ count: 1 });
    db.close();
  });
});
