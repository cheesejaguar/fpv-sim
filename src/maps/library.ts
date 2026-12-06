import type { MapDocV1 } from './mapDoc';

export const MAP_FILTERS = ['race', 'freestyle', 'whoop'] as const;
export type MapFilter = (typeof MAP_FILTERS)[number];
export const FREESTYLE_COURSE = 'freestyle';

export interface CourseSummary {
  id: string;
  name: string;
  gates: number;
  spawn?: string;
}

export function describeCourses(doc: Pick<MapDocV1, 'gates' | 'courses' | 'spawns'>): CourseSummary[] {
  const courses: CourseSummary[] = [];
  if (doc.gates?.length) courses.push({ id: '', name: 'Default course', gates: doc.gates.length });
  for (const course of doc.courses ?? []) {
    const spawn = doc.spawns?.find((s) => s.id === course.spawn);
    courses.push({ id: course.id, name: course.name, gates: course.gates.length, ...(spawn && { spawn: spawn.name ?? spawn.id }) });
  }
  return courses;
}

export function matchesMapFilter(map: { tags?: readonly string[]; courses?: readonly CourseSummary[] }, filter: MapFilter): boolean {
  if (map.tags?.includes(filter)) return true;
  if (filter === 'race') return map.courses?.some((course) => course.id !== FREESTYLE_COURSE) === true;
  return filter === 'freestyle' && map.courses !== undefined && !map.tags?.includes('whoop')
    && (map.courses.length === 0 || map.courses.some((course) => course.id === FREESTYLE_COURSE));
}
