import { load, save, type KV } from '../app/persist';
import type { Scenario } from '../scenario/scenario';
import type { TaskDef, TaskMetrics } from '../scenario/tasks';
import { drillById } from './curriculum';

export type FlightLessonId = 'hover' | 'turns' | 'first-lap';
export type SchoolControls = 'controller' | 'keyboard';
type LessonScenario = Scenario & {
  task: TaskDef;
  episode: { maxSeconds: number } & NonNullable<Scenario['episode']>;
};

export interface FlightLesson {
  id: FlightLessonId;
  title: string;
  map: string;
  instruction: string;
  scenario(): LessonScenario;
}

const whoopHover = drillById('hover-whoop')!;
const gymCourse = drillById('gym-course')!;
const turnRadius = 1;
const turnHeight = 1.8;

export const FLIGHT_LESSONS: readonly FlightLesson[] = [
  {
    id: 'hover',
    title: 'Hover',
    map: 'Whoop Gym',
    instruction: 'Arm with the throttle fully down. Raise it until you lift into the marker, then make small corrections to stay there. If you drift out, the hold timer starts over.',
    scenario: () => ({
      ...whoopHover.scenario(0),
      task: { type: 'hover', heightM: 1.5, radiusM: 1, holdS: 5 },
      episode: { maxSeconds: 45, endOnCrash: true, crashSpeedMs: 3 },
    }),
  },
  {
    id: 'turns',
    title: 'Left and right turns',
    map: 'Practice Field',
    instruction: 'Fly into the first marker, slow down, then yaw left toward the next one. Gently pitch forward to move again. At the second marker, slow down and yaw right. Switch to Chase view with C or D-pad Up if you lose sight of a marker.',
    scenario: () => ({
      format: 'fpvsim-scenario', version: 1,
      map: { id: 'practice' }, drone: { preset: whoopHover.preset },
      sim: { wind: { speed: 0, turbulence: 0, gusts: 0 } },
      start: { mode: 'angle' },
      task: { type: 'waypoints', radiusM: turnRadius, points: [
        [-43, 5.35, turnHeight], [-43, 11, turnHeight], [-37, 11, turnHeight],
      ] },
      episode: { maxSeconds: 75, endOnCrash: true, crashSpeedMs: 3 },
    }),
  },
  {
    id: 'first-lap',
    title: 'First lap',
    map: 'Whoop Gym',
    instruction: 'Fly the gates in order. Slow down for the low table and give yourself room to climb to the gallery. Cross the start gate again to finish.',
    scenario: () => ({
      ...gymCourse.scenario(0),
      start: { mode: 'angle' },
      task: { type: 'gates', laps: 1 },
      episode: { maxSeconds: 150, endOnCrash: true, crashSpeedMs: 3 },
    }),
  },
];

export function lessonCriteria({ task, episode }: LessonScenario): string {
  const limit = `Finish within ${episode.maxSeconds} seconds without a crash.`;
  if (task.type === 'hover') return `Stay within ${task.radiusM} m of the marker, ${task.heightM} m above the pad, for ${task.holdS} consecutive seconds. ${limit}`;
  if (task.type === 'waypoints') return `Fly within ${task.radiusM} m of all ${task.points.length} markers in order. ${limit}`;
  return `Fly every gate in order and cross the start gate again to finish one lap. ${limit}`;
}

export interface LessonResult {
  id: FlightLessonId;
  passed: boolean;
  reason: string;
  elapsedS: number;
  progress: number;
  lapS?: number;
}

export function lessonResult(lesson: FlightLesson, scenario: LessonScenario, reason: string, metrics: TaskMetrics): LessonResult {
  const lapS = metrics.lapTimesS?.[0];
  return {
    id: lesson.id,
    passed: reason === 'success' && metrics.success && metrics.type === scenario.task.type,
    reason,
    elapsedS: metrics.elapsedS,
    progress: metrics.progress,
    ...(lapS !== undefined && { lapS }),
  };
}

export interface FlightSchoolProgress {
  controls: SchoolControls | null;
  lessons: Partial<Record<FlightLessonId, { completed: boolean; last: LessonResult }>>;
  lastLesson: FlightLessonId | null;
}

const KEY = 'fpv-flight-school';
const obj = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function validateProgress(raw: unknown): FlightSchoolProgress {
  const data = obj(raw), controls = data.controls;
  const out: FlightSchoolProgress = { controls: controls === 'controller' || controls === 'keyboard' ? controls : null, lessons: {}, lastLesson: null };
  for (const { id } of FLIGHT_LESSONS) {
    const entry = obj(obj(data.lessons)[id]), result = obj(entry.last);
    if (typeof result.passed !== 'boolean' || typeof result.reason !== 'string'
      || !nonnegative(result.elapsedS) || !nonnegative(result.progress) || result.progress > 1) continue;
    out.lessons[id] = {
      completed: entry.completed === true || result.passed,
      last: {
        id, passed: result.passed, reason: result.reason,
        elapsedS: result.elapsedS, progress: result.progress,
        ...(nonnegative(result.lapS) && { lapS: result.lapS }),
      },
    };
    if (data.lastLesson === id) out.lastLesson = id;
  }
  return out;
}

export class FlightSchoolStore {
  private unsaved: FlightSchoolProgress | null = null;

  constructor(private kv?: KV | null) {}

  get progress(): FlightSchoolProgress {
    return this.unsaved ?? load(KEY, validateProgress, this.kv);
  }

  setControls(controls: SchoolControls) {
    this.write({ ...this.progress, controls });
  }

  record(result: LessonResult) {
    const progress = this.progress;
    progress.lessons[result.id] = { completed: result.passed || progress.lessons[result.id]?.completed === true, last: result };
    progress.lastLesson = result.id;
    this.write(progress);
  }

  private write(progress: FlightSchoolProgress) {
    this.unsaved = save(KEY, progress, this.kv) ? null : progress;
  }
}

export const flightSchoolProgress = new FlightSchoolStore();
