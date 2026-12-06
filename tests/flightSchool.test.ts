import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ApiHost } from '../src/app/apiHost';
import type { AppCtx } from '../src/app/context';
import { MODE_ANGLE } from '../src/input/gamepad';
import { MAPS } from '../src/maps/maps';
import { mapFacts, parseScenario } from '../src/scenario/scenario';
import { hoverTarget, TaskRunner, type TaskMetrics } from '../src/scenario/tasks';
import { FLIGHT_LESSONS, FlightSchoolStore, lessonCriteria, lessonResult } from '../src/training/flightSchool';
import { NEXT_DELAY_S, TrainingSession } from '../src/training/session';

const [hover, turns, lap] = FLIGHT_LESSONS;
const zero = { x: 0, y: 0, z: 0 };
const sample = (t: number, pos: typeof zero) => ({ t, pos, vel: zero, w: zero, armed: true });
const storage = () => {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
};

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('flight school curriculum', () => {
  test.each(FLIGHT_LESSONS)('$title uses a valid and bounded scenario', (lesson) => {
    const scenario = lesson.scenario();
    expect(parseScenario(scenario, (id) => id in MAPS, (id) => mapFacts(MAPS[id]())).errors).toEqual([]);
    expect(scenario.start?.mode).toBe('angle');
    expect(scenario.episode.endOnCrash).toBe(true);
    expect(lessonCriteria(scenario)).toContain(`${scenario.episode.maxSeconds} seconds`);
  });

  test('hover only passes after a continuous hold', () => {
    const scenario = hover.scenario(), task = scenario.task;
    if (task.type !== 'hover') throw new Error('Expected a hover scenario');
    const map = MAPS.gym(), runner = new TaskRunner(task, map);
    const target = hoverTarget(map, task);
    runner.step(sample(0, target));
    runner.step(sample(4, target));
    expect(runner.success).toBe(false);
    runner.step(sample(5, map.spawn.pos));
    runner.step(sample(6, target));
    runner.step(sample(9, target));
    expect(runner.success).toBe(false);
    runner.step(sample(10, target));
    expect(lessonResult(hover, scenario, 'success', runner.metrics()).passed).toBe(true);
    expect(lessonResult(hover, scenario, 'crash', runner.metrics()).passed).toBe(false);
  });

  test('turn markers are scored in order and a lap ends back at the start gate', () => {
    const turnScenario = turns.scenario(), task = turnScenario.task;
    if (task.type !== 'waypoints') throw new Error('Expected a waypoints scenario');
    const route = new TaskRunner(task, MAPS.practice());
    const markers = task.points.map(([x, y, z]) => ({ x, y, z }));
    route.step(sample(1, markers[2]));
    expect(route.metrics().passed).toBe(0);
    markers.forEach((point, i) => route.step(sample(2 + i, point)));
    expect(lessonResult(turns, turnScenario, 'success', route.metrics()).passed).toBe(true);

    const lapScenario = lap.scenario(), gym = MAPS.gym();
    const race = new TaskRunner(lapScenario.task, gym);
    gym.gates.forEach((gate, i) => race.onGate(gate.id, 6 + i * 5));
    expect(race.success).toBe(false);
    race.onGate(gym.gates[0].id, 46);
    expect(lessonResult(lap, lapScenario, 'success', race.metrics())).toMatchObject({ passed: true, lapS: 40 });
  });
});

describe('flight school progress and training session', () => {
  test('saves controls and completion across reloads, even after a failed retry', () => {
    const disk = storage(), school = new FlightSchoolStore(disk);
    school.setControls('keyboard');
    school.record({ id: hover.id, passed: true, elapsedS: 8, progress: 1, reason: 'success' });
    const reloaded = new FlightSchoolStore(disk);
    reloaded.record({ id: hover.id, passed: false, elapsedS: 3, progress: 0, reason: 'crash' });
    expect(school.progress).toMatchObject({
      controls: 'keyboard',
      lastLesson: hover.id,
      lessons: { hover: { completed: true, last: { passed: false, reason: 'crash' } } },
    });
  });

  test('recovers a stored progress record with a corrupt result', () => {
    const disk = storage();
    disk.setItem('fpv-flight-school', JSON.stringify({
      v: 1,
      data: { controls: 'controller', lastLesson: 'hover', lessons: { hover: { last: { passed: true, progress: 'bad' } } } },
    }));
    expect(new FlightSchoolStore(disk).progress).toEqual({ controls: 'controller', lastLesson: null, lessons: {} });
  });

  test('switches between adaptive drills and lessons without scoring the reset as an attempt', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', storage());
    const map = MAPS.gym();
    const ctx = {
      map, menuOpen: false, input: { modeIdx: 0, keyboard: { modeIdx: 0, thr: 0.5 } },
      log: vi.fn(), trainingHud: undefined as AppCtx['trainingHud'], trainingTarget: null as AppCtx['trainingTarget'],
    };
    const metrics: TaskMetrics = { type: 'hover', elapsedS: 9, success: true, progress: 1, normalizedError: 0.1, return: 0, distanceM: 0, maxSpeedMs: 0 };
    const listeners = new Set<(event: unknown) => void>();
    const emit = (reason: string) => { for (const cb of listeners) cb({ reason, metrics }); };
    const backend = {
      call: vi.fn(async () => { emit('respawn'); }),
      listen: (_topic: string, cb: (event: unknown) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    };
    const api = { backend: async () => backend, rc: null };
    const session = new TrainingSession({ ctx: ctx as unknown as AppCtx, api: api as unknown as ApiHost, fly: vi.fn() });
    await session.start();
    const finish = vi.fn();
    await session.startLesson(hover, finish);
    expect(finish).not.toHaveBeenCalled();
    expect(session.state.attempts).toHaveLength(0);
    expect(ctx.input.modeIdx).toBe(MODE_ANGLE);
    expect(ctx.trainingTarget).toMatchObject(hoverTarget(map, { type: 'hover', heightM: 1.5 }));
    emit('success');
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ id: hover.id, passed: true }));
    expect(listeners.size).toBe(0);
    expect(ctx.trainingTarget).toBeNull();
    expect(session.state.attempts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(NEXT_DELAY_S * 1000);
    expect(backend.call).toHaveBeenCalledTimes(2);
    await session.start();
    emit('success');
    expect(session.state.attempts).toHaveLength(1);
    expect(session.level()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(NEXT_DELAY_S * 1000);
    expect(backend.call).toHaveBeenCalledTimes(4);
    session.stop();
  });
});
