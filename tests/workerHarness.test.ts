// The real simulation worker (src/worker/sim.worker.ts), run in Node on a fake clock: the firmware
// is loaded from public/bf, the worker's own message handler and loop run unchanged, and the test
// advances performance.now() itself, so every physics step happens at a sim time the test controls.
// Two runs with the same inputs must produce bit-identical state rings (everything in the plant and
// the FC hardware models is seeded), a scripted flight must arm, climb and roll, and a reproducible
// run recorded by the worker must re-simulate headless to the same states, step for step.
// Skipped when the firmware hasn't been built (npm run firmware).
import { existsSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { DEFAULT_SPEC, PRESETS, type DroneSpec } from '../src/builder/derive';
import { AP } from '../src/ap/apHost.mjs';
import type { ApSpawn } from '../src/ap/apLink';
import { apModuleFile, nodeSpawn } from '../src/ap/apNode';
import { nodeFirmware, installNodeHost } from '../src/headless/node';
import { replayRun } from '../src/headless/replay';
import { MemoryKv } from '../src/worker/kv';
import { decodeRun } from '../src/worker/runLog';
import { createShared, DEFAULT_SETTINGS, FromWorker, R, REC, RING_N, SimSettings, ToWorker } from '../src/worker/shared';

const FW = new URL('../public/bf/betaflight.mjs', import.meta.url);
const have = existsSync(FW);

/**
 * One scripted session through the worker; returns every ring record written, in order. The script
 * sets the sticks and may return a message for the worker; runStart / runStop are waited for (the
 * clock stands still meanwhile), and marks[] holds the record index where each one took effect.
 */
async function session(script: (t: number, rc: Float32Array) => ToWorker | void, seconds: number,
  opts: { spec?: DroneSpec; paused?: boolean; spawnAp?: ApSpawn; storage?: MemoryKv } = {}) {
  vi.resetModules();
  const msgs: FromWorker[] = [];
  let now = 1000;
  const g = globalThis as Record<string, unknown>;
  g.self = globalThis;
  g.postMessage = (m: FromWorker) => { msgs.push(m); };
  const perf = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const date = vi.spyOn(Date, 'now').mockImplementation(() => 1.7e12 + now);
  const mod = await import(/* @vite-ignore */ pathToFileURL(FW.pathname.replace(/^\/([A-Za-z]:)/, '$1')).href);
  // (a fresh module graph per session: spy on the copy the worker will import)
  const { Betaflight } = await import('../src/bf/bfModule');
  const prefetch = vi.spyOn(Betaflight, 'prefetch').mockImplementation(() => ({ glue: Promise.resolve(''), wasm: new Promise(() => {}) }));
  const load = vi.spyOn(Betaflight, 'load').mockImplementation(() => Betaflight.fromFactory(mod.default));
  const apSpawn = await import('../src/ap/apSpawn');
  const mockAp = opts.spawnAp && vi.spyOn(apSpawn, 'browserSpawn').mockImplementation(opts.spawnAp);
  const mockApUrl = opts.spawnAp && vi.spyOn(apSpawn, 'apModuleUrl').mockImplementation((v) => v);
  const { IdbKv } = await import('../src/worker/kv');
  const get = opts.storage && vi.spyOn(IdbKv.prototype, 'get').mockImplementation(opts.storage.get.bind(opts.storage));
  const set = opts.storage && vi.spyOn(IdbKv.prototype, 'set').mockImplementation(opts.storage.set.bind(opts.storage));
  // The next channel post marks the end of a tick. Deliver it explicitly after moving the
  // fake clock, with no host timer and no live ports left over between worker imports.
  let scheduled = false;
  const channel = {
    port1: { onmessage: null as ((ev: { data: number }) => void) | null },
    port2: { postMessage: () => { scheduled = true; } },
  };
  try {
    const MessageChannel = globalThis.MessageChannel;
    globalThis.MessageChannel = class {
      port1 = channel.port1;
      port2 = channel.port2;
    } as unknown as typeof MessageChannel;
    try { await import('../src/worker/sim.worker'); } finally { globalThis.MessageChannel = MessageChannel; }
    const onmessage = g.onmessage as (ev: { data: ToWorker }) => void;
    const sh = createShared();
    const settings: SimSettings = { ...DEFAULT_SETTINGS, mapId: 'field', paused: opts.paused ?? false, autoRate: false, wind: { speed: 3, direction: 200, turbulence: 1, gusts: 1 } };
    sh.rc.fill(1500); sh.rc[2] = 1000; sh.rc[4] = 1000; sh.rc[5] = 1000; sh.rc[6] = 1000; sh.rc[7] = 1000;
    onmessage({ data: { type: 'init', sab: sh.sab, spec: opts.spec ?? DEFAULT_SPEC, settings } });
    let spins = 0;
    while (!scheduled && !msgs.some((m) => m.type === 'fatal')) {
      if (++spins > 30000) throw new Error('no boot');
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(msgs.find((m) => m.type === 'fatal' || m.type === 'fwMissing')).toBeUndefined();
    expect(msgs.some((m) => m.type === 'ready')).toBe(true);
    const recs: number[][] = [];
    let read = Atomics.load(sh.ctrl, 1);
    const drain = () => {
      const head = Atomics.load(sh.ctrl, 1);
      for (; read < head; read++) { const o = (read % RING_N) * REC; recs.push(Array.from(sh.ring.subarray(o, o + REC))); }
    };
    // 2 ms of wall time per round: the loop steps exactly that much sim time (timeScale 1)
    const marks: number[] = [];
    for (let k = 0; k < seconds * 500; k++) {
      const tSim = recs.length ? recs[recs.length - 1][R.t] : 0;
      const msg = script(tSim, sh.rc);
      if (msg) {
        const n0 = msgs.length;
        onmessage({ data: msg });
        const want = msg.type === 'runStart' ? 'runState' : msg.type === 'runStop' ? 'run'
          : msg.type === 'garageApply' ? 'garageApplied' : msg.type === 'cliBatch' ? 'cliBatchDone'
            : msg.type === 'ap' ? 'apResult' : msg.type === 'settings' ? 'mapLoaded' : null;
        let w = 0;
        if (want) while (!msgs.slice(n0).some((m) => m.type === want)) { if (++w > 200000) throw new Error(`no ${want}`); await new Promise((r) => setTimeout(r, 0)); }
        drain(); marks.push(recs.length);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      now += 2;
      scheduled = false;
      channel.port1.onmessage!({ data: 0 });
      if (!scheduled) throw new Error(`worker loop stopped: ${JSON.stringify(msgs.at(-1))}`);
      drain();
    }
    return { recs, msgs, marks };
  } finally {
    channel.port1.onmessage = null;
    perf.mockRestore(); date.mockRestore(); prefetch.mockRestore(); load.mockRestore();
    mockAp?.mockRestore(); mockApUrl?.mockRestore(); get?.mockRestore(); set?.mockRestore();
    (g.self as { onmessage?: unknown }).onmessage = null;
  }
}

/** Wait out Betaflight's boot grace and gyro calibration, arm at 4 s, climb, then a roll input. */
function flight(t: number, rc: Float32Array) {
  rc[4] = t > 4 ? 1900 : 1000;
  rc[2] = t < 4.5 ? 1000 : t < 6 ? 1550 : 1450;
  rc[0] = t > 6 && t < 6.3 ? 1700 : 1500;
}

/**
 * A reproducible run: started at 1 s, armed at 4.5 s (boot grace after the run's FC reboot), a climb
 * and turns with a practice point kept at 6.4 s and flown back to at 7.0 s, a respawn, stopped at 8 s.
 */
let phase = 0;
function runFlight(t: number, rc: Float32Array): ToWorker | void {
  if (phase === 0 && t > 1) { phase = 1; return { type: 'runStart', seed: 4242 }; }
  if (phase === 0) return;
  rc[4] = t > 5.5 && t < 7.5 ? 1900 : 1000;
  rc[2] = t < 5.8 ? 1000 : t < 6.8 ? 1600 : 1420;
  rc[0] = 1500 + 200 * Math.sin(t * 7);
  rc[3] = 1500 + 100 * Math.sin(t * 3);
  if (phase === 1 && t > 6.4) { phase = 2; return { type: 'practice', op: 'mark' }; }
  if (phase === 2 && t > 7.0) { phase = 3; return { type: 'practice', op: 'recall' }; }
  if (phase === 3 && t > 7.6) { phase = 4; return { type: 'reset', repair: true, fullBattery: true }; }
  if (phase === 4 && t > 8.2) { phase = 5; return { type: 'runStop', id: 1 }; }
}

describe.skipIf(!have)('simulation worker in Node (fake clock)', () => {
  test('map acknowledgments distinguish course switches and mark older poses', async () => {
    let course = 0;
    const { msgs } = await session((t) => {
      if (course === 0 && t >= 0.01) {
        course++;
        return { type: 'settings', settings: { ...DEFAULT_SETTINGS, mapId: 'practice', courseId: 'slalom' } };
      }
      if (course === 1 && t >= 0.025) {
        course++;
        return { type: 'settings', settings: { ...DEFAULT_SETTINGS, mapId: 'practice', courseId: 'figure8' } };
      }
    }, 0.06);
    const selected = msgs.filter((m) => m.type === 'mapLoaded');
    expect(selected.map(({ id, courseId, spawnId, ok }) => [id, courseId, spawnId, ok])).toEqual([
      ['field', '', '', true], ['practice', 'slalom', '', true], ['practice', 'figure8', '', true],
    ]);
    expect(selected[1].ringHead).toBeGreaterThan(selected[0].ringHead);
    expect(selected[2].ringHead).toBeGreaterThan(selected[1].ringHead);
  }, 60000);

  test('garage applies and backs up a tune, rejects armed switches, rolls back rejected lines, and resets a tuneless build', async () => {
    const whoop = PRESETS[5], race = PRESETS[1];
    const commands: ToWorker[] = [
      { type: 'garageApply', id: 1, spec: whoop, tune: 'set craft_name = GARAGE_A\nset p_roll = 82' },
      { type: 'garageApply', id: 2, spec: race, tune: null },
      { type: 'garageApply', id: 3, spec: race, tune: 'set craft_name = GARAGE_B\nset not_a_betaflight_var = 1' },
      { type: 'cliBatch', id: 4, lines: ['get craft_name', 'get p_roll', 'get bat_capacity'] },
      { type: 'garageApply', id: 5, spec: race, tune: null },
      { type: 'cliBatch', id: 6, lines: ['get craft_name', 'get p_roll', 'get bat_capacity'] },
    ];
    let phase = 0;
    const { msgs } = await session((_, rc) => {
      rc[4] = phase === 1 ? 1900 : 1000;
      return commands[phase++];
    }, 0.04);
    const results = msgs.filter((m) => m.type === 'garageApplied');
    expect(results.map((m) => m.result.ok), JSON.stringify(results)).toEqual([true, false, false, true]);
    expect(results[0].result.backup?.text).toContain('set craft_name = FPVSIM');
    expect(results[0].result.backup?.propsOut).toBe(true);
    expect(results[1].result.message).toMatch(/disarm/i);
    expect(results[2].result.message).toContain('not_a_betaflight_var');
    expect(results[3].result.backup?.text).toContain('set craft_name = GARAGE_A');
    expect(msgs.filter((m) => m.type === 'built')).toHaveLength(3);
    const reads = msgs.filter((m) => m.type === 'cliBatchDone');
    expect(reads[0].output).toMatch(/craft_name = GARAGE_A/);
    expect(reads[0].output).toMatch(/p_roll = 82/);
    expect(reads[0].output).toMatch(/bat_capacity = 300/);
    expect(reads[1].output).toMatch(/craft_name = FPVSIM/);
    expect(reads[1].output).not.toMatch(/p_roll = 82/);
    expect(reads[1].output).toMatch(/bat_capacity = 1500/);
  }, 30000);

  test('garage keeps ArduPilot running when a candidate fails and backs up Betaflight when returning to it', async () => {
    const plane = PRESETS.find((spec) => spec.frame.startsWith('a-'))!;
    const copter: DroneSpec = { ...PRESETS[5], autopilot: 'ardupilot', apParams: { WP_SPD: 13 } };
    const race = PRESETS[1];
    const launches: { vehicle: string; terminate: ReturnType<typeof vi.fn> }[] = [];
    const spawnAp: ApSpawn = (init, onMessage) => {
      const planeModule = init.moduleUrl === 'plane' ? apModuleFile('plane') : null;
      if (planeModule) {
        const link = nodeSpawn({ ...init, moduleUrl: planeModule }, onMessage);
        const terminate = vi.fn(() => link.terminate());
        launches.push({ vehicle: init.moduleUrl, terminate });
        return { terminate };
      }
      const terminate = vi.fn();
      launches.push({ vehicle: init.moduleUrl, terminate });
      const ctrl = new Int32Array(init.sab, 0, AP.CTRL_INTS);
      Atomics.store(ctrl, AP.SERVO_SEQ, 1);
      if (init.moduleUrl === 'copter') expect(init.files?.['/sitl/fpv-sim.parm']).toContain('WP_SPD 13');
      Atomics.store(ctrl, AP.STATUS, init.moduleUrl === 'copter' ? AP.FAILED : AP.RUNNING);
      return { terminate };
    };
    const storage = new MemoryKv();
    const commands: ToWorker[] = [
      { type: 'garageApply', id: 1, spec: race, tune: 'set craft_name = PREVIOUS\nset p_roll = 82' },
      { type: 'garageApply', id: 2, spec: plane, tune: null },
      { type: 'garageApply', id: 3, spec: copter, tune: null },
      { type: 'garageApply', id: 4, spec: race, tune: 'set unknown_tune_key = 1' },
      { type: 'ap', id: 5, op: { kind: 'params', params: { TRIM_THROTTLE: 40 } } },
      { type: 'garageApply', id: 6, spec: race, tune: 'set craft_name = UPDATED' },
    ];
    let phase = 0;
    const { msgs } = await session(() => commands[phase++], 0.014, { paused: true, spawnAp, storage });
    const results = msgs.filter((m) => m.type === 'garageApplied').map((m) => m.result);
    expect(results.map((r) => r.ok), JSON.stringify(results)).toEqual([true, true, false, false, true]);
    expect(results[2].message).toContain('ArduCopter');
    expect(results[3].message).toContain('unknown_tune_key');
    expect(results[4].backup?.text).toContain('set craft_name = PREVIOUS');
    expect(msgs.find((m) => m.type === 'apResult')).toMatchObject({ ok: true });
    expect(msgs.filter((m) => m.type === 'ready').map((m) => m.fw)).toEqual(['Betaflight 4.5.5 (WASM)', 'ArduPlane 4.7.2', 'Betaflight 4.5.5 (WASM)']);
    expect(launches.map((l) => l.vehicle)).toEqual(['plane', 'copter']);
    for (const launch of launches) expect(launch.terminate).toHaveBeenCalledOnce();

    // A reload while parked on an ArduPilot slot has no Betaflight object in memory.
    let reloaded = false;
    const afterReload = await session(() => {
      if (reloaded) return;
      reloaded = true;
      return { type: 'garageApply', id: 7, spec: race, tune: null };
    }, 0.004, { spec: plane, paused: true, spawnAp, storage });
    const loaded = afterReload.msgs.find((m) => m.type === 'garageApplied');
    expect(loaded?.result.ok, loaded?.result.message).toBe(true);
    expect(loaded?.result.backup?.text).toContain('set craft_name = UPDATED');
    expect(loaded?.result.backup?.propsOut).toBe(true);
    expect(launches[2].terminate).toHaveBeenCalledOnce();
  }, 30000);

  test('a reproducible run recorded live re-simulates headless to the same state, millisecond by millisecond', async () => {
    phase = 0;
    const live = await session(runFlight, 8.4);
    const runMsg = live.msgs.find((m) => m.type === 'run') as Extract<FromWorker, { type: 'run' }>;
    expect(runMsg.reason).toBe('stopped');
    const run = await decodeRun(new Uint8Array(runMsg.data));
    expect(run.seed).toBe(4242);
    expect(run.events.map((e) => e.type)).toEqual(['mark', 'recall', 'reset']);
    expect(live.msgs.filter((m) => m.type === 'practice').map((m) => (m as { ok: boolean }).ok)).toEqual([true, true]);
    expect(run.packetSteps.length).toBeGreaterThan(1000);
    // the worker's state ring between runStart and runStop
    const from = live.marks[0], to = live.marks[live.marks.length - 1]; // (runStart, mark, recall, reset, runStop)
    const liveRecs = live.recs.slice(from, to);
    installNodeHost();
    const rec: number[][] = [];
    const res = await replayRun(run, await nodeFirmware(), {
      record: (c) => {
        const s = c.quad.s;
        rec.push([s.pos.x, s.pos.y, s.pos.z, s.q.w, s.q.x, s.q.y, s.q.z, s.w.x, s.w.y, s.w.z, s.vel.x, s.vel.y, s.vel.z, ...c.quad.motors.map((m) => m.rpm()), ...c.motorCmd, s.vbus, c.armed ? 1 : 0]);
      },
    });
    expect(res.diverged).toBeNull();
    expect(res.packets).toBe(run.packetSteps.length);
    expect(rec.length).toBe(liveRecs.length);
    const pick = (r: number[]) => [r[R.px], r[R.py], r[R.pz], r[R.qw], r[R.qx], r[R.qy], r[R.qz], r[R.wx], r[R.wy], r[R.wz], r[R.vx], r[R.vy], r[R.vz], r[R.rpm0], r[R.rpm1], r[R.rpm2], r[R.rpm3], r[R.m0], r[R.m1], r[R.m2], r[R.m3], r[R.vbus], r[R.armed]];
    let firstDiff = -1;
    for (let i = 0; i < rec.length && firstDiff < 0; i++) { const a = pick(liveRecs[i]); if (a.some((x, k) => !Object.is(x, rec[i][k]))) firstDiff = i; }
    expect(firstDiff).toBe(-1);
    // it really flew: armed, climbed, and the respawn put it back on the pad
    expect(liveRecs.some((r) => r[R.armed] > 0.5)).toBe(true);
    // the recall jumped back to where the point was kept, still armed and flying
    const atMark = liveRecs[live.marks[1] - from - 1], afterRecall = liveRecs[live.marks[2] - from];
    expect(Math.hypot(afterRecall[R.px] - atMark[R.px], afterRecall[R.py] - atMark[R.py], afterRecall[R.pz] - atMark[R.pz])).toBeLessThan(0.05);
    expect(afterRecall[R.armed]).toBe(1);
    expect(Math.max(...liveRecs.map((r) => r[R.pz]))).toBeGreaterThan(0.5);
  }, 300000);

  test('a scripted flight arms, climbs and rolls; the same inputs give bit-identical states', async () => {
    const a = await session(flight, 7);
    const b = await session(flight, 7);
    expect(a.recs.length).toBeGreaterThan(3000);
    expect(b.recs.length).toBe(a.recs.length);
    let diff = 0;
    for (let i = 0; i < a.recs.length; i++) for (let k = 0; k < REC; k++) if (k !== R.simRate && !Object.is(a.recs[i][k], b.recs[i][k])) diff++;
    expect(diff).toBe(0);
    const armed = a.recs.filter((r) => r[R.armed] > 0.5);
    expect(armed.length).toBeGreaterThan(1000);
    const zMax = Math.max(...a.recs.map((r) => r[R.pz]));
    expect(zMax).toBeGreaterThan(0.5);
    // the roll input turned the quad: body roll rate well away from zero for a moment
    expect(Math.max(...a.recs.map((r) => Math.abs(r[R.wx])))).toBeGreaterThan(3);
    if (process.env.WORKER_TRACE) writeFileSync(process.env.WORKER_TRACE, JSON.stringify(a.recs.map((r) => r.map((x, k) => (k === R.simRate ? 0 : x)))));
  }, 300000);
});
