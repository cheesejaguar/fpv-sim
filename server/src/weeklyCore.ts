import type { Submission } from './leaderboardCore';

export interface WeeklyEvent {
  id: string;
  map: string;
  course: string;
  cls: string;
  opensAt: number;
  closesAt: number;
}

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const WEEKLY_EPOCH = Date.UTC(2026, 10, 30); // Monday, 00:00 UTC

// These combinations are playable with the stock presets. Keep the epoch and this rotation fixed
// so an archived event ID always resolves to the course and class its times were flown on.
const ROTATION = [
  ['quarry-loop', '', 'freestyle5'],
  ['gym', '', 'whoop65'],
  ['practice', 'spec', 'race5'],
  ['night', '', 'cinewhoop3'],
  ['practice', 'slalom', 'toothpick3'],
  ['field', '', 'freestyle5-hdz'],
  ['practice', 'powerloop', 'whoop75'],
  ['mountains', '', 'longrange7'],
  ['practice', 'figure8', 'freestyle5-o4'],
] as const;

export function weeklyEventAt(now: number): WeeklyEvent | null {
  const week = Math.floor((now - WEEKLY_EPOCH) / WEEK_MS);
  if (!Number.isSafeInteger(week) || week < 0 || now >= Date.UTC(10_000, 0, 1)) return null;
  const opensAt = WEEKLY_EPOCH + week * WEEK_MS;
  const [map, course, cls] = ROTATION[week % ROTATION.length];
  return { id: new Date(opensAt).toISOString().slice(0, 10), map, course, cls, opensAt, closesAt: opensAt + WEEK_MS };
}

export function weeklyEventById(id: string): WeeklyEvent | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(id)) return null;
  const event = weeklyEventAt(Date.parse(`${id}T00:00:00Z`));
  return event?.id === id ? event : null;
}

export const weeklyOpen = (event: WeeklyEvent, now: number): boolean => now >= event.opensAt && now < event.closesAt;

export const weeklyMatch = (event: WeeklyEvent, lap: Pick<Submission, 'map' | 'course' | 'cls'>): boolean =>
  lap.map === event.map && lap.course === event.course && lap.cls === event.cls;
