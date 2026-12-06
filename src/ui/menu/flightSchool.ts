import type { InputManager } from '../../input/gamepad';
import { openingCentre } from '../../maps/gates';
import { GYM_LINE } from '../../maps/gym';
import { MAPS } from '../../maps/maps';
import type { Vec3 } from '../../scenario/tasks';
import {
  FLIGHT_LESSONS, flightSchoolProgress, lessonCriteria,
  type FlightLesson, type FlightLessonId, type LessonResult, type SchoolControls,
} from '../../training/flightSchool';
import { el, onUnmount, runUnmounts, touchOnly } from '../dom';
import { icon } from './icons';
import { focusEl } from './nav';

export type { FlightLesson } from '../../training/flightSchool';

export interface FlightSchoolHost {
  backBar(): HTMLElement;
  openController(): void;
  input: Pick<InputManager, 'active' | 'channels' | 'profileFor'>;
  start(lesson: FlightLesson): Promise<void>;
}

const steps = [{ id: 'controls' as const, title: 'Controller setup' }, ...FLIGHT_LESSONS];
type Step = 'controls' | FlightLessonId;
const THROTTLE_DOWN = 1050;

function controlsCheck(input: FlightSchoolHost['input']): { ready: SchoolControls | null; message: string } {
  const pad = input.active;
  if (!pad) return touchOnly()
    ? { ready: null, message: 'Pair a controller and press a button on it to continue.' }
    : { ready: 'keyboard', message: 'Connect a controller and press a button on it, or continue with the keyboard.' };
  const profile = input.profileFor(pad);
  if (profile.needsSetup) return { ready: null, message: 'Controller detected. Open Controller settings to map your sticks and switches.' };
  if (input.channels[2] > THROTTLE_DOWN) return { ready: null, message: 'Controller detected. Lower the throttle fully to finish setup.' };
  return { ready: 'controller', message: 'Controller detected and throttle is fully down.' };
}

function resultText(result: LessonResult, scenario: ReturnType<FlightLesson['scenario']>): string {
  if (result.passed) return result.lapS === undefined
    ? `Passed in ${result.elapsedS.toFixed(1)} s.`
    : `Passed with a lap time of ${result.lapS.toFixed(1)} s.`;
  const reason = result.reason === 'crash' ? 'Crash' : result.reason === 'timeout' ? 'Time expired'
    : result.reason === 'respawn' ? 'Attempt reset' : result.reason === 'out_of_bounds' ? 'Left the practice area' : 'Attempt ended';
  const task = scenario.task;
  if (task.type === 'hover') return `${reason}. Current hold at the end was ${(result.progress * (task.holdS ?? 0)).toFixed(1)} s.`;
  if (task.type === 'waypoints') return `${reason}. Reached ${Math.round(result.progress * task.points.length)} of ${task.points.length} markers.`;
  return `${reason}. ${Math.round(result.progress * 100)}% of the required gate crossings counted.`;
}

export function flightSchoolScreen(host: FlightSchoolHost): HTMLElement {
  let selected: Step = flightSchoolProgress.progress.lastLesson ?? (flightSchoolProgress.progress.controls ? 'hover' : 'controls');
  let pending = false;
  let updateControls: (() => void) | undefined;
  const summary = el('p', { class: 'gm-lead' });
  const article = el('article', { class: 'gm-article' });
  const chapters = el('nav', { class: 'gm-chapters', 'aria-label': 'Lessons' });
  const root = el('div', {}, host.backBar(), el('h1', { class: 'gm-h1' }, 'Flight School'), summary,
    el('div', { class: 'gm-guide' }, chapters, article));

  const select = (id: Step, moveFocus = false) => {
    const usingPad = document.activeElement?.classList.contains('is-focus');
    selected = id;
    render();
    if (moveFocus) {
      const button = chapters.querySelector<HTMLElement>('[aria-current="step"]');
      if (button && usingPad) focusEl(button);
      else button?.focus({ preventScroll: true });
    }
  };

  const render = () => {
    runUnmounts(article);
    updateControls = undefined;
    const progress = flightSchoolProgress.progress;
    const complete = (id: Step) => id === 'controls' ? progress.controls !== null : progress.lessons[id]?.completed === true;
    summary.textContent = `${steps.filter((step) => complete(step.id)).length} of ${steps.length} steps completed`;
    chapters.replaceChildren(...steps.map(({ id, title }, i) => el('button', {
      type: 'button', class: `gm-chapter${complete(id) ? ' done' : ''}`,
      'aria-current': id === selected ? 'step' : undefined,
      'aria-label': complete(id) ? `${title}, completed` : title,
      'data-autofocus': id === selected,
      onclick: () => { if (!pending && selected !== id) select(id, true); },
    }, el('span', { class: 'n', 'aria-hidden': 'true' }, complete(id) ? '✓' : String(i + 1)), title)));

    const lesson = FLIGHT_LESSONS.find((l) => l.id === selected);
    if (!lesson) {
      const status = el('p', { role: 'status' });
      const ready = el('button', { type: 'button', class: 'gm-btn primary', onclick: () => {
        const { ready: method } = controlsCheck(host.input);
        if (!method) return;
        flightSchoolProgress.setControls(method);
        select('hover', true);
      } });
      updateControls = () => {
        const check = controlsCheck(host.input);
        const label = check.ready === 'keyboard' ? 'Continue with keyboard' : 'Continue to hover';
        if (status.textContent !== check.message) status.textContent = check.message;
        if (ready.textContent !== label) ready.textContent = label;
        ready.disabled = !check.ready;
      };
      article.replaceChildren(
        el('h2', {}, 'Controller setup'),
        el('p', {}, 'Use Controller settings to map a radio or check that your sticks move in the right direction.'),
        status,
        el('div', { class: 'gm-actions' }, ready,
          el('button', { type: 'button', class: 'gm-btn', onclick: () => host.openController() }, icon('gamepad'), 'Controller settings')),
        el('h4', {}, 'Flight controls'),
        controlsTable(),
      );
      updateControls();
      return;
    }

    const scenario = lesson.scenario();
    const saved = progress.lessons[lesson.id];
    const last = saved?.last;
    const next = FLIGHT_LESSONS[FLIGHT_LESSONS.indexOf(lesson) + 1];
    const canAdvance = saved?.completed && next;
    const error = el('p', { role: 'alert', hidden: true });
    const availability = el('p', { role: 'status', hidden: true });
    const launch = el('button', { type: 'button', class: canAdvance ? 'gm-btn' : 'gm-btn primary', onclick: async () => {
      if (pending || launch.disabled) return;
      pending = true;
      updateControls?.();
      error.hidden = true;
      try { await host.start(lesson); }
      catch (e) {
        error.textContent = `Could not start the lesson. ${e instanceof Error ? e.message : String(e)}`;
        error.hidden = false;
      } finally {
        pending = false;
        if (root.isConnected && !root.closest('.hidden')) updateControls?.();
      }
    } }, icon('play'), el('span', {}, last ? 'Fly again' : 'Fly lesson'));
    const launchLabel = launch.querySelector('span')!;
    updateControls = () => {
      const pad = host.input.active;
      const configured = pad && !host.input.profileFor(pad).needsSetup;
      const message = touchOnly() && !configured ? 'Connect and set up a controller to fly this lesson.'
        : configured && host.input.channels[2] > THROTTLE_DOWN ? 'Lower your throttle fully to start.' : '';
      if (availability.textContent !== message) availability.textContent = message;
      availability.hidden = !message;
      launch.disabled = !!message && !pending;
      if (pending) launch.setAttribute('aria-disabled', 'true');
      else launch.removeAttribute('aria-disabled');
      const label = pending ? 'Loading lesson…' : last ? 'Fly again' : 'Fly lesson';
      if (launchLabel.textContent !== label) launchLabel.textContent = label;
    };
    const demo = demonstration(lesson, scenario);
    article.replaceChildren(
      el('h2', {}, lesson.title),
      el('p', { class: 'gm-lead' }, `${lesson.map} · Tiny Whoop · Angle mode`),
      el('p', {}, 'If your radio has a flight mode switch, set it to Angle mode before takeoff.'),
      el('p', {}, lesson.instruction),
      el('h4', {}, 'To pass'),
      el('p', {}, lessonCriteria(scenario)),
      ...(last ? [el('p', {}, el('strong', {}, 'Last attempt. '), resultText(last, scenario))] : []),
      el('div', { class: 'gm-actions' },
        canAdvance ? el('button', { type: 'button', class: 'gm-btn primary', onclick: () => { if (!pending) select(canAdvance.id, true); } }, 'Next lesson', icon('chevron')) : null,
        launch),
      availability, error,
      ...(demo ? [demo] : []),
    );
    updateControls();
  };

  render();
  const timer = window.setInterval(() => {
    if (!root.isConnected || root.closest('.gm.hidden')) window.clearInterval(timer);
    else updateControls?.();
  }, 150);
  onUnmount(root, () => { window.clearInterval(timer); runUnmounts(article); });
  return root;
}

function controlsTable(): HTMLElement {
  const rows = [
    ['Throttle', 'Left stick up / down', 'W / S'],
    ['Yaw', 'Left stick left / right', 'A / D'],
    ['Pitch and roll', 'Right stick', 'Arrow keys'],
    ['Arm', 'RB / R1 or mapped switch', 'Space'],
    ['Angle mode', 'Cycle with LB / L1 or use the mapped switch', '3'],
  ];
  return el('table', { class: 'gm-table-lite' },
    el('thead', {}, el('tr', {}, ...['Action', 'Controller', 'Keyboard'].map((title) => el('th', { scope: 'col' }, title)))),
    el('tbody', {}, ...rows.map(([action, pad, key]) => el('tr', {}, el('th', { scope: 'row' }, action), el('td', {}, pad), el('td', {}, key)))),
  );
}

type Point = [number, number];

function demonstration(lesson: FlightLesson, { task, map }: ReturnType<FlightLesson['scenario']>): HTMLElement | null {
  if (!map) return null;
  const world = MAPS[map.id]();
  const width = 560, height = 214;
  const canvas = el('canvas', {
    width, height, 'aria-hidden': 'true',
    style: { width: '100%', height: 'auto', display: 'block' },
  });
  const g = canvas.getContext('2d');
  if (!g) return null;
  let route: Point[], markers: Point[], radius = 0, caption: string;
  if (task.type === 'hover') {
    const targetY = task.heightM ?? 3;
    // Side view in metres, aligned to the median of the hover marker.
    route = [[0, 0], [0.16, targetY * 0.5], [0.12, targetY], [-0.15, targetY + 0.1], [0, targetY], [0, targetY]];
    markers = [[0, targetY]];
    radius = (task.radiusM ?? 1.5) * 56;
    caption = `Side view. Climb from the pad, then stay inside the circle for ${task.holdS} seconds.`;
  } else if (task.type === 'waypoints') {
    markers = task.points.map(([x, y]) => [x, y]);
    const { x, y } = world.spawn.pos;
    route = [[x, y], ...markers];
    caption = 'Overhead view. Start at the pad and fly through markers 1, 2 and 3. Turn left after marker 1 and right after marker 2.';
  } else {
    const toPoint = ([x, y]: Vec3): Point => [x, y];
    markers = world.gates.map((gate) => { const { x, y } = openingCentre(gate); return [x, y]; });
    route = [[world.spawn.pos.x, world.spawn.pos.y], ...GYM_LINE.map(toPoint), toPoint(GYM_LINE[0])];
    caption = 'Overhead view. Follow the gates from 1 to 8, then cross 1 again. Duck under the table at gate 2 and climb to the gallery at gate 6.';
  }
  const minX = Math.min(...route.map(([x]) => x)), maxX = Math.max(...route.map(([x]) => x));
  const minY = Math.min(...route.map(([, y]) => y)), maxY = Math.max(...route.map(([, y]) => y));
  const scale = task.type === 'hover' ? 56 : Math.min((width - 100) / (maxX - minX), (height - 60) / (maxY - minY));
  const project = ([x, y]: Point): Point => [
    width / 2 + (x - (minX + maxX) / 2) * scale,
    height / 2 - (y - (minY + maxY) / 2) * scale,
  ];
  const track = route.map(project);
  g.strokeStyle = '#302d50';
  for (let x = 20; x < width; x += 20) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, height); g.stroke(); }
  for (let y = 20; y < height; y += 20) { g.beginPath(); g.moveTo(0, y); g.lineTo(width, y); g.stroke(); }
  g.strokeStyle = '#a78bfa';
  g.lineWidth = 3;
  g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(...track[0]);
  for (const [x, y] of track.slice(1)) g.lineTo(x, y);
  g.stroke();
  g.font = 'bold 12px sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  markers.map(project).forEach(([x, y], i) => {
    g.fillStyle = radius ? '#251f48' : '#18162b';
    g.strokeStyle = '#a78bfa';
    g.beginPath();
    g.arc(x, y, radius || 11, 0, 2 * Math.PI);
    if (!radius) g.fill();
    g.stroke();
    g.fillStyle = '#f8fafc';
    g.fillText(radius ? 'Hold' : String(i + 1), x, y - (radius ? radius * 0.53 : 0));
  });
  const [startX, startY] = track[0];
  g.fillStyle = '#f8fafc';
  g.fillText('Pad', startX, startY + 18);

  const stage = el('div', { style: { position: 'relative', overflow: 'hidden' } }, canvas);
  const figure = el('figure', { class: 'gm-figure' }, stage, el('figcaption', {}, caption));
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || typeof stage.animate !== 'function') return figure;

  const dot = el('span', { style: { position: 'absolute', inset: '0', pointerEvents: 'none' } },
    el('span', { style: { position: 'absolute', width: '12px', height: '12px', borderRadius: '50%', background: '#fb7185', margin: '-6px' } }));
  const hoverOffsets = [0, 0.14, 0.28, 0.44, 0.72, 1];
  const keyframes = track.map(([x, y], i) => ({
    transform: `translate(${100 * x / width}%, ${100 * y / height}%)`,
    offset: task.type === 'hover' ? hoverOffsets[i] : undefined,
  }));
  dot.style.transform = keyframes[0].transform;
  stage.append(dot);
  let playback: Animation | undefined;
  const play = el('button', { type: 'button', class: 'gm-btn ghost', style: { marginTop: '12px' }, onclick: () => {
    playback?.cancel();
    playback = dot.animate(keyframes, { duration: lesson.id === 'turns' ? 4000 : 7000, fill: 'forwards' });
  } }, icon('video'), 'Play demonstration');
  figure.append(play);
  onUnmount(figure, () => playback?.cancel());
  return figure;
}
