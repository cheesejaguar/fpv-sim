import { decodeReplay } from '../../server/src/replayFormat';
import { droneClass } from '../builder/droneClass';
import type { DroneSpec } from '../builder/derive';
import type { MapDef } from '../maps/world';
import type { AppCtx } from './context';
import { courseOf } from './leaderboard';
import type { ReplayTrack } from './replayTrack';

export interface RaceLapSource {
  map: string;
  course: string;
  cls: string;
  lapMs: number;
  name: string;
}

export interface PreparedRaceGhost {
  source: RaceLapSource;
  track: ReplayTrack;
}

export interface GateComparison {
  /** One-based split index after the start. The final split is the finish. */
  index: number;
  /** Lap time at the start and end of this sector (seconds). */
  start: number;
  end: number;
  /** Player minus reference time (ms), cumulative through this gate and for this sector. */
  deltaMs: number;
  sectorMs: number;
}

export interface LapComparison {
  name: string;
  splits: GateComparison[];
  largestLoss: GateComparison | null;
}

/** The replay must describe the current gate order, including both passes through the start gate. */
export function ghostMatches(ghost: PreparedRaceGhost, map: MapDef, spec: DroneSpec): boolean {
  const { source, track } = ghost;
  const gates = map.gates, passes = track.header.gates;
  return source.map === map.id && source.course === courseOf(map) && source.cls === droneClass(spec) &&
    gates.length > 0 && passes.length === gates.length + 1 &&
    passes.every((g, i) => g.id === gates[i % gates.length].id);
}

/** Decode a selected board or personal best replay and check the target before changing the flight. */
export async function prepareRaceGhost(bytes: Uint8Array, source: RaceLapSource, map: MapDef, spec: DroneSpec): Promise<PreparedRaceGhost> {
  const [{ ReplayTrack }, data] = await Promise.all([import('./replayTrack'), decodeReplay(bytes)]);
  const track = new ReplayTrack(data);
  const h = track.header, passes = track.passes;
  const ghost = { source, track };
  if (h.map !== source.map || h.course !== source.course || h.cls !== source.cls || h.lapMs !== source.lapMs) {
    throw new Error('The replay does not match the selected lap.');
  }
  if (!ghostMatches(ghost, map, spec)) throw new Error('This replay requires the same course, gate order and drone class.');
  const finish = passes[passes.length - 1];
  if (h.invalid || h.timeScale !== 1 || h.lapMs <= 0 || passes[0] !== 0 || track.t0 > 0 ||
    // Thinned recordings may stop up to one sample before the finish when post-roll was unavailable.
    track.t1 + 1 / track.rate < finish || h.splitsMs.length !== passes.length - 1 ||
    passes.slice(1).some((t, i) => t <= passes[i] || Math.round(t * 1000) !== h.splitsMs[i]) ||
    Math.round(finish * 1000) !== h.lapMs) {
    throw new Error('This replay does not contain a complete timed lap.');
  }
  return ghost;
}

/** Select one reference. The next start gate activates it. */
export function selectRaceGhost(ctx: AppCtx, ghost: PreparedRaceGhost | null): void {
  ctx.race.ghost = ghost;
  ctx.race.ghostStart = null;
  ctx.race.ghostSplit = null;
}

export function compareGate(reference: ReplayTrack, index: number, start: number, end: number): GateComparison {
  const at = (t: number, k: number) => Math.round(t * 1000) - reference.header.splitsMs[k - 1];
  const deltaMs = at(end, index);
  return { index, start, end, deltaMs, sectorMs: deltaMs - (index === 1 ? 0 : at(start, index - 1)) };
}

export function compareLap(ghost: PreparedRaceGhost, splits: readonly number[]): LapComparison {
  let largestLoss: GateComparison | null = null;
  const comparison = splits.map((end, i) => {
    const split = compareGate(ghost.track, i + 1, splits[i - 1] ?? 0, end);
    if (split.sectorMs > (largestLoss?.sectorMs ?? 0)) largestLoss = split;
    return split;
  });
  return { name: ghost.source.name, splits: comparison, largestLoss };
}

export const splitName = (index: number, gates: number) => index === gates ? 'Finish' : `Gate ${index + 1}`;
export const splitDelta = (ms: number) => `${ms < 0 ? '−' : ms > 0 ? '+' : ''}${(Math.abs(ms) / 1000).toFixed(3)} s`;
