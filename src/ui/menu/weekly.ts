import type { WeeklyEvent } from '../../../server/src/weeklyCore';
import type { WeeklyTrials } from '../../app/weekly';
import { className } from '../../builder/droneClass';
import { fetchReplay, fetchWeeklyBoard, formatLap, type BoardEntry, type WeeklyBoard } from '../../net/leaderboard';
import { el, onUnmount } from '../dom';
import type { ReplayLabel } from './gameMenu';
import { icon } from './icons';
import { trackLabelOf } from './leaderboard';

export interface WeeklyScreenHost {
  backBar(): HTMLElement;
  start(event: WeeklyEvent, stillOpen: () => boolean): void | Promise<void>;
  watch(get: () => Promise<Uint8Array | { error: string }>, label: ReplayLabel): void;
  trials: WeeklyTrials;
  initials(): string;
}

const utcDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

export function weeklyScreen(h: WeeklyScreenHost): HTMLElement {
  let board: WeeklyBoard | null = null;
  let receivedAt = 0;
  let rollover: ReturnType<typeof setTimeout> | undefined;
  let chosen = '';
  let request = 0;
  let mounted = true;
  let loading = false;
  let starting = false;
  let submitting = false;

  const selectEvent = el('select', { class: 'gm-input', 'aria-label': 'Weekly event', 'data-key': 'weekly-event', onchange: () => {
    chosen = selectEvent.value;
    void load();
  } });
  const refresh = el('button', { class: 'gm-btn', 'data-key': 'weekly-refresh', onclick: () => void load() }, icon('refresh'), 'Refresh');
  const title = el('h2', { class: 'gm-section-title' });
  const details = el('p', { class: 'gm-lead' });
  const attempt = el('p', { class: 'gm-room-sub', role: 'status' });
  const feedback = el('p', { class: 'gm-room-sub', role: 'status' });
  const start = el('button', { class: 'gm-btn primary', type: 'button', 'data-key': 'weekly-start', 'data-autofocus': true, onclick: () => void launch() }, icon('flag'), 'Fly time trial');
  const initials = el('input', { class: 'gm-input', 'data-key': 'weekly-initials', value: h.initials(), maxlength: 3, size: 5, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
  const post = el('button', { class: 'gm-btn primary', type: 'submit', 'data-key': 'weekly-post' }, icon('upload'), 'Post time');
  const entry = el('form', { class: 'gm-toolbar', onsubmit: (ev: SubmitEvent) => { ev.preventDefault(); void submit(); } },
    el('label', { class: 'gm-field' }, el('span', {}, 'Arcade initials'), initials), post);
  const attemptPanel = el('div', {}, start, attempt, entry);
  const fixtures = el('div', {}, el('section', { class: 'gm-card' }, title, details, attemptPanel));
  const standings = el('div');
  const root = el('div', {}, h.backBar(), el('h1', { class: 'gm-h1' }, 'Weekly time trials'),
    el('div', { class: 'gm-toolbar' }, selectEvent, refresh), fixtures, feedback, standings);
  fixtures.hidden = true;
  selectEvent.disabled = true;

  function open(): boolean {
    return !!board && board.event.id === board.current.id && board.now + performance.now() - receivedAt < board.event.closesAt;
  }

  function drawAttempt() {
    if (!board) return;
    const active = open();
    const state = h.trials.status(board.event.id);
    attemptPanel.hidden = !active;
    start.disabled = loading || !active || starting || submitting;
    entry.style.display = state.bestMs !== null && !state.posted ? '' : 'none';
    initials.disabled = post.disabled = loading || !active || starting || submitting;
    attempt.textContent = state.bestMs !== null
      ? `${state.posted ? 'Your time is posted' : 'Your best attempt'} · ${formatLap(state.bestMs)}${state.processing ? ' · Recording a new lap…' : ''}`
      : state.processing ? 'Preparing your lap replay…' : 'Finish a clean lap, then return here to post your time.';
  }

  function drawStandings({ entries }: WeeklyBoard) {
    if (!entries.length) {
      standings.replaceChildren(el('p', { class: 'gm-empty' }, 'No times posted for this event.'));
      return;
    }
    const row = (e: BoardEntry, i: number) => el('tr', { class: 'gm-row' },
      el('td', {}, el('span', { class: `lb-rank r${i + 1}` }, String(i + 1))),
      el('td', {}, el('span', { class: 'lb-ini-cell' }, e.initials)),
      el('td', {}, e.replay ? el('button', { class: 'gm-btn lb-watch-btn', 'data-key': `weekly-replay-${e.id}`,
        'aria-label': `Watch ${e.initials}’s replay, ${formatLap(e.lapMs)}`, onclick: () => h.watch(async () => {
          const replay = await fetchReplay(e.id);
          return 'bytes' in replay ? replay.bytes : replay;
        }, { source: 'board', entryId: e.id, pilot: e.initials, rank: i + 1 }) }, icon('play'), formatLap(e.lapMs)) : formatLap(e.lapMs)));
    standings.replaceChildren(el('h2', { class: 'gm-section-title' }, 'Standings'),
      el('table', { class: 'gm-table lb', 'aria-label': 'Weekly standings' }, el('thead', {},
        el('tr', {}, ...['Rank', 'Pilot', 'Lap time'].map((caption) => el('th', { scope: 'col' }, caption)))), el('tbody', {}, ...entries.map(row))));
  }

  async function load() {
    clearTimeout(rollover);
    const token = ++request;
    refresh.disabled = loading = true;
    feedback.textContent = 'Loading weekly standings…';
    drawAttempt();
    const result = await fetchWeeklyBoard(chosen || undefined);
    if (!mounted || token !== request) return;
    refresh.disabled = loading = false;
    if (result.error !== null) {
      board = null;
      fixtures.hidden = true;
      standings.replaceChildren();
      feedback.textContent = result.error;
      return;
    }
    board = result.board;
    receivedAt = performance.now();
    const { event, current, archive, now } = board;
    selectEvent.disabled = false;
    selectEvent.replaceChildren(el('option', { value: '' }, `Current · ${utcDate.format(current.opensAt)}`),
      ...archive.map((past) => el('option', { value: past.id }, `${utcDate.format(past.opensAt)} · ${trackLabelOf(past.map, past.course)}`)));
    selectEvent.value = chosen;
    title.textContent = trackLabelOf(event.map, event.course);
    details.textContent = `${className(event.cls)} · ${event.id === current.id ? 'Closes' : 'Closed'} ${utcDate.format(event.closesAt)} at 00:00 UTC`;
    fixtures.hidden = false;
    feedback.textContent = '';
    drawAttempt();
    drawStandings(board);
    rollover = setTimeout(() => void load(), current.closesAt - now);
  }

  async function launch() {
    if (!board || !open() || loading || starting || submitting) return;
    const event = board.event;
    starting = true;
    feedback.textContent = '';
    drawAttempt();
    try { await h.start(event, () => mounted && !loading && board?.event.id === event.id && open()); }
    catch (err) { feedback.textContent = err instanceof Error ? err.message : 'The time trial could not start.'; }
    finally { starting = false; if (mounted) drawAttempt(); }
  }

  async function submit() {
    if (!board || !open() || loading || starting || submitting) return;
    const id = board.event.id;
    submitting = true;
    feedback.textContent = 'Posting your time and replay…';
    drawAttempt();
    try {
      const result = await h.trials.submit(id, initials.value.trim().toUpperCase());
      if (!mounted || board?.event.id !== id) return;
      feedback.textContent = result.error ?? (result.stored ? `Time posted${result.rank ? ` at #${result.rank}` : ''}.`
        : result.reason === 'slower' ? 'Your faster time stays on the board.' : 'This time falls outside the top 100.');
      if (result.ok) {
        board.entries = result.entries;
        drawStandings(board);
      }
    } catch {
      if (mounted && board?.event.id === id) feedback.textContent = 'Could not post your time.';
    } finally {
      submitting = false;
      if (mounted) drawAttempt();
    }
  }

  const unsubscribe = h.trials.onChange(drawAttempt);
  onUnmount(root, () => { mounted = false; clearTimeout(rollover); unsubscribe(); });
  void load();
  return root;
}
