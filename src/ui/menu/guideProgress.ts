export const GUIDE_CHAPTERS = ['welcome', 'arming', 'modes', 'rates', 'pids', 'filters', 'osd', 'cli', 'first'] as const;
export type GuideChapterId = (typeof GUIDE_CHAPTERS)[number];

const DONE_KEY = 'fpv-guide-done';

export function guideDone(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(DONE_KEY) || '[]')); } catch { return new Set(); }
}

export function markDone(id: GuideChapterId) {
  const done = guideDone();
  done.add(id);
  try { localStorage.setItem(DONE_KEY, JSON.stringify([...done])); } catch { /* progress is optional */ }
}
