import { initialsAllowed, parseLapTime, trackKey } from '../../server/src/leaderboardCore';
import { MAX_REPLAY_BYTES } from '../../server/src/replayFormat';
import { weeklyMatch, weeklyOpen, type WeeklyEvent } from '../../server/src/weeklyCore';
import { submitWeeklyLap, type LapSubmission, type SubmitResult } from '../net/leaderboard';
import { leaderboardClientId, roundLap, type LapResult } from './leaderboard';
import { KEYS, save, type KV } from './persist';

type TrialLap = Omit<LapSubmission, 'client' | 'initials'>;
interface Attempt {
  event: WeeklyEvent;
  best: TrialLap | null;
  postedMs: number;
  processing: number;
}

/** A session's weekly attempts; a lifetime personal best can already be faster than every lap this week. */
export class WeeklyTrials {
  private attempt: Attempt | null = null;
  private active = false;
  private client?: string;
  private listeners = new Set<() => void>();

  constructor(private kv?: KV | null) {}

  start(event: WeeklyEvent) {
    if (this.attempt?.event.id !== event.id) this.attempt = { event, best: null, postedMs: Infinity, processing: 0 };
    this.active = true;
  }

  stop() { this.active = false; }

  status(eventId: string): { bestMs: number | null; posted: boolean; processing: boolean } {
    const attempt = this.attempt?.event.id === eventId ? this.attempt : null;
    return {
      bestMs: attempt?.best?.lapMs ?? null,
      posted: !!attempt?.best && attempt.best.lapMs >= attempt.postedMs,
      processing: (attempt?.processing ?? 0) > 0,
    };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() { for (const listener of this.listeners) listener(); }

  onLap(lap: LapResult) {
    const attempt = this.attempt;
    if (!this.active || !attempt || lap.invalid || !lap.replay || !weeklyMatch(attempt.event, lap) || !weeklyOpen(attempt.event, lap.date)) return;
    const time = roundLap(lap.lapMs, lap.splitsMs);
    if (attempt.best && time.lapMs >= attempt.best.lapMs) return;
    if ('error' in parseLapTime(trackKey(lap.map, lap.course), lap.cls, time.lapMs, time.splitsMs)) return;
    attempt.processing++;
    this.changed();
    void lap.replay.catch(() => null).then((replay) => {
      if (this.attempt !== attempt) return;
      attempt.processing--;
      if (replay?.length && replay.length <= MAX_REPLAY_BYTES && (!attempt.best || time.lapMs < attempt.best.lapMs)) {
        attempt.best = { map: lap.map, course: lap.course, cls: lap.cls, summary: lap.summary, ...time, replay };
      }
      this.changed();
    });
  }

  async submit(eventId: string, initials: string): Promise<SubmitResult> {
    const failure = (error: string): SubmitResult => ({ ok: false, stored: false, entries: [], error });
    const attempt = this.attempt;
    const best = attempt?.event.id === eventId ? attempt.best : null;
    if (!best || !attempt) return failure('Fly a valid lap in this time trial first.');
    if (!initialsAllowed(initials)) return failure('Choose three allowed letters A–Z.');
    this.client ??= leaderboardClientId(this.kv);
    save(KEYS.initials, initials, this.kv);
    const result = await submitWeeklyLap(eventId, { ...best, client: this.client, initials });
    if (result.ok && (result.stored || result.reason === 'slower')) {
      attempt.postedMs = Math.min(attempt.postedMs, best.lapMs);
      this.changed();
    }
    return result;
  }
}
