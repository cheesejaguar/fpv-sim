// Leaderboard, client side: the drone class and summary of a build, the arcade initials entry,
// which laps count (every gate in order, real time, time scale 1), personal bests and the optional
// post (never opened by itself), and the stored values.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Scene } from 'three';
import { CUSTOM_SUMMARY_RE, parseSubmission, unpackLap } from '../server/src/leaderboardCore';
import type { ReplayHeader } from '../server/src/replayFormat';
import { courseOf, defaultInitials, LapBoard, NO_REPLAY, onBoard } from '../src/app/leaderboard';
import { MemoryKv } from '../src/worker/kv';
import { KEYS, KV, validPbs } from '../src/app/persist';
import { activeRaceGhost, lapInvalid, newRace, onGate, onRespawn, resetLaps } from '../src/app/race';
import { prepareRaceGhost, selectRaceGhost } from '../src/app/raceGhost';
import { ReplayTrack } from '../src/app/replayTrack';
import { BATTERIES, FRAMES, MOTORS } from '../src/data/catalog';
import { buildDrone, DEFAULT_SPEC, DroneSpec, PRESETS } from '../src/builder/derive';
import { droneClass, droneSummary, presetOf } from '../src/builder/droneClass';
import { formatLap, parseEntry } from '../src/net/leaderboard';
import { initialsEdit, initialsState } from '../src/ui/menu/initials';
import { MAPS } from '../src/maps/maps';
import { withCourse } from '../src/maps/world';
import { RaceGhostRenderer } from '../src/render/raceGhost';
import { R, REC } from '../src/worker/shared';
import { syntheticLap } from './helpers/replayLap';

const memKv = (): KV & { m: Map<string, string> } => { const m = new Map<string, string>(); return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } }; };
const whoop = PRESETS.find((p) => /65 mm/.test(p.name))!;

describe('drone class and summary', () => {
  test('a preset is its class, also renamed, with another camera angle or prop direction', () => {
    expect(droneClass(DEFAULT_SPEC)).toBe('freestyle5');
    expect(droneClass(structuredClone(whoop))).toBe('whoop65');
    expect(droneClass({ ...whoop, name: 'My whoop', cameraUptiltDeg: 35, propDirection: 'props-in' })).toBe('whoop65');
    expect(presetOf({ ...PRESETS[1] })?.name).toBe('5" Race 4S');
  });

  test('any other part or setting makes it custom', () => {
    expect(droneClass({ ...DEFAULT_SPEC, prop: 'p-hq5043' })).toBe('custom');
    expect(droneClass({ ...DEFAULT_SPEC, extraMassG: 26 })).toBe('custom');
    expect(droneClass({ ...DEFAULT_SPEC, overrides: { kv: 2000 } })).toBe('custom');
    expect(droneClass({ ...DEFAULT_SPEC, overrides: {} })).toBe('freestyle5');
  });

  test('summaries: the preset name, or size · motor · cells (overrides included)', () => {
    expect(droneSummary(buildDrone(whoop))).toBe('65 mm Tiny Whoop 1S');
    const s = (spec: DroneSpec) => droneSummary(buildDrone(spec));
    expect(s({ ...DEFAULT_SPEC, prop: 'p-hq5043' })).toBe('Custom · 5" · 2207 1950KV · 6S');
    expect(s({ ...whoop, extraMassG: 2 })).toBe('Custom · 65 mm · 0702 26000KV · 1S');
    expect(s({ ...DEFAULT_SPEC, overrides: { kv: 2150, cells: 4 } })).toBe('Custom · 5" · 2207 2150KV · 4S');
  });

  test('every frame, motor and battery gives a summary the server accepts', () => {
    const specs: DroneSpec[] = [...FRAMES.map((f) => ({ ...DEFAULT_SPEC, frame: f.id })), ...MOTORS.map((m) => ({ ...DEFAULT_SPEC, motor: m.id })), ...BATTERIES.map((b) => ({ ...DEFAULT_SPEC, battery: b.id }))];
    let custom = 0;
    for (const spec of specs) {
      const sum = droneSummary({ spec, info: { components: buildDrone(spec).info.components } as any });
      if (droneClass(spec) === 'custom') { custom++; expect(CUSTOM_SUMMARY_RE.test(sum), sum).toBe(true); }
      else expect(sum).toBe(presetOf(spec)!.name); // a preset posts under its class name
    }
    expect(custom).toBeGreaterThan(specs.length / 2);
  });
});

describe('arcade initials', () => {
  test('up / down cycle the letter (wrapping), left / right move, typing fills and moves on', () => {
    let s = initialsState('ACE');
    s = initialsEdit(s, { cycle: 1 }); expect(s.letters.join('')).toBe('BCE');
    s = initialsEdit(initialsEdit(s, { cycle: -1 }), { cycle: -1 }); expect(s.letters.join('')).toBe('ZCE');
    s = initialsEdit(s, { move: -1 }); expect(s.pos).toBe(0); // clamped
    s = initialsEdit(s, { move: 1 }); s = initialsEdit(s, { move: 1 }); s = initialsEdit(s, { move: 1 }); expect(s.pos).toBe(2);
    s = initialsEdit(initialsState('AAA'), { type: 'j' }); expect([s.letters.join(''), s.pos]).toEqual(['JAA', 1]);
    s = initialsEdit(initialsEdit(s, { type: 'o' }), { type: 'y' }); expect([s.letters.join(''), s.pos]).toEqual(['JOY', 2]);
    s = initialsEdit(s, { type: 'z' }); expect([s.letters.join(''), s.pos]).toEqual(['JOZ', 2]); // the last letter is overwritten
    expect(initialsEdit(s, { type: '7' })).toBe(s);
    expect(initialsEdit(s, { back: true }).pos).toBe(1);
  });

  test('prefill: the last initials, else the callsign, else AAA', () => {
    expect(initialsState('ab').letters.join('')).toBe('AAA');
    expect(defaultInitials('MAX', 'Pilot')).toBe('MAX');
    expect(defaultInitials('', 'Pilot')).toBe('PIL');
    expect(defaultInitials('', 'Zé 7')).toBe('ZEA');
    expect(defaultInitials('', '🚁')).toBe('AAA');
  });
});

// ---------------------------------------------------------------------------------------------
// Laps

function rig(timeScale = 1) {
  const sent: number[] = [], laps: any[] = [];
  const lb = new LapBoard(memKv());
  const gates = [0, 1, 2].map((id) => ({ id, kind: 'square', c: { x: id * 10, y: 0, z: 0 }, yaw: 0, width: 2, height: 2 }));
  const ctx: any = {
    map: { id: 'field', gates }, race: newRace(), sim: { timeScale }, spec: DEFAULT_SPEC, build: { spec: DEFAULT_SPEC, info: {} },
    mp: { sendLap: (n: number) => sent.push(n) }, lb, replays: { finishLap: (l: any) => { laps.push(l); return Promise.resolve(null); } },
  };
  const pass = (gate: number, t: number, wall = t * 1000) => onGate(ctx, gate, t, wall);
  return { ctx, lb, sent, laps, pass };
}

describe('lap validity', () => {
  test('a lap passes every gate in order and records the splits', () => {
    const { ctx, lb, sent, laps, pass } = rig();
    pass(0, 10); pass(1, 14); pass(2, 18.5); pass(0, 22.25);
    // its replay: from the start through gate 0, every pass in lap time, the lap as the board keeps it
    expect(laps).toEqual([expect.objectContaining({ start: 10, gates: [{ id: 0, t: 0 }, { id: 1, t: 4 }, { id: 2, t: 8.5 }, { id: 0, t: 12.25 }] })]);
    expect(laps[0].meta).toMatchObject({ map: 'field', course: '', cls: 'freestyle5', lapMs: 12_250, splitsMs: [4000, 8500, 12_250], timeScale: 1, invalid: null });
    expect(ctx.race.lapCount).toBe(1);
    expect(ctx.race.lastLap).toBeCloseTo(12.25);
    expect(sent).toEqual([1]);
    expect(lb.pbs['field|freestyle5']).toMatchObject({ lapMs: 12_250, splitsMs: [4000, 8500, 12_250], summary: '5" Freestyle 6S' });
  });

  test('a skipped gate (a message from before a respawn) never completes a lap', () => {
    const { ctx, pass } = rig();
    pass(0, 10); pass(2, 12); pass(0, 13); // gate 1 missing
    expect(ctx.race.lapCount).toBe(0);
    pass(1, 15); pass(2, 17); pass(0, 20); // the lap started at 13 is whole
    expect(ctx.race.lapCount).toBe(1);
    expect(ctx.race.lastLap).toBeCloseTo(7);
    pass(0, 21); // gate 0 again at once: not a lap
    expect(ctx.race.lapCount).toBe(1);
    pass(7, 22); // not this map's
    expect(ctx.race.nextGate).toBe(1);
  });

  test('a school lap updates the HUD without entering competitive results', () => {
    const { ctx, lb, sent, laps, pass } = rig();
    ctx.flightSchool = true;
    pass(0, 10); pass(1, 14); pass(2, 18);
    expect(pass(0, 22)).toBeUndefined();
    expect(ctx.race).toMatchObject({ lapCount: 1, lastLap: 12, nextGate: 1 });
    expect(sent).toEqual([]);
    expect(laps).toEqual([]);
    expect(lb.pending).toBeNull();
    expect(lb.pbs).toEqual({});
  });

  test('a late or repeated gate message does not rewind a lap or its splits', () => {
    const { ctx, pass } = rig();
    pass(0, 10); pass(1, 14);
    pass(0, 9); pass(2, 14); pass(2, NaN);
    expect(ctx.race.nextGate).toBe(2);
    expect(ctx.race.splits).toEqual([4]);
    pass(2, 17);
    expect(pass(0, 21)?.splitsMs).toEqual([4000, 7000, 11_000]);
  });

  test('slow motion, pauses and a changed drone don’t count', () => {
    expect(lapInvalid({ timeScale: 0.5, simLap: 20, wallLap: 40, clsAtStart: 'a', cls: 'a' })).toMatch(/Slow motion/);
    expect(lapInvalid({ timeScale: 1, simLap: 20, wallLap: 26, clsAtStart: 'a', cls: 'a' })).toMatch(/paused/);
    expect(lapInvalid({ timeScale: 1, simLap: 20, wallLap: 20.3, clsAtStart: 'a', cls: 'a' })).toBeNull(); // message timing slack
    expect(lapInvalid({ timeScale: 1, simLap: 20, wallLap: 20, clsAtStart: 'a', cls: 'b' })).toMatch(/drone/);
    const slow = rig(0.5);
    slow.pass(0, 10, 0); slow.pass(1, 12, 4000); slow.pass(2, 14, 8000); slow.pass(0, 16, 12_000);
    expect(slow.ctx.race.lapCount).toBe(1); // still a lap on the HUD
    expect(slow.lb.pbs['field|freestyle5']).toBeUndefined();
    expect(slow.lb.pending).toBeNull();
    expect(slow.lb.note).toMatchObject({ kind: 'invalid', text: expect.stringMatching(/time scale 0\.50/) });
    // paused mid-lap (the menu): real time ran on, the sim didn't
    const paused = rig();
    paused.pass(0, 10, 10_000); paused.pass(1, 12, 12_000); paused.pass(2, 14, 60_000); paused.pass(0, 16, 62_000);
    expect(paused.lb.pbs['field|freestyle5']).toBeUndefined();
  });
});

describe('racing a replay', () => {
  test('loads a recorded lap only for its course, gate order, drone class and selected time', async () => {
    const lap = await syntheticLap('practice:figure8');
    const source = { ...lap, name: 'ACE' };
    const practice = MAPS.practice(), map = withCourse(practice, lap.course);
    const ghost = await prepareRaceGhost(lap.replay, source, map, DEFAULT_SPEC);
    expect(ghost.track.passes[0]).toBe(0);
    await expect(prepareRaceGhost(lap.replay, source, withCourse(practice, 'slalom'), DEFAULT_SPEC)).rejects.toThrow(/same course/);
    await expect(prepareRaceGhost(lap.replay, source, map, whoop)).rejects.toThrow(/drone class/);
    const gates = map.gates.slice().reverse();
    const wrongOrder = { ...map, gates, courses: [{ id: lap.course, name: 'Figure eight', gates }] };
    await expect(prepareRaceGhost(lap.replay, source, wrongOrder, DEFAULT_SPEC)).rejects.toThrow(/gate order/);
    await expect(prepareRaceGhost(lap.replay, { ...source, lapMs: lap.lapMs + 1 }, map, DEFAULT_SPEC)).rejects.toThrow(/selected lap/);
  });

  test('starts at gate zero, compares splits, and debriefs the biggest sector loss', () => {
    const { ctx, laps, pass } = rig();
    ctx.link = { reset: vi.fn() };
    const passes = [0, 4, 8, 12];
    const header = {
      n: 1201, rate: 100, t0: 0, lapMs: 12_000, splitsMs: [4000, 8000, 12_000],
      gates: passes.map((t, i) => ({ id: i % 3, t })),
    } as ReplayHeader;
    const source = { map: 'field', course: '', cls: 'freestyle5', lapMs: header.lapMs, name: 'ACE' };
    const ghost = { source, track: new ReplayTrack({ header, columns: {}, osd: [] }) };
    selectRaceGhost(ctx, ghost);
    expect(activeRaceGhost(ctx)).toBeNull();
    pass(0, 20);
    expect(activeRaceGhost(ctx)).toBe(ghost);
    expect(ctx.race.ghostStart).toBe(20);
    pass(1, 24.5);
    expect(ctx.race.ghostSplit).toMatchObject({ index: 1, deltaMs: 500, sectorMs: 500 });
    pass(2, 30.5);
    expect(ctx.race.ghostSplit).toMatchObject({ index: 2, deltaMs: 2500, sectorMs: 2000 });
    const result = pass(0, 35);
    expect(result).toMatchObject({ lapMs: 15_000, invalid: null });
    expect(laps[0].comparison).toMatchObject({ name: 'ACE', largestLoss: { index: 2, start: 4.5, end: 10.5, sectorMs: 2000 } });
    expect(ctx.race.ghostSplit).toMatchObject({ index: 3, deltaMs: 3000 });
    expect(ctx.race.ghostStart).toBe(35);
    onRespawn(ctx);
    expect(activeRaceGhost(ctx)).toBeNull();
    expect(ctx.race.ghostSplit).toBeNull();
    pass(0, 40); pass(2, 43);
    expect(activeRaceGhost(ctx)).toBeNull(); // skipped gate invalidates this comparison
    pass(0, 44);
    expect(activeRaceGhost(ctx)).toBe(ghost);
    pass(1, 47.5);
    expect(ctx.race.ghostSplit).toMatchObject({ index: 1, deltaMs: -500 });
    ctx.race.lapStart = -1; // a practice-point recall cancels this lap without respawning
    expect(activeRaceGhost(ctx)).toBeNull();
    expect(ctx.race.ghostSplit).toBeNull();
    pass(0, 50);
    expect(activeRaceGhost(ctx)).toBe(ghost);
    ctx.spec = whoop;
    expect(activeRaceGhost(ctx)).toBeNull();
    resetLaps(ctx);
    expect(ctx.race.ghost).toBeNull();
  });

  test('renders one ghost at the frame’s lap time and hides it before the start and after the finish', async () => {
    const { ctx, pass } = rig();
    const lap = await syntheticLap('practice:figure8');
    ctx.map = withCourse(MAPS.practice(), lap.course);
    ctx.build = buildDrone(ctx.spec);
    const scene = new Scene();
    ctx.scene = { scene };
    const ghost = await prepareRaceGhost(lap.replay, { ...lap, name: 'ACE' }, ctx.map, ctx.spec);
    const renderer = new RaceGhostRenderer();
    selectRaceGhost(ctx, ghost);
    pass(ctx.map.gates[0].id, 20);
    renderer.update(ctx, 19.99);
    expect(scene.children).toHaveLength(0);
    renderer.update(ctx, 21);
    expect(scene.children).toHaveLength(1);
    const model = scene.children[0], pose = new Float64Array(REC);
    ghost.track.sample(1, pose);
    expect(model.position.toArray()).toEqual([pose[R.px], pose[R.pz], -pose[R.py]]);
    renderer.update(ctx, 22);
    expect(scene.children).toEqual([model]);
    renderer.update(ctx, 21 + ghost.track.lap);
    expect(model.visible).toBe(false);
    selectRaceGhost(ctx, null);
    renderer.update(ctx, null);
    expect(scene.children).toHaveLength(0);
  });
});

describe('personal bests and posting', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const lap = (lapMs: number, extra: object = {}) => ({ map: 'field', course: '', cls: 'freestyle5', summary: '5" Freestyle 6S', lapMs, splitsMs: [lapMs / 2, lapMs], date: Date.now(), invalid: null, replay: Promise.resolve(Uint8Array.of(7, 7, lapMs % 256)), ...extra });

  test('only a faster lap is a new best; it waits for the pilot (nothing opens by itself)', () => {
    const kv = memKv(), lb = new LapBoard(kv);
    expect(lb.onLap(lap(30_000), 0)).toBe('pb');
    expect(lb.pending).toMatchObject({ lapMs: 30_000, prevMs: null });
    expect(lb.noteNow(100)?.kind).toBe('pb');
    expect(lb.noteNow(6000)).toBeNull(); // a short note
    expect(lb.onLap(lap(31_000), 7000)).toBeNull();
    expect(lb.onLap(lap(29_000), 8000)).toBe('pb');
    expect(lb.pending).toMatchObject({ lapMs: 29_000, prevMs: 30_000 });
    expect(new LapBoard(kv).pbs['field|freestyle5'].lapMs).toBe(29_000); // stored
    lb.skip();
    expect(lb.pending).toBeNull();
    expect(lb.offer('field', '', 'freestyle5')).toMatchObject({ lapMs: 29_000 }); // posted later, from the board
  });

  test('maps from disk keep a local best, without a board', () => {
    const lb = new LapBoard(memKv());
    expect(onBoard('local-abc', '')).toBe(false);
    expect(lb.onLap(lap(30_000, { map: 'local-abc' }), 0)).toBe('pb');
    expect(lb.pending).toBeNull();
    expect(lb.note?.text).toMatch(/no global leaderboard/);
  });

  test('a best can be selected while its replay is still being recorded', async () => {
    const lb = new LapBoard(memKv(), new MemoryKv());
    let finish!: (bytes: Uint8Array) => void;
    const replay = new Promise<Uint8Array>((resolve) => { finish = resolve; });
    lb.onLap(lap(30_000, { map: 'local-abc', replay }), 0);
    const pending = lb.localReplay('local-abc', '', 'freestyle5');
    const bytes = Uint8Array.of(7, 7, 7);
    finish(bytes);
    expect(await pending).toEqual(bytes);
    expect(await lb.localReplay('local-abc', '', 'freestyle5')).toEqual(bytes);
  });

  test('keeps the best available for racing and posting when replay storage fails', async () => {
    const lb = new LapBoard(memKv(), { unavailable: 'blocked', get: async () => undefined, set: async () => false });
    lb.onLap(lap(30_000), 0);
    const offered = lb.offer('field', '', 'freestyle5')!;
    vi.stubGlobal('location', { hostname: 'example.com' });
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ ok: true, stored: true, id: 42, entries: [] })));
    vi.stubGlobal('fetch', fetcher);
    expect(await lb.submit(offered, 'ACE')).toMatchObject({ ok: true, stored: true });
    const bytes = Uint8Array.of(7, 7, 30_000 % 256);
    expect(unpackLap(fetcher.mock.calls[0][1].body as Uint8Array)?.replay).toEqual(bytes);
    expect(await lb.localReplay('field', '', 'freestyle5')).toEqual(bytes);
    lb.onLap(lap(29_000, { replay: Promise.resolve(null) }));
    expect(await lb.localReplay('field', '', 'freestyle5')).toBeNull();
  });

  test('posting sends a lap the server accepts and remembers the entry', async () => {
    let sent: any = null;
    vi.stubGlobal('location', { hostname: 'example.com' });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const env = unpackLap(init.body as Uint8Array)!;
      sent = { url, type: (init.headers as Record<string, string>)['Content-Type'], body: JSON.parse(env.json), replay: [...env.replay] };
      return new Response(JSON.stringify({ ok: true, stored: true, id: 42, rank: 3, entries: [{ id: 7, initials: 'TOP', lapMs: 20_000, cls: 'freestyle5', summary: '5" Freestyle 6S', at: 1 }] }));
    });
    const kv = memKv(), lb = new LapBoard(kv);
    lb.onLap({ ...lap(24_000), splitsMs: Array.from({ length: 13 }, (_, i) => ((i + 1) * 24_000) / 13) }, 0);
    const r = await lb.submit(lb.pending!, 'ACE');
    expect(r).toMatchObject({ ok: true, stored: true, id: 42, rank: 3 });
    expect(sent.url).toBe('https://fpv-sim-rooms.newsanjose.workers.dev/leaderboard');
    expect(sent.type).toBe('application/vnd.fpv-sim.lap');
    expect(parseSubmission(sent.body).ok).toBe(true);
    expect(sent.replay).toEqual([7, 7, 24_000 % 256]); // the lap's replay goes with it
    expect(lb.pending).toBeNull();
    expect(lb.isMine(42)).toBe(true);
    lb.onLap(lap(23_000), 10_000); // a newer best, not posted (yet): the entry on the board is still the pilot's
    expect(new LapBoard(kv).isMine(42)).toBe(true);
    expect(lb.initials).toBe('ACE');
    expect(lb.record('field', '', 'freestyle5')).toMatchObject({ initials: 'TOP' });
  });

  test('a best’s replay is kept (one per board), watched and posted later; none, no post', async () => {
    const replays = new MemoryKv(), kv = memKv();
    const lb = new LapBoard(kv, replays);
    lb.onLap(lap(30_000), 0);
    await new Promise((r) => setTimeout(r));
    expect([...(await lb.localReplay('field', '', 'freestyle5'))!]).toEqual([7, 7, 30_000 % 256]);
    // a later session posts it from the board: the stored replay goes along
    const later = new LapBoard(kv, replays);
    let posted: number[] = [];
    vi.stubGlobal('location', { hostname: 'example.com' });
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => { posted = [...unpackLap(init.body as Uint8Array)!.replay]; return new Response(JSON.stringify({ ok: true, stored: true, id: 5, rank: 1, entries: [] })); });
    expect((await later.submit(later.offer('field', '', 'freestyle5')!, 'ACE')).ok).toBe(true);
    expect(posted).toEqual([7, 7, 30_000 % 256]);
    // a lap without a recording (flown before replays existed, or lost to a stall) can't be posted
    const bare = new LapBoard(memKv(), new MemoryKv());
    bare.onLap(lap(28_000, { replay: Promise.resolve(null) }), 0);
    vi.stubGlobal('fetch', async () => { throw new Error('must not post'); });
    expect(await bare.submit(bare.pending!, 'ACE')).toMatchObject({ ok: false, error: NO_REPLAY });
    // a slower lap's replay never replaces the best's
    lb.onLap(lap(31_000), 1000);
    await new Promise((r) => setTimeout(r));
    expect([...(await lb.localReplay('field', '', 'freestyle5'))!]).toEqual([7, 7, 30_000 % 256]);
  });

  test('offline: the best stays pending to post later', async () => {
    vi.stubGlobal('location', { hostname: 'example.com' });
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
    const lb = new LapBoard(memKv());
    lb.onLap(lap(24_000), 0);
    const r = await lb.submit(lb.pending!, 'ACE');
    expect(r).toMatchObject({ ok: false, error: 'Could not reach the leaderboard server.' });
    expect(lb.pending).not.toBeNull();
  });
});

describe('stored values and server replies', () => {
  test('personal bests: bad keys and records are dropped', () => {
    const t = validPbs({ 'field|freestyle5': { lapMs: 20_000, splitsMs: [10_000, 20_000], at: 5, summary: 'x', submitted: { id: 3, at: 6 } }, 'practice:slalom|custom': { lapMs: 1, splitsMs: 'no', at: 1, summary: 7 }, 'BAD KEY': { lapMs: 1, at: 1 }, 'field|race5': { lapMs: -3, at: 1 } });
    expect(Object.keys(t)).toEqual(['field|freestyle5', 'practice:slalom|custom']);
    expect(t['practice:slalom|custom']).toEqual({ lapMs: 1, splitsMs: [], at: 1, summary: '' });
    expect(validPbs('junk')).toEqual({});
    const kv = memKv();
    kv.setItem(KEYS.pbs, '{not json');
    expect(new LapBoard(kv).pbs).toEqual({});
  });

  test('board entries from a relay are checked', () => {
    expect(parseEntry({ id: 1, initials: 'ACE', lapMs: 20_000, cls: 'freestyle5', summary: '5" Freestyle 6S', at: 1 })).toMatchObject({ initials: 'ACE' });
    expect(parseEntry({ id: 1, initials: '<b>', lapMs: 20_000, cls: 'freestyle5' })).toBeNull();
    expect(parseEntry({ id: 1, initials: 'ACE', lapMs: 20_000, cls: 'rocket' })).toBeNull();
    expect(parseEntry({ id: 1, initials: 'ACE', lapMs: 20_000, cls: 'custom', summary: '<img src=x onerror=alert(1)>' })?.summary).not.toMatch(/[<>=()]/);
  });

  test('lap times read m:ss.mmm', () => {
    expect(formatLap(23_456)).toBe('0:23.456');
    expect(formatLap(83_007)).toBe('1:23.007');
    expect(formatLap(0)).toBe('—');
  });

  test('a map flying one of its courses is that course', () => {
    const gates = [{ id: 1 }], other = [{ id: 2 }];
    expect(courseOf({ gates, courses: [{ id: 'a', gates: other }, { id: 'b', gates }] } as any)).toBe('b');
    expect(courseOf({ gates } as any)).toBe('');
  });
});
