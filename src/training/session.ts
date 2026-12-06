// The training session in the app: runs drill attempts through the live game's scenario support
// (the control API's reset, with the pilot flying), records how each went, adapts the level, and
// starts the next attempt. Progress is kept in this browser (fpv-training) and exports as CSV / JSON.
import type { ApiHost } from '../app/apiHost';
import type { AppCtx } from '../app/context';
import { MODE_ANGLE } from '../input/gamepad';
import type { Scenario } from '../scenario/scenario';
import { hoverTarget, type TaskMetrics } from '../scenario/tasks';
import type { DrillInfo } from '../ui/hud/hud';
import { R } from '../worker/shared';
import { Attempt, drillById, DRILLS, newTrainingState, recordAttempt, TrainingState, type Drill } from './curriculum';
import { flightSchoolProgress, lessonResult, type FlightLesson, type LessonResult } from './flightSchool';

const KEY = 'fpv-training';
/** Seconds between an attempt's end and the next one (auto mode). */
export const NEXT_DELAY_S = 3;

export interface SessionDeps { ctx: AppCtx; api: ApiHost; fly(): void }

interface EpisodeEnd { reason: string; metrics: TaskMetrics }

function load(): TrainingState {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (raw && typeof raw === 'object' && Array.isArray(raw.attempts)) {
      const st = { ...newTrainingState(), ...raw };
      if (!drillById(st.drill)) st.drill = DRILLS[0].id;
      return st;
    }
  } catch { /* none, or unreadable: start over */ }
  return newTrainingState();
}

export class TrainingSession {
  state: TrainingState = load();
  /** An adaptive drill is being flown or waiting to repeat. */
  running = false;
  last: Attempt | null = null;
  onChange: (() => void) | null = null;
  private off: (() => void) | null = null;
  private next: ReturnType<typeof setTimeout> | null = null;
  private starting = false;
  private generation = 0;

  constructor(private deps: SessionDeps) {}

  save() { try { localStorage.setItem(KEY, JSON.stringify(this.state)); } catch { /* full or blocked: progress stays in this session */ } }

  get drill() { return drillById(this.state.drill) ?? DRILLS[0]; }
  level(id = this.state.drill) { return this.state.levels[id] ?? 0; }

  /** Start an attempt at the drill's current level (and keep going, in auto mode). */
  async start(): Promise<void> {
    const drill = this.drill, d = this.level();
    const scenario = drill.scenario(d);
    const best = Math.max(0, ...this.state.attempts.filter((a) => a.drill === drill.id).map((a) => a.metrics.insideFraction ?? 0));
    const title = `${drill.name.toUpperCase()} · LV ${(d * 100).toFixed(0)}`;
    if (await this.launch(scenario, (e) => this.ended(drill, e), title, best)) {
      this.running = true;
      this.deps.ctx.log(`Training: ${drill.name}, level ${(d * 100).toFixed(0)} %: ${drill.describe(d)}`);
      this.onChange?.();
    }
  }

  /** Run a fixed school lesson on the same live task runner as a drill. */
  async startLesson(lesson: FlightLesson, onFinish?: (result: LessonResult) => void): Promise<void> {
    const scenario = lesson.scenario();
    const { ctx } = this.deps;
    const finish = ({ reason, metrics }: EpisodeEnd) => {
      const result = lessonResult(lesson, scenario, reason, metrics);
      if (reason !== 'respawn' || !ctx.menuOpen) flightSchoolProgress.record(result);
      this.stop();
      if (!ctx.menuOpen) onFinish?.(result);
    };
    const prepare = () => {
      ctx.flightSchool = true;
      ctx.input.modeIdx = MODE_ANGLE;
      ctx.input.keyboard.modeIdx = MODE_ANGLE;
      ctx.input.keyboard.thr = 0;
    };
    await this.launch(scenario, finish, lesson.title.toUpperCase(), undefined, prepare);
  }

  private async launch(scenario: Scenario, onEnd: (e: EpisodeEnd) => void, title: string, best?: number, prepare?: () => void): Promise<boolean> {
    if (this.starting) throw new Error('A training attempt is already loading.');
    this.starting = true;
    this.stop();
    const generation = this.generation;
    const { ctx, api } = this.deps;
    try {
      const b = await api.backend();
      if (generation !== this.generation) return false;
      if (api.rc) await b.call('release', {});
      if (generation !== this.generation) return false;
      prepare?.();
      await b.call('reset', { scenario, pilot: true });
      if (generation !== this.generation) return false;
      this.off = b.listen('episode', (e) => onEnd(e as EpisodeEnd));
      this.showTask(scenario, title, best);
      this.deps.fly();
      return true;
    } catch (e) {
      if (generation === this.generation) this.stop();
      ctx.log(`Training: ${(e as Error).message}`);
      throw e;
    } finally {
      this.starting = false;
    }
  }

  stop() {
    this.generation++;
    this.cancelNext();
    this.off?.(); this.off = null;
    this.running = false;
    const ctx = this.deps.ctx;
    ctx.trainingTarget = null; ctx.trainingHud = undefined; ctx.flightSchool = false;
    this.onChange?.();
  }

  private cancelNext() { if (this.next) clearTimeout(this.next); this.next = null; }

  private ended(drill: Drill, e: EpisodeEnd) {
    if (!this.running) return;
    const ctx = this.deps.ctx;
    // a respawn abandons the attempt: not scored, the same level again
    if (e.reason !== 'respawn') {
      const a = recordAttempt(this.state, drill, e.metrics, e.reason);
      this.last = a;
      this.save();
      const verdict = a.outcome === 'pass' ? 'passed' : a.outcome === 'hold' ? 'done, not yet clean' : 'failed';
      const move = a.next > a.level ? `level up to ${(a.next * 100).toFixed(0)} %` : a.next < a.level ? `level down to ${(a.next * 100).toFixed(0)} %` : `level stays at ${(a.next * 100).toFixed(0)} %`;
      ctx.log(`Training: ${drill.name} ${verdict} (${e.reason}); ${move}`);
    }
    this.onChange?.();
    if (this.state.auto) this.next = setTimeout(() => { this.next = null; if (this.running) void this.start().catch(() => {}); }, NEXT_DELAY_S * 1000);
    else this.stop();
  }

  /** Hover and turn markers share the drill HUD. Gate tasks use the flight's race HUD. */
  private showTask({ task }: Scenario, title: string, best?: number) {
    if (task?.type !== 'hover' && task?.type !== 'waypoints') return;
    const { ctx, api } = this.deps;
    const radius = task.radiusM ?? (task.type === 'hover' ? 1.5 : 1);
    if (task.type === 'hover') ctx.trainingTarget = { ...hoverTarget(ctx.map, task), radius };
    ctx.trainingHud = (): DrillInfo | null => {
      const st = api.taskStatus();
      if (!st) return null;
      const { rec } = ctx, m = st.metrics;
      if (task.type === 'waypoints') ctx.trainingTarget = st.goal ? { ...st.goal, radius } : null;
      const tgt = ctx.trainingTarget;
      if (!tgt) return null;
      const dist = Math.hypot(rec[R.px] - tgt.x, rec[R.py] - tgt.y, rec[R.pz] - tgt.z);
      const total = task.type === 'hover' ? task.holdS ?? 30 : task.points.length;
      return {
        title,
        inBox: dist < radius, offBy: Math.max(0, dist - radius),
        elapsed: m.progress * total, total,
        score: (m.insideFraction ?? 0) * 100, best: best === undefined ? undefined : best * 100,
        ...(task.type === 'waypoints' && { checkpoints: { passed: m.passed ?? 0, total } }),
      };
    };
  }

  clearProgress(drillId?: string) {
    if (drillId) { delete this.state.levels[drillId]; this.state.attempts = this.state.attempts.filter((a) => a.drill !== drillId); }
    else this.state = { ...newTrainingState(), drill: this.state.drill, adaptive: this.state.adaptive, auto: this.state.auto };
    this.save(); this.onChange?.();
  }
}

let session: TrainingSession | null = null;
export function trainingSession(deps: SessionDeps): TrainingSession { return (session ??= new TrainingSession(deps)); }
