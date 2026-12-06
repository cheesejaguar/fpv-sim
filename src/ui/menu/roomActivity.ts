import './roomActivity.css';
import { formatLap } from '../../net/leaderboard';
import type { HeatRacer, MultiplayerClient } from '../../net/multiplayer';
import { MAX_HEAT_LAPS } from '../../net/protocol';
import { el, onUnmount } from '../dom';

function heatTitle(mp: MultiplayerClient, now?: number) {
  const phase = mp.heatPhase(now);
  if (phase === 'countdown') {
    const ms = mp.heatStartInMs(now);
    return ms === null ? 'Starting soon' : `Starts in ${Math.max(1, Math.ceil(ms / 1000))}`;
  }
  if (phase === 'running') return (mp.heatStartInMs(now) ?? -2000) > -1500 ? 'GO' : 'Heat in progress';
  return phase === 'finished' ? 'Heat results' : 'Ready check';
}

function racePosition(r: HeatRacer) {
  if (r.finishMs !== null) return formatLap(r.finishMs);
  if (r.dnf) return 'DNF';
  if (!r.connected) return 'Disconnected';
  return r.bestMs === null ? '—' : `Best ${formatLap(r.bestMs)}`;
}

function standings(mp: MultiplayerClient) {
  const h = mp.heat;
  if (!h) return [];
  const ready = h.phase === 'ready';
  return h.racers.map((r) => el('li', {}, el('div', { class: 'room-standing-row' },
    el('span', { class: 'room-pilot-name', title: r.name },
      el('i', { style: { backgroundColor: r.color }, 'aria-hidden': 'true' }), r.id === mp.myId ? `${r.name} (you)` : r.name),
    el('span', {}, ready ? (r.ready ? 'Ready' : 'Waiting') : `${r.laps}/${h.laps} · ${racePosition(r)}`))));
}

class SpectatorControls {
  private riders = el('select', { 'aria-label': 'Pilot to follow', onchange: () => this.mp.selectSpectatorPilot(Number(this.riders.value)) });
  private camera = el('select', { 'aria-label': 'Spectator camera', onchange: () => this.mp.setSpectatorCamera(this.camera.value === 'orbit' ? 'orbit' : 'chase') },
    el('option', { value: 'chase' }, 'Chase'), el('option', { value: 'orbit' }, 'Orbit'));
  readonly root = el('div', { class: 'room-spectator-controls' },
    el('label', {}, 'Pilot', this.riders), el('label', {}, 'Camera', this.camera));
  private sig = '';

  constructor(private mp: MultiplayerClient) {}

  draw() {
    this.root.hidden = !this.mp.spectating;
    if (this.root.hidden) return;
    const pilots = this.mp.spectatorPilots;
    const sig = JSON.stringify(pilots.map(({ info }) => [info.id, info.name]));
    if (this.sig !== sig) {
      this.sig = sig;
      this.riders.replaceChildren(...(pilots.length
        ? pilots.map(({ info }) => el('option', { value: info.id }, info.name))
        : [el('option', { value: '' }, 'Waiting for pilots')]));
      this.riders.disabled = !pilots.length;
    }
    this.riders.value = String(this.mp.spectatorPilotId ?? '');
    this.camera.value = this.mp.spectatorCamera;
  }
}

/** The title and pause menus share the controls for a connected room. */
export function roomActivity(mp: MultiplayerClient, opts: { loadedMap(): string; hasGates(map: string): Promise<boolean>; resume(): void }) {
  const root = el('section', { class: 'room-activity', 'aria-label': 'Room activity' });
  const title = el('h3', {}, 'Race heat'), note = el('p', { class: 'gm-room-sub', role: 'status' });
  const error = el('p', { class: 'gm-room-sub room-activity-error', role: 'status' });
  const table = el('ol', { class: 'room-standings', 'aria-label': 'Heat standings' });
  const input = el('select', { class: 'gm-input', 'aria-label': 'Lap target' },
    ...Array.from({ length: MAX_HEAT_LAPS }, (_, i) => el('option', { value: i + 1, selected: i === 2 }, String(i + 1))));
  const open = el('button', { class: 'gm-btn primary', onclick: () => mp.openHeat(Number(input.value)) }, 'Open ready check');
  const openForm = el('div', { class: 'gm-actions' }, el('label', { class: 'room-laps' }, 'Laps', input), open);
  const ownReady = el('button', { class: 'gm-btn primary', onclick: () => {
    const ready = !mp.myHeatRacer?.ready;
    mp.setHeatReady(ready);
    if (ready) opts.resume();
  } });
  const clear = el('button', { class: 'gm-btn ghost', onclick: () => mp.clearHeatResults() });
  const forfeit = el('button', { class: 'gm-btn ghost', onclick: () => mp.forfeitHeat() }, 'Withdraw from heat');
  const role = el('button', { class: 'gm-btn ghost', onclick: () => mp.setRole(mp.spectating ? 'pilot' : 'spectator') });
  const watch = new SpectatorControls(mp);
  root.append(title, note, error, table, openForm, el('div', { class: 'gm-actions' }, ownReady, clear, forfeit, role), watch.root);

  let checking: string | null = null, hasGates = false;
  const draw = () => {
    root.hidden = !mp.connected;
    if (root.hidden) return;
    const h = mp.heat, phase = mp.heatPhase(), host = mp.heatHost === mp.myId, me = mp.myHeatRacer;
    const locked = phase === 'countdown' || phase === 'running';
    const racing = locked && !!me && !me.dnf && me.finishMs === null;
    const here = opts.loadedMap() === mp.map;
    const loaded = here ? mp.map : null;
    if (checking !== loaded) {
      checking = loaded;
      hasGates = false;
      const requested = checking;
      if (requested) void opts.hasGates(requested).then((gates) => {
        if (checking !== requested) return;
        hasGates = gates;
        draw();
      });
    }
    title.textContent = h ? heatTitle(mp) : 'Race heat';
    note.textContent = !mp.supportsHeats ? 'This relay supports free flight.'
      : h ? `${h.laps} ${h.laps === 1 ? 'lap' : 'laps'} · Default course · Calm wind${here ? '' : ' · Waiting for the room map'}`
      : !mp.map ? 'Waiting for a pilot to set the room map.'
      : !here ? 'Waiting for the room map.'
      : !hasGates ? 'Race heats need a map with gates.'
      : host ? 'The heat starts when each eligible pilot is ready.' : 'The host can open a ready check.';
    error.textContent = mp.error;
    error.hidden = !mp.error;
    table.hidden = !h?.racers.length;
    table.replaceChildren(...standings(mp));
    openForm.hidden = !(mp.supportsHeats && host && (!h || phase === 'finished'));
    open.disabled = !hasGates || !here;
    ownReady.hidden = phase !== 'ready' || !me;
    ownReady.textContent = me?.ready ? 'Not ready' : 'Ready and fly';
    ownReady.disabled = !here || !hasGates;
    clear.hidden = !host || (phase !== 'ready' && phase !== 'finished');
    clear.textContent = phase === 'ready' ? 'Cancel ready check' : 'Clear results';
    forfeit.hidden = !racing;
    role.hidden = !mp.supportsHeats || racing || (mp.spectating && locked);
    role.textContent = mp.spectating ? 'Join as pilot' : 'Switch to spectator';
    watch.draw();
  };
  const stopListening = mp.listen(draw);
  const timer = setInterval(draw, 500);
  onUnmount(root, () => { clearInterval(timer); stopListening(); });
  draw();
  return root;
}

export class RoomFlightOverlay {
  readonly root = el('aside', { class: 'room-flight-overlay', 'aria-label': 'Live room', hidden: true });
  private title = el('h2', { role: 'status' });
  private waiting = el('p', { class: 'room-waiting' });
  private table = el('ol', { class: 'room-standings', 'aria-label': 'Heat standings' });
  private watch: SpectatorControls;
  private menu?: HTMLButtonElement;
  private dirty = true;

  constructor(private mp: MultiplayerClient, openMenu?: () => void) {
    this.watch = new SpectatorControls(mp);
    if (openMenu) this.menu = el('button', { type: 'button', onclick: openMenu }, 'Menu');
    this.root.append(this.title, this.watch.root, this.waiting, this.table);
    if (this.menu) this.root.append(this.menu);
    mp.listen(() => { this.dirty = true; });
  }

  update(now: number, visible: boolean, havePose: boolean) {
    const mp = this.mp;
    const hide = !visible || !(mp.spectating || (mp.active && mp.heat));
    if (this.root.hidden !== hide) this.root.hidden = hide;
    if (hide) return;
    const title = mp.heat ? heatTitle(mp, now) : 'Spectating';
    if (this.title.textContent !== title) this.title.textContent = title;
    const waiting = mp.status === 'reconnecting' ? 'Reconnecting to the room…'
      : mp.spectating && !havePose ? 'Waiting for a live pilot view…'
      : mp.heat?.phase === 'ready' && mp.myHeatRacer && !mp.myHeatRacer.ready ? 'Open the menu to ready up.' : '';
    if (this.waiting.textContent !== waiting) this.waiting.textContent = waiting;
    this.waiting.hidden = !waiting;
    if (!this.dirty) return;
    this.dirty = false;
    if (this.menu) this.menu.hidden = !mp.spectating;
    this.table.hidden = !mp.heat?.racers.length;
    this.table.replaceChildren(...standings(mp));
    this.watch.draw();
  }
}
