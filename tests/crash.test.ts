// Regression: hard crashes (frame + prop strikes into terrain) must stay numerically stable,
// and reset() must fully restore a flyable state.
import { expect, test } from 'vitest';
import { buildDrone, DEFAULT_SPEC } from '../src/builder/derive';
import { MAPS } from '../src/maps/maps';
import { PrimitiveWorld } from '../src/maps/world';
import { GroundPlane } from '../src/sim/contact';
import { qFromEuler } from '../src/sim/math';
import { QuadSim } from '../src/sim/quad';
import { WakeField } from '../src/sim/wake';
import { DEFAULT_WIND, Wind } from '../src/sim/wind';

const finite = (q: QuadSim) => [q.s.pos.x, q.s.pos.z, q.s.vel.x, q.s.w.x, q.s.w.y, q.s.w.z, q.s.q.w, q.s.vbus, q.imu.gyroOut.x, ...q.motors.map((m) => m.s.omega)].every(Number.isFinite);

test('turf ploughing cannot reverse an already stopped slide', () => {
  const p = buildDrone(DEFAULT_SPEC).params;
  const zero = { x: 0, y: 0, z: 0 };
  const rotors = p.rotors.map((r) => ({ ...r, folding: true }));
  // A single contact at the CG isolates the sliding impulse from air loads and rotation.
  const colliders = [{ pos: zero, radius: 0.01, kind: 'motor' as const, rotor: -1 }];
  const q = new QuadSim({ ...p, rotors, colliders, cdA: zero }, 8000);
  const env = { world: new GroundPlane(), wind: new Wind(DEFAULT_WIND), wake: new WakeField(), ambientC: 20, altitudeOffset: 120, damageEnabled: false };
  q.reset({ x: 0, y: 0, z: 0.005 });
  q.s.vel.x = 0.01;
  q.step(1 / 8000, env);
  expect(q.s.touching).toBe(true);
  expect(Math.abs(q.s.vel.x)).toBeLessThan(1e-10);
});

test.each([2000, 4000, 8000])('a torque-free tumble preserves rotational energy at %s Hz', (hz) => {
  const p = buildDrone(DEFAULT_SPEC).params;
  const zero = { x: 0, y: 0, z: 0 };
  // Folding props stop producing aerodynamic loads with the motors off. Start well above ground.
  const rotors = p.rotors.map((r) => ({ ...r, folding: true }));
  const q = new QuadSim({ ...p, rotors, cdA: zero, angularDrag: zero }, hz);
  const env = { world: new GroundPlane(), wind: new Wind(DEFAULT_WIND), wake: new WakeField(), ambientC: 20, altitudeOffset: 120, damageEnabled: false };
  q.reset({ x: 0, y: 0, z: 20 });
  q.s.w = { x: 40, y: 80, z: 600 };
  const I = p.inertia;
  const energy = () => {
    const { x, y, z } = q.s.w;
    return 0.5 * (I.xx * x * x + I.yy * y * y + I.zz * z * z - 2 * (I.xy * x * y + I.xz * x * z + I.yz * y * z));
  };
  const initialEnergy = energy();
  let maxError = 0;
  for (let i = 0; i < hz / 2; i++) {
    q.step(1 / hz, env);
    maxError = Math.max(maxError, Math.abs(energy() / initialEnergy - 1));
  }
  expect(q.s.crashed).toBe(false);
  expect(maxError).toBeLessThan(0.01);
});

test.each([
  [0.6, 15, 1500], [1.2, 25, 2047], [2.5, 30, 800], [0, -20, 300], [3.1, 10, 2047],
])('crash pitch %s rad at %s m/s, throttle %s stays finite and bounded', (pitch, speed, thr) => {
  const q = new QuadSim(buildDrone(DEFAULT_SPEC).params, 8000);
  const env = { world: new PrimitiveWorld(MAPS.field()), wind: new Wind(DEFAULT_WIND), wake: new WakeField(), ambientC: 20, altitudeOffset: 120, damageEnabled: true };
  q.reset({ x: 20, y: 20, z: 3 });
  q.s.q = qFromEuler(0, pitch, 0); q.s.vel = { x: speed * 0.7, y: 0, z: -Math.abs(speed) * 0.7 };
  let maxW = 0;
  for (let i = 0; i < 8000 * 3; i++) {
    q.command([thr, thr, thr, thr], false); q.step(1 / 8000, env);
    expect(finite(q)).toBe(true);
    expect(q.s.crashed).toBe(false); // the NaN guard must never have to fire
    maxW = Math.max(maxW, Math.hypot(q.s.w.x, q.s.w.y, q.s.w.z));
  }
  // rad/s: a violent tumble at worst (one spike at the impact: ~510 inverted at full throttle into the
  // ground), never a numerical blow-up (was ~1e37)
  expect(maxW).toBeLessThan(600);
  // reset restores a clean, stationary quad
  q.reset({ x: 0, y: 0, z: 0.2 });
  expect(finite(q)).toBe(true);
  expect(q.motors.every((m) => m.s.omega === 0)).toBe(true);
  expect(Math.hypot(q.s.w.x, q.s.w.y, q.s.w.z)).toBe(0);
});
