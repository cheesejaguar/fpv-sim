import type { FreestyleResult } from '../../app/freestyle';
import { el } from '../dom';
import { icon } from './icons';

export function freestyleScore(back: HTMLElement, result: FreestyleResult | null, retry: () => void): HTMLElement {
  const top = el('div', {}, back, el('h1', { class: 'gm-h1' }, 'Freestyle scorecard'));
  if (!result) return el('div', {}, top, el('p', { class: 'gm-lead' }, 'Finish a freestyle run to see your score.'));

  const rows = result.entries.map((entry) => el('tr', {},
    el('td', {}, `${entry.seconds.toFixed(1)} s`),
    el('td', {}, entry.trick),
    el('td', {}, `${entry.multiplier}×`),
    el('td', {}, `+${entry.points}`)));
  return el('div', {}, top,
    el('p', { class: 'gm-lead' }, `${result.map} · ${result.reason}`),
    el('section', { class: 'gm-card' },
      el('h2', {}, `${result.points} points`),
      rows.length ? el('table', { class: 'gm-table', 'aria-label': 'Scored tricks' },
        el('thead', {}, el('tr', {}, ...['Time', 'Trick', 'Combo', 'Points'].map((label) => el('th', { scope: 'col' }, label)))),
        el('tbody', {}, ...rows)) : el('p', {}, 'Complete a roll, flip, or marked gap and recover without contact to score.'),
      el('button', { type: 'button', class: 'gm-btn primary', 'data-autofocus': true, onclick: retry }, icon('rotate'), 'Start another run')));
}
