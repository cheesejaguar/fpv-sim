import { gatePassed } from '../maps/gates';
import { FREESTYLE_COURSE } from '../maps/library';
import type { GateDef, MapDef } from '../maps/world';
import type { V3 } from '../sim/math';
import { R, REC, RING_N, type Shared } from '../worker/shared';

export const FREESTYLE_SECONDS = 60;
const CLEAN_SECONDS = 0.15;
const COMBO_SECONDS = 3;
const GAP_COOLDOWN_SECONDS = 4;
const START_RATE = 2.7;
const TURN_ANGLE = 5.8;
const MAX_TURN_SECONDS = 2.5;

type Trick = 'Roll' | 'Flip' | 'Gap';
type Rotation = { axis: 'Roll' | 'Flip'; sign: number; startedAt: number; angle: number; inverted: boolean };
type Pending = { trick: 'Roll' | 'Flip'; at: number } | { trick: 'Gap'; at: number; gateId: number };
export type FreestyleEnd = 'Time expired' | 'Reset' | 'Flight changed';
export interface FreestyleEntry { trick: Trick; seconds: number; multiplier: number; points: number }
export interface FreestyleResult { map: string; points: number; entries: readonly FreestyleEntry[]; reason: FreestyleEnd }

/** Scores only live flight samples. A short clean recovery is required before banking a trick. */
export class FreestyleRun {
  result: FreestyleResult | null = null;
  active = false;
  points = 0;
  remaining = FREESTYLE_SECONDS;
  combo = 0;
  lastTrick: FreestyleEntry | null = null;
  private map = '';
  private startAt: number | null = null;
  private previousAt: number | null = null;
  private previous: V3 = { x: 0, y: 0, z: 0 };
  private position: V3 = { x: 0, y: 0, z: 0 };
  private rotation: Rotation | null = null;
  private pending: Pending[] = [];
  private entries: FreestyleEntry[] = [];
  private lastBankedAt = -Infinity;
  private lastGapAt = new Map<number, number>();
  private gates: readonly GateDef[] = [];
  private cursor = 0;

  get waiting() { return this.startAt === null; }

  start(map: MapDef, sh: Shared) {
    this.active = true;
    this.points = 0;
    this.remaining = FREESTYLE_SECONDS;
    this.startAt = null;
    this.previousAt = null;
    this.lastTrick = null;
    this.entries = [];
    this.map = map.name;
    this.gates = map.courses?.find((course) => course.id === FREESTYLE_COURSE)?.gates.filter((gate) => gate.kind !== 'flag') ?? [];
    this.lastGapAt.clear();
    this.breakCombo();
    this.cursor = Atomics.load(sh.ctrl, 1);
  }

  end(reason: FreestyleEnd) {
    if (!this.active) return;
    this.active = false;
    if (this.startAt !== null) this.result = { map: this.map, points: this.points, entries: this.entries, reason };
    this.breakCombo();
  }

  private breakCombo() {
    this.rotation = null;
    this.pending.length = 0;
    this.combo = 0;
    this.lastBankedAt = -Infinity;
  }

  pump(sh: Shared) {
    if (!this.active) return;
    const head = Atomics.load(sh.ctrl, 1);
    if (head < this.cursor || head - this.cursor >= RING_N) {
      // A restart or a long stall can hide contact. Resume tracking from a clean boundary.
      this.cursor = Math.max(0, head - 1);
      this.previousAt = null;
      this.breakCombo();
    }
    while (this.active && this.cursor < head) this.sample(sh.ring, (this.cursor++ % RING_N) * REC);
  }

  private sample(s: Float64Array, offset: number) {
    const t = s[offset + R.t];
    const airborne = s[offset + R.armed] > 0.5 && s[offset + R.touching] < 0.5 && s[offset + R.crashFlip] < 0.5;
    if (this.startAt === null) {
      if (!airborne) return;
      this.startAt = t;
    }
    const remaining = Math.max(0, FREESTYLE_SECONDS - (t - this.startAt));
    if (remaining > this.remaining) { this.end('Flight changed'); return; }
    this.remaining = remaining;
    if (this.remaining === 0) { this.end('Time expired'); return; }
    if (!airborne) {
      this.breakCombo();
      this.previousAt = null;
      return;
    }

    this.position.x = s[offset + R.px]; this.position.y = s[offset + R.py]; this.position.z = s[offset + R.pz];
    const dt = this.previousAt === null ? 0 : t - this.previousAt;
    // Only score consecutive samples. A rewind, teleport or ring jump cannot make a gap crossing.
    const dx = this.position.x - this.previous.x - dt * s[offset + R.vx];
    const dy = this.position.y - this.previous.y - dt * s[offset + R.vy];
    const dz = this.position.z - this.previous.z - dt * s[offset + R.vz];
    if (dt > 0 && dt <= 0.025 && dx * dx + dy * dy + dz * dz <= 0.25 ** 2) {
      const qx = s[offset + R.qx], qy = s[offset + R.qy];
      this.trackRotation(t, dt, s[offset + R.wx], s[offset + R.wy], s[offset + R.wz], 1 - 2 * (qx * qx + qy * qy));
      for (const gate of this.gates) {
        if (t - (this.lastGapAt.get(gate.id) ?? -Infinity) < GAP_COOLDOWN_SECONDS) continue;
        if (!gatePassed(gate, this.previous, this.position)) continue;
        if (this.pending.some((p) => p.trick === 'Gap' && p.gateId === gate.id)) continue;
        this.pending.push({ trick: 'Gap', at: t, gateId: gate.id });
      }
    } else this.breakCombo();
    this.previousAt = t;
    const previous = this.previous;
    this.previous = this.position;
    this.position = previous;

    if (t - this.lastBankedAt > COMBO_SECONDS) this.combo = 0;
    while (this.pending.length && t - this.pending[0].at >= CLEAN_SECONDS) this.bank(this.pending.shift()!);
  }

  private trackRotation(t: number, dt: number, roll: number, pitch: number, yaw: number, up: number) {
    if (this.rotation) {
      const r = this.rotation, rate = (r.axis === 'Roll' ? roll : pitch) * r.sign;
      const other = r.axis === 'Roll' ? pitch : roll;
      if (rate < -0.8 || Math.abs(other) > Math.max(2.5, rate) || Math.abs(yaw) > Math.max(2.5, rate) || t - r.startedAt > MAX_TURN_SECONDS) {
        this.rotation = null;
        return;
      }
      r.angle += rate * dt;
      r.inverted ||= up < -0.65;
      if (r.angle >= TURN_ANGLE && r.inverted && up >= 0.8) {
        this.pending.push({ trick: r.axis, at: t });
        this.rotation = null;
      }
      return;
    }
    if (up < 0.85) return;
    const axis = Math.abs(roll) >= Math.abs(pitch) ? 'Roll' : 'Flip';
    const rate = axis === 'Roll' ? roll : pitch, other = axis === 'Roll' ? pitch : roll;
    if (Math.abs(rate) < Math.max(START_RATE, 1.5 * Math.abs(other), 1.5 * Math.abs(yaw))) return;
    this.rotation = { axis, sign: Math.sign(rate), startedAt: t, angle: Math.abs(rate) * dt, inverted: false };
  }

  private bank(entry: Pending) {
    const { trick, at } = entry;
    this.combo = at - this.lastBankedAt <= COMBO_SECONDS ? Math.min(3, this.lastTrick!.multiplier + 1) : 1;
    this.lastBankedAt = at;
    if (entry.trick === 'Gap') this.lastGapAt.set(entry.gateId, at);
    const points = (trick === 'Gap' ? 150 : 100) * this.combo;
    this.points += points;
    this.lastTrick = { trick, seconds: at - this.startAt!, multiplier: this.combo, points };
    this.entries.push(this.lastTrick);
  }
}
