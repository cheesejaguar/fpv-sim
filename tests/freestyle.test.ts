import { describe, expect, it } from 'vitest';
import { FREESTYLE_SECONDS, FreestyleRun } from '../src/app/freestyle';
import type { GateDef, MapDef } from '../src/maps/world';
import { R, REC, RING_N, createShared } from '../src/worker/shared';

const gap: GateDef = { id: 1, kind: 'square', c: { x: 0, y: 0, z: 0 }, yaw: 0, width: 2, height: 2 };

function rig(gates: GateDef[] = []) {
  const shared = createShared(), run = new FreestyleRun();
  run.start({ name: 'Test park', courses: [{ name: 'Gap practice', id: 'freestyle', gates }] } as MapDef, shared);
  let t = 1;
  function sample(values: Partial<Record<keyof typeof R, number>> = {}, step = 0.01) {
    t += step;
    const head = Atomics.load(shared.ctrl, 1), offset = (head % RING_N) * REC;
    const record = { t, pz: 1, qw: 1, armed: 1, ...values };
    shared.ring.fill(0, offset, offset + REC);
    for (const [key, value] of Object.entries(record)) shared.ring[offset + R[key as keyof typeof R]] = value;
    Atomics.store(shared.ctrl, 1, head + 1);
    run.pump(shared);
  }
  function roll(axis: 'x' | 'y', recovery = true) {
    const rate = 2 * Math.PI / 0.8;
    for (let i = 1; i <= 80; i++) {
      const half = rate * i * 0.005;
      sample(axis === 'x' ? { qw: Math.cos(half), qx: Math.sin(half), wx: rate } : { qw: Math.cos(half), qy: Math.sin(half), wy: rate });
    }
    if (recovery) for (let i = 0; i < 20; i++) sample();
  }
  return { run, sample, roll };
}

describe('scored freestyle', () => {
  it('starts on takeoff and chains a full roll into a full flip', () => {
    const { run, sample, roll } = rig();
    sample({ touching: 1 });
    expect(run.waiting).toBe(true);
    expect(run.remaining).toBe(FREESTYLE_SECONDS);
    sample();
    roll('x');
    roll('y');
    expect(run.points).toBe(300);
    run.end('Reset');
    expect(run.result?.entries.map(({ trick, points }) => ({ trick, points }))).toEqual([
      { trick: 'Roll', points: 100 }, { trick: 'Flip', points: 200 },
    ]);
  });

  it('discards an unfinished recovery on contact and resets the combo', () => {
    const { run, sample, roll } = rig();
    sample();
    roll('x');
    roll('y', false);
    sample({ touching: 1 });
    expect(run.points).toBe(100);
    expect(run.combo).toBe(0);
    sample();
    roll('y');
    expect(run.lastTrick).toMatchObject({ trick: 'Flip', points: 100, multiplier: 1 });
  });

  it('scores a marked opening, rejects immediate repeats, and closes at 60 seconds', () => {
    const { run, sample } = rig([gap]);
    sample({ py: -0.1 });
    sample({ py: 0.1 });
    sample({ py: -0.1 });
    for (let i = 0; i < 20; i++) sample({ py: -0.1 });
    expect(run.points).toBe(150);
    sample({ py: 0.1 }, 60);
    expect(run.active).toBe(false);
    expect(run.result).toMatchObject({ points: 150, reason: 'Time expired' });
  });

  it('keeps a combo when the crossing occurs in time and the recovery finishes later', () => {
    const second = { ...gap, id: 2, c: { x: 0, y: 0.18, z: 0 } };
    const { run, sample } = rig([gap, second]);
    sample({ py: -0.09 });
    sample({ py: 0.09 });
    for (let i = 0; i < 294; i++) sample({ py: 0.09 });
    sample({ py: 0.25 });
    for (let i = 0; i < 20; i++) sample({ py: 0.25 });
    expect(run.points).toBe(450);
    expect(run.lastTrick?.multiplier).toBe(2);
  });

  it('applies the gap cooldown only after a clean crossing is banked', () => {
    const { run, sample } = rig([gap]);
    sample({ py: -0.1 });
    sample({ py: 0.1 });
    sample({ touching: 1 });
    sample({ py: -0.1 });
    sample({ py: 0.1 });
    for (let i = 0; i < 20; i++) sample({ py: 0.1 });
    expect(run.points).toBe(150);
  });

  it('counts only actual openings crossed from the correct side', () => {
    const flag: GateDef = { ...gap, id: 2, kind: 'flag' };
    const dive: GateDef = { ...gap, id: 3, kind: 'dive', c: { x: 3, y: 0, z: 3 } };
    const { run, sample } = rig([gap, flag, dive]);
    sample({ py: -2 });
    sample({ py: 2 }); // discontinuous position
    sample({ py: 0.1 }, 0.03); // missing samples
    sample({ py: -0.1 }); // wrong direction
    for (let i = 0; i < 20; i++) sample({ py: -0.1 });
    sample({ px: 2, py: -0.1 });
    sample({ px: 2, py: 0.1 }); // past a flag but outside the square opening
    for (let i = 0; i < 20; i++) sample({ px: 2, py: 0.1 });
    expect(run.points).toBe(0);
    sample({ px: 3, pz: 2.9 });
    sample({ px: 3, pz: 3.1 }); // wrong direction through a dive
    for (let i = 0; i < 20; i++) sample({ px: 3, pz: 3.1 });
    expect(run.points).toBe(0);
    sample({ px: 3, pz: 2.9 });
    for (let i = 0; i < 20; i++) sample({ px: 3, pz: 2.9 });
    expect(run.points).toBe(150);
    sample({ py: -0.1 });
    sample({ py: 0.1 });
    for (let i = 0; i < 20; i++) sample({ py: 0.1 });
    expect(run.points).toBe(300);
  });
});
