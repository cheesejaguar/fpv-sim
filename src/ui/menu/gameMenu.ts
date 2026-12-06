// Full-screen game menu: title screen, New Game (local / multiplayer), server browser, settings,
// Betaflight quick start guide and the in-flight pause menu. Designed with the UI UX Pro Max design
// system (see theme.css); fully usable with a controller, keyboard or mouse (nav.ts).
import './theme.css';
import { defaultInitials, type LapBoard } from '../../app/leaderboard';
import { splitDelta, splitName, type LapComparison, type RaceLapSource } from '../../app/raceGhost';
import type { FreestyleResult } from '../../app/freestyle';
import type { WeeklyTrials } from '../../app/weekly';
import type { WeeklyEvent } from '../../../server/src/weeklyCore';
import type { FlightLesson } from '../../training/flightSchool';
import { KEYS, load, parseSpec, save, validNewGame } from '../../app/persist';
import { DroneBuild, DroneSpec, PRESETS } from '../../builder/derive';
import type { InputManager } from '../../input/gamepad';
import { MAP_LIST, MAPS, preloadMap } from '../../maps/maps';
import { FREESTYLE_COURSE } from '../../maps/library';
import { parseReplayLink, replayUrl, withoutReplayLink } from '../../app/replayLink';
import { fetchEntry, fetchReplay, formatLap } from '../../net/leaderboard';
import { fetchRooms, RoomListing } from '../../net/lobby';
import { MultiplayerClient, randomRoomCode } from '../../net/multiplayer';
import type { RoomRole } from '../../net/multiplayer';
import { isLocalMapId, isUserMapId } from '../../net/protocol';
import type { PbShots } from '../../share/capture';
import type { ShareTarget } from '../../share/sheet';
import type { SimSettings } from '../../worker/shared';
import { cancelTopModal, confirmDialog, dirtyGuard, el, runUnmounts, topModal, touchOnly } from '../dom';
import { loadPilot, savePilot } from '../multiplayerPanel';
import { APP_COMMIT, APP_VERSION, bugReportUrl, commitUrl, gpuRenderer, REPO_URL, versionLabel } from './about';
import { cachedStats, DroneStats, droneStats } from './droneStats';
import { USER_BADGE, userMapsBlock } from '../userMaps/entry';
import type { GuideAction } from './guide';
import { GUIDE_CHAPTERS, guideDone, markDone } from './guideProgress';
import { icon, IconName, logo } from './icons';
import type { InitialsScreen } from './leaderboard';
import { focusEl, focusables, MenuNav, NavOverlay } from './nav';

// The leaderboard screens (leaderboard.ts, initials.ts) load the first time one opens, not at startup.
type BoardModule = typeof import('./leaderboard');
let boardModule: Promise<BoardModule> | undefined;
const loadBoard = () => (boardModule ??= import('./leaderboard').catch((e) => { boardModule = undefined; throw e; }));
// ... and so does sharing a lap (src/share/: card drawing, QR codes)
type ShareModule = typeof import('../../share/sheet');
let shareModule: Promise<ShareModule> | undefined;
const loadShare = () => (shareModule ??= import('../../share/sheet').catch((e) => { shareModule = undefined; throw e; }));

export type GameMode = 'free' | 'race' | 'drill' | 'freestyle';
type Screen = 'title' | 'pause' | 'new' | 'browser' | 'settings' | 'guide' | 'about' | 'leaderboard' | 'initials' | 'share' | 'build' | 'flightSchool' | 'weekly' | 'freestyleScore';
type JoinFrom = 'host' | 'code' | 'browser';

export interface SettingsTab { id: string; label: string; icon: IconName; render: () => HTMLElement }

export interface MenuHost {
  input: InputManager;
  mp: MultiplayerClient;
  spec(): DroneSpec;
  applySpec(s: DroneSpec): void;
  sim(): SimSettings;
  applySim(s: SimSettings): void;
  build(): DroneBuild;
  fwStatus(): string;
  /** the firmware running (Betaflight 4.5.5, ArduPlane 4.7.2, ArduCopter 4.7.2) */
  fwName(): string;
  settingsTabs: SettingsTab[];
  /** Respawn with a fresh battery and start the chosen mode. */
  startFlight(mode: GameMode, restart?: boolean): void;
  startFlightLesson(lesson: FlightLesson): Promise<void>;
  startWeekly(event: WeeklyEvent, stillCurrent: () => boolean): Promise<void>;
  loadTrials(): Promise<WeeklyTrials>;
  freestyleResult(): FreestyleResult | null;
  mapForReadyCheck(): string;
  switchingBuild(): boolean;
  joinRoom(code: string, room?: { name: string; public: boolean }, role?: RoomRole): void;
  onOpenChange(open: boolean): void;
  /** personal bests + the global leaderboard */
  board: LapBoard;
  /** the track and drone class flown now (the leaderboard opens on it) */
  track(): { map: string; course: string; cls: string };
  /** the newest completed lap and its replay (any lap, counted or not), for "Replay last lap" */
  lastLap(): { lapMs: number; replay: Promise<Uint8Array | null>; comparison?: LapComparison } | null;
  /** Prepare and start a ghost race while the initiating menu screen is still current. */
  raceLap?(bytes: Uint8Array, source: RaceLapSource, stillCurrent: () => boolean): Promise<boolean>;
  ghostName?(): string | null;
  clearGhost?(): void;
  /** open the replay player (loaded the first time) over the menu; throws with a message for the pilot */
  watch(bytes: Uint8Array, label: ReplayLabel, ui: ReplayUi): Promise<{ close(): void }>;
  /** this session's personal bests: the newest one, and the view when each was set (share cards) */
  shots: PbShots;
  /** the map builder's Build screen body (its chunk loads the first time it opens); no Build entry without it */
  buildScreen?(): HTMLElement;
  /** "Back to editor" while a map from the builder is flown (null: nothing to go back to) */
  editorBack?(): (() => void) | null;
}

/** Where a replay came from (its title in the player): a board entry, the pilot's best, the last lap, a file. */
/** entryId: a leaderboard lap (its permalink, /?replay=id); startAt: lap time (s) to start from. */
export interface ReplayLabel { source: 'board' | 'best' | 'last' | 'file'; pilot?: string; rank?: number | null; entryId?: number; startAt?: number; comparison?: LapComparison }
/** What the player needs of the menu. */
export interface ReplayUi { root: HTMLElement; open(o: NavOverlay): void; usingPad(): boolean; pads(): Gamepad[]; onClose(): void }

const MODES: { id: GameMode; title: string; sub: string; icon: IconName }[] = [
  { id: 'free', title: 'Free flight', sub: 'No timer, no rules. Explore the map, practice lines and tricks.', icon: 'wind' },
  { id: 'race', title: 'Race', sub: 'Laps and best-lap timing through the gates. The next gate glows.', icon: 'timer' },
  { id: 'freestyle', title: 'Scored freestyle', sub: 'Link rolls, flips, and marked gaps in a 60-second run.', icon: 'zap' },
  { id: 'drill', title: 'Hover drill', sub: 'Stay inside a 1.5 m sphere for 30 s. Scored, so you can see your throttle control improve.', icon: 'target' },
];

const TIPS = [
  'Pull the throttle all the way down before arming. Betaflight refuses to arm with throttle up.',
  'Press F in flight to see the live gyro noise spectrum and the RPM filter tracking your motors.',
  'Paste your real quad’s “diff all” in Settings → Betaflight to fly your own tune.',
  'Tiny whoops are the most forgiving way to learn: light, slow and nearly crash-proof.',
  'Watch the LQ on the OSD. When link quality drops, turn back before you fail-safe.',
  'Press C to cycle FPV, chase and line-of-sight cameras.',
  'Working on a trick? Q (LT / L2) sets a practice point where it starts; E (RT / R2) flies you back into that exact moment.',
  'No controller? W / S is throttle, A / D yaw, the arrow keys pitch and roll, and Space arms.',
];

interface NewGameState { mode: GameMode; map: string; preset: number } // preset -1 = current build
const NG_KEY = KEYS.newGame;
const loadNg = (sim: SimSettings): NewGameState => ({ ...load(NG_KEY, (r) => validNewGame(r, MODES.map((m) => m.id))), map: sim.mapId });

let reducedMq: MediaQueryList | null = null;
const reduced = () => (reducedMq ??= matchMedia('(prefers-reduced-motion: reduce)')).matches;

/** Quick fly always uses the easiest quad: the 65 mm 1S tiny whoop (slow, light, crash-proof). */
const EASY_IDX = Math.max(0, PRESETS.findIndex((p) => /65 mm/.test(p.name)));
export const EASY_SPEC = PRESETS[EASY_IDX];

/** The pilot's own (non-preset) build, kept when a preset replaces it so it can be picked again. */
const MINE_KEY = KEYS.specMine;
const sameSpec = (a: DroneSpec, b: DroneSpec) => JSON.stringify(a) === JSON.stringify(b);
// (a preset whose only difference is an older camera angle still counts as that preset)
const isPreset = (s: DroneSpec) => PRESETS.some((p) => sameSpec(p, s) || sameSpec(p, { ...s, cameraUptiltDeg: p.cameraUptiltDeg }));
function loadMine(): DroneSpec | null { return load(MINE_KEY, parseSpec); }
function keepMine(s: DroneSpec) { if (!isPreset(s)) save(MINE_KEY, s); }

const SCREEN_NAMES: Record<Screen, string> = { title: 'Main menu', pause: 'Paused', new: 'New game', browser: 'Server browser', settings: 'Settings', guide: 'Betaflight quick start', about: 'About', leaderboard: 'Leaderboard', initials: 'Post your lap', share: 'Share your lap', build: 'Map builder', flightSchool: 'Flight school', weekly: 'Weekly time trials', freestyleScore: 'Freestyle scorecard' };

/**
 * Does a map have race gates? Known for the built-in maps; map packages (community, from disk) are
 * loaded once to find out (probeGates), and the answer is kept.
 */
const gateKnown = new Map<string, boolean>();
export function mapHasGates(id: string): boolean | undefined {
  if (gateKnown.has(id)) return gateKnown.get(id);
  if (['field', 'gym', 'practice', 'night', 'mountains'].includes(id)) return true;
  if (id === 'bando' || id === 'park' || id.startsWith('quake') || id.startsWith('freedoom')) return false;
  return undefined;
}
const probing = new Map<string, Promise<boolean>>();
function probeGates(id: string): Promise<boolean> {
  const known = mapHasGates(id);
  if (known !== undefined) return Promise.resolve(known);
  let p = probing.get(id);
  if (!p) {
    p = (async () => {
      let has = false;
      try { await preloadMap(id); has = MAPS[id]().gates.length > 0; } catch { /* unloadable: no race */ }
      gateKnown.set(id, has);
      return has;
    })();
    probing.set(id, p);
  }
  return p;
}
/** First map with race gates (the stadium), for race mode on a gateless map. */
const firstGatedMap = () => Object.keys(MAP_LIST).find((id) => mapHasGates(id) === true) ?? 'field';

const fsElement = () => document.fullscreenElement ?? (document as any).webkitFullscreenElement ?? null;
const fsSupported = () => !!(document.fullscreenEnabled || (document as any).webkitFullscreenEnabled);
function toggleFullscreen() {
  const d = document as any, root = document.documentElement as any;
  const p = fsElement() ? (d.exitFullscreen ?? d.webkitExitFullscreen)?.call(d) : (root.requestFullscreen ?? root.webkitRequestFullscreen)?.call(root);
  (p as Promise<void> | undefined)?.catch?.(() => {});
}

export class GameMenu {
  readonly root = el('div', { class: 'gm hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'FPV Sim menu' });
  private top = el('header', { class: 'gm-top' });
  private main = el('main', { class: 'gm-main' });
  private foot = el('footer', { class: 'gm-foot' });
  private stack: Screen[] = ['title'];
  private screenEl: HTMLElement | null = null;
  private nav: MenuNav;
  private openState = false;
  private ng: NewGameState;
  private settingsIdx = 0;
  private chapter = 0;
  private tabs: { count: number; go: (d: -1 | 1) => void } | null = null;
  private timers: number[] = [];
  private tipIdx = Math.floor(Math.random() * TIPS.length);
  private topSig = '';
  /** true once the pilot has flown this session: the title shows "Continue" */
  inFlight = false;
  /** The mode actually flying (pause → Respawn restarts this one, not the New game selection). */
  activeMode: GameMode = 'free';

  constructor(private host: MenuHost) {
    // every way into the air (quick fly, launch, rooms, respawn) goes through startFlight: track it
    // (an overlay object: everything else still reads through to the host, getters included)
    this.host = Object.assign(Object.create(host) as MenuHost, { startFlight: (m: GameMode, restart?: boolean) => { this.activeMode = m; host.startFlight(m, restart); } });
    this.ng = loadNg(host.sim());
    this.root.append(this.top, this.main, this.foot);
    this.nav = new MenuNav({
      // a confirm dialog takes the controller / arrow-key focus until it is answered
      scope: () => topModal() ?? this.screenEl ?? this.root,
      back: () => this.back(),
      tab: (d) => { if (!topModal()) this.tabs?.go(d); },
      scroller: () => this.screenEl,
    }, () => host.input.pads(), (g) => host.input.navStick(g));
    this.nav.onDevice = () => this.renderFoot();
    host.mp.listen(() => { this.onMp(); if (this.openState) this.renderTop(); });
    for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(ev, () => { if (this.openState) this.renderFoot(); });
    // warm the drone-card stats in the background so New Game opens with numbers already there
    const warm = () => { for (const p of PRESETS) void droneStats(p); };
    if ('requestIdleCallback' in window) (window as any).requestIdleCallback(warm, { timeout: 4000 }); else setTimeout(warm, 1500);
  }

  get isOpen() { return this.openState; }
  /** The title screen wants the live orbiting quad behind it instead of the FPV feed. */
  get backdrop() { return this.openState && this.stack[0] === 'title'; }
  /** The menu covers the 3D view with its opaque scrim (any screen but the title, no replay playing):
   *  the frame loop can draw the scene behind it far less often. */
  get dimmed() { return this.openState && this.root.classList.contains('deep') && !this.root.classList.contains('gm-replaying'); }

  open(screen: Screen = this.inFlight ? 'pause' : 'title') {
    this.stack = screen === 'title' || screen === 'pause' ? [screen] : [this.inFlight ? 'pause' : 'title', screen];
    if (!this.openState) { this.openState = true; this.root.classList.remove('hidden'); this.host.onOpenChange(true); this.nav.start(); }
    this.render();
    hideSplash();
  }

  close() {
    if (!this.openState) return;
    this.player?.close();
    cancelTopModal();
    this.openState = false;
    this.root.classList.add('hidden');
    this.clearTimers();
    // the screen stays in the page (hidden) until the next open() renders a fresh one: stop its
    // panels' loops and listeners now, not then (the Controller tab polls every frame otherwise)
    runUnmounts(this.screenEl);
    this.nav.stop();
    this.host.onOpenChange(false);
  }

  /** Close the menu into flight (e.g. after applying a new build). */
  resume() { this.inFlight = true; this.close(); }

  /** Esc / Start in flight (and the HUD's menu chip). */
  toggle() {
    if (this.player) { this.player.close(); return; } // Start / Esc in a replay: back to the menu
    if (!this.openState) { this.open(); return; }
    if (topModal()) { cancelTopModal(); return; }
    if (this.inFlight) this.leave(() => this.close());
    else this.leave(() => this.quickFly());
  }

  back() {
    if (cancelTopModal()) return; // Esc / B answers an open dialog with "Cancel"
    if (this.stack[this.stack.length - 1] === 'initials' && this.ini) { this.ini.skip(); return; }
    if (this.stack.length > 1) { this.leave(() => { this.stack.pop(); this.render(); }); return; }
    if (this.stack[0] === 'pause') this.close();
  }

  private go(s: Screen) { this.leave(() => { this.stack.push(s); this.render(); }); }

  /** Leave the current screen: a settings panel with unsaved edits asks first. */
  private leave(then: () => void) {
    if (this.host.switchingBuild()) return;
    const g = dirtyGuard(this.screenEl);
    if (!g) { then(); return; }
    void confirmDialog({ title: 'Discard unsaved changes?', body: g.what?.() ?? 'Some changes in this panel are not applied yet.', ok: 'Discard changes', cancel: 'Keep editing', danger: true })
      .then((ok) => { if (ok) then(); });
  }

  private clearTimers() { for (const t of this.timers) clearInterval(t); this.timers = []; }

  // -------------------------------------------------------------------------------------------
  /** soft: re-render the same screen after a choice (keeps focus + scroll, no entry animation) */
  private render(soft = false) {
    this.clearTimers();
    this.tabs = null;
    const s = this.stack[this.stack.length - 1];
    const keep = soft ? (document.activeElement as HTMLElement | null)?.dataset?.key : undefined;
    const scrollY = soft ? this.screenEl?.scrollTop ?? 0 : 0;
    const scr = el('section', { class: soft ? 'gm-screen gm-static' : 'gm-screen enter', 'aria-label': SCREEN_NAMES[s] });
    this.ini = null;
    const build = { title: () => this.titleScreen(false), pause: () => this.titleScreen(true), new: () => this.newGame(), browser: () => this.browser(), settings: () => this.settings(), guide: () => this.guide(), about: () => this.about(), leaderboard: () => this.leaderboard(), initials: () => this.initials(), share: () => this.share(), build: () => this.buildScreen(), flightSchool: () => this.flightSchool(), weekly: () => this.weekly(), freestyleScore: () => this.freestyleScore() }[s];
    scr.append(build());
    runUnmounts(this.screenEl); // panels on the old screen drop their listeners (CLI output …)
    this.main.replaceChildren(scr);
    this.root.classList.toggle('deep', s !== 'title');
    this.screenEl = scr;
    if (soft) scr.scrollTop = scrollY;
    this.renderTop(); this.renderFoot();
    // live status chips
    this.timers.push(window.setInterval(() => this.renderTop(), 1000));
    // initial focus: the screen's preferred control, else its first one
    requestAnimationFrame(() => {
      const kept = keep ? scr.querySelector<HTMLElement>(`[data-key="${CSS.escape(keep)}"]`) : null;
      if (soft) { if (kept) { if (this.nav.usingPad) focusEl(kept); else kept.focus({ preventScroll: true }); } return; }
      const pref = scr.querySelector<HTMLElement>('[data-autofocus]') ?? focusables(scr)[0];
      if (pref) { if (this.nav.usingPad) focusEl(pref); else pref.focus({ preventScroll: true }); }
    });
  }

  private renderTop() {
    const s = this.stack[this.stack.length - 1];
    const names = SCREEN_NAMES;
    const fw = this.host.fwStatus();
    const pad = this.host.input.active;
    const mp = this.host.mp;
    const chip = (cls: string, text: string, title = '') => el('span', { class: `gm-chip ${cls}`, title }, el('span', { class: 'dot' }), text);
    // refreshed every second: only rebuild (and let the live region speak) when something changed
    const sig = [this.stack.join('>'), fw, this.host.fwName(), pad?.id ?? '', mp.status, mp.room ?? '', mp.peers.size, mp.error ?? ''].join('|');
    if (sig === this.topSig) return;
    this.topSig = sig;
    this.top.replaceChildren(
      el('div', { class: 'gm-brand' }, logo(), el('div', { class: 'gm-wordmark' }, 'FPV SIM', el('small', {}, 'Betaflight in the loop'))),
      this.stack.length > 1 ? el('div', { class: 'gm-crumbs' }, names[this.stack[0]], icon('chevron'), el('b', {}, names[s])) : el('span'),
      el('span', { class: 'gm-spacer' }),
      el('div', { class: 'gm-status', 'aria-live': 'polite' },
        chip(fw ? (/missing|fail|error/i.test(fw) ? 'err' : 'warn') : 'ok', fw ? 'Firmware loading' : this.host.fwName(), fw),
        chip(pad ? 'ok' : 'warn', pad ? shortPad(pad.id) : 'Keyboard', pad?.id ?? 'No controller detected: press a button on it'),
        chip(mp.connected ? 'ok' : mp.status === 'connecting' || mp.status === 'reconnecting' ? 'warn' : mp.status === 'error' ? 'err' : '', mp.connected ? `Room ${mp.room} · ${mp.peers.size + 1}` : mp.status === 'connecting' ? 'Connecting…' : mp.status === 'reconnecting' ? 'Reconnecting…' : 'Offline', mp.error || ''),
      ),
    );
  }

  private renderFoot() {
    const pad = this.nav.usingPad;
    const s = this.stack[this.stack.length - 1];
    const g = (cls: string, t: string) => el('span', { class: `gm-glyph ${cls}` }, t);
    const hint = (glyph: HTMLElement, text: string) => el('span', { class: 'gm-hint' }, glyph, text);
    const kids: HTMLElement[] = [hint(pad ? g('a', 'A') : g('key', 'Enter'), 'Select')];
    if (this.stack.length > 1 || s === 'pause') kids.push(el('button', { class: 'gm-hint gm-hint-btn', tabindex: '-1', onclick: () => this.back() }, pad ? g('b', 'B') : g('key', 'Esc'), s === 'pause' ? 'Resume' : 'Back'));
    if (this.tabs) kids.push(hint(pad ? g('key', 'LB · RB') : g('key', 'Q · E'), s === 'guide' ? 'Chapter' : s === 'leaderboard' ? 'Drone class' : s === 'share' ? 'Card' : 'Switch tab'));
    kids.push(hint(pad ? g('key', 'D-pad') : g('key', '↑↓←→'), 'Move'));
    if (pad) kids.push(hint(g('key', 'R-stick'), 'Scroll'));
    const fs = !!fsElement();
    const bug = el('a', { href: `${REPO_URL}/issues/new`, target: '_blank', rel: 'noopener' }, 'Report a bug') as HTMLAnchorElement;
    // filled in at click time: version, browser, GPU and the controller in use right now
    bug.addEventListener('click', () => { bug.href = bugReportUrl({ version: APP_VERSION, commit: APP_COMMIT, userAgent: navigator.userAgent, gpu: gpuRenderer(), controller: this.host.input.active?.id ?? '', page: location.origin + location.pathname }); });
    this.foot.replaceChildren(...kids, el('span', { class: 'gm-spacer' }),
      el('div', { class: 'gm-foot-links' },
        fsSupported() ? el('button', { class: 'gm-hint gm-hint-btn', tabindex: '-1', 'aria-pressed': String(fs), onclick: toggleFullscreen },
          pad || touchOnly() ? null : g('key', 'F11'), fs ? 'Exit fullscreen' : 'Fullscreen') : null,
        s === 'about' ? null : el('button', { class: 'gm-hint gm-hint-btn gm-link', tabindex: '-1', 'data-key': 'about', onclick: () => this.go('about') }, 'About'),
        bug,
        el('a', { class: 'gm-wide', href: 'https://betaflight.com/docs/wiki', target: '_blank', rel: 'noopener' }, 'Betaflight docs'),
        el('span', { class: 'gm-version', title: APP_COMMIT ? `Commit ${APP_COMMIT}` : 'Development build' }, versionLabel())));
  }

  // -------------------------------------------------------------------------------------------
  // Title & pause
  private item(o: { icon: IconName; title: string; sub: string; onClick: () => void; primary?: boolean; disabled?: boolean; autofocus?: boolean }) {
    return el('button', { class: `gm-item${o.primary ? ' primary' : ''}`, onclick: o.onClick, disabled: o.disabled, 'data-autofocus': o.autofocus || undefined },
      el('span', { class: 'ico' }, icon(o.icon)),
      el('span', {}, el('span', { class: 't' }, o.title), el('span', { class: 's' }, o.sub)),
      icon('chevron', 'chev'));
  }

  /** Visible back button at the top of every sub-screen (B / Esc do the same). */
  private backBar(): HTMLElement {
    const prev = this.stack[this.stack.length - 2] ?? 'title';
    return el('button', { class: 'gm-btn ghost gm-back', 'data-key': 'back', onclick: () => this.back(), 'aria-label': `Back to ${SCREEN_NAMES[prev]}` },
      icon('back'), `Back to ${SCREEN_NAMES[prev].toLowerCase()}`);
  }

  /** Phone / tablet without a controller: the sim can't really be flown. Say so before flying. */
  private needsController() { return touchOnly() && !this.host.input.active; }
  private confirmFly(): Promise<boolean> {
    if (!this.needsController()) return Promise.resolve(true);
    return confirmDialog({
      title: 'No controller connected',
      body: 'FPV Sim is flown with a game controller or an RC radio on a desktop or laptop. On a phone or tablet, pair a Bluetooth gamepad first and press a button on it. Touch controls are not supported.',
      ok: 'Fly anyway', cancel: 'Not now',
    });
  }

  /** Fly now on the easiest quad (65 mm tiny whoop), in the given mode. */
  private quickFly(mode: GameMode = 'free') {
    void this.confirmFly().then((ok) => {
      if (!ok) return;
      if (!sameSpec(this.host.spec(), EASY_SPEC)) { keepMine(this.host.spec()); this.host.applySpec(structuredClone(EASY_SPEC)); }
      this.host.startFlight(mode);
      this.inFlight = true;
      this.close();
    });
  }

  private flightSchool(): HTMLElement {
    return this.lazy((m) => m.flightSchoolScreen({
      backBar: () => this.backBar(),
      openController: () => this.openSettings('controller'),
      input: this.host.input,
      start: async (lesson) => { if (await this.confirmFly()) await this.host.startFlightLesson(lesson); },
    }), () => import('./flightSchool'), 'Flight school');
  }

  private weekly(): HTMLElement {
    return this.lazy(([m, trials]) => m.weeklyScreen({
      backBar: () => this.backBar(),
      start: async (event, stillOpen) => {
        const screen = this.screenEl;
        if (await this.confirmFly()) await this.host.startWeekly(event, () => this.isOpen && this.screenEl === screen && stillOpen());
      },
      watch: (get, label) => void this.watch(get, label),
      trials,
      initials: () => defaultInitials(this.host.board.initials, loadPilot().name),
    }), () => Promise.all([import('./weekly'), this.host.loadTrials()]), 'Weekly time trials');
  }

  private freestyleScore(): HTMLElement {
    return this.lazy((m) => m.freestyleScore(this.backBar(), this.host.freestyleResult(), () => {
      this.host.mp.leave();
      history.replaceState(null, '', location.pathname);
      this.host.startFlight('freestyle');
      this.resume();
    }), () => import('./freestyleScore'), 'Freestyle scorecard');
  }

  private titleScreen(paused: boolean): HTMLElement {
    const mp = this.host.mp, last = paused ? this.host.lastLap() : null;
    const freestyle = paused ? this.host.freestyleResult() : null;
    const items: HTMLElement[] = paused
      ? [
        this.item({ icon: 'play', title: 'Resume', sub: mp.spectating ? 'Back to the live pilot view' : 'Back to the quad', primary: true, autofocus: true, onClick: () => this.close() }),
        ...(freestyle ? [this.item({ icon: 'zap', title: 'Freestyle scorecard', sub: `${freestyle.points} points in your last run`, onClick: () => this.go('freestyleScore') })] : []),
        ...(this.host.editorBack?.() ? [this.item({ icon: 'wrench', title: 'Back to editor', sub: 'The map builder, where the quad is now', onClick: () => this.host.editorBack?.()?.() })] : []),
        ...(this.host.board.pending ? [this.item({ icon: 'trophy', title: 'Post your lap', sub: `New personal best ${formatLap(this.host.board.pending.lapMs)}: add your initials to the leaderboard`, onClick: () => this.openInitials() })] : []),
        ...(last ? [this.item({ icon: 'video', title: 'Replay last lap', sub: `${formatLap(last.lapMs)}: watch it in FPV, chase, line of sight or orbit`, onClick: () => this.watch(() => last.replay.then((b) => b ?? { error: 'That lap couldn’t be recorded (the simulator was paused or stalled during it).' }), { source: 'last', comparison: last.comparison }) })] : []),
        ...this.racePauseItems(last),
        ...(this.host.shots.last ? [this.item({ icon: 'share', title: 'Share your lap', sub: `Personal best ${formatLap(this.host.shots.last.lapMs)} as a card for your Instagram Story`, onClick: () => this.openShare(this.host.shots.last!) })] : []),
        ...(!mp.spectating && !(mp.myHeatRacer && mp.heatPhase() === 'countdown') ? [this.item({ icon: 'rotate', title: 'Respawn', sub: 'Repaired quad, fresh battery, back on the pad', onClick: () => { this.host.startFlight(this.activeMode, true); this.close(); } })] : []),
        this.item({ icon: 'trophy', title: 'Leaderboard', sub: 'Fastest laps worldwide, by track and drone', onClick: () => this.go('leaderboard') }),
        this.item({ icon: 'flag', title: 'Weekly time trials', sub: 'Fly this week’s course and compare results', onClick: () => this.go('weekly') }),
        this.item({ icon: 'target', title: 'Flight school', sub: 'Controller setup, hover, turns, and your first lap', onClick: () => this.go('flightSchool') }),
        this.item({ icon: 'settings', title: 'Settings', sub: 'Betaflight, controller, drone, simulation', onClick: () => this.go('settings') }),
        this.item({ icon: 'book', title: 'Betaflight quick start', sub: 'Arming, modes, rates, PIDs, OSD', onClick: () => this.go('guide') }),
        ...(this.host.buildScreen && !this.host.editorBack?.() ? [this.item({ icon: 'wrench', title: 'Build', sub: 'Map builder: drafts, templates, your maps', onClick: () => this.go('build') })] : []),
        ...(mp.room && mp.status !== 'idle' ? [this.item({ icon: 'logout', title: 'Leave room', sub: mp.connected ? `Room ${mp.room}, ${mp.peers.size + 1} pilot(s)` : `Room ${mp.room}: ${{ error: 'disconnected', reconnecting: 'reconnecting…', connecting: 'joining…' }[mp.status as string] ?? ''}`, onClick: () => { mp.leave(); history.replaceState(null, '', location.pathname); this.render(); } })] : []),
        this.item({ icon: 'home', title: 'Main menu', sub: 'New game, server browser', onClick: () => { this.stack = ['title']; this.render(); } }),
      ]
      : [
        this.item({ icon: 'play', title: this.inFlight ? 'Continue' : 'Quick fly', sub: this.inFlight ? 'Back to the quad' : `Tiny whoop, the easiest quad to fly · ${MAP_LIST[this.host.sim().mapId]?.name.split(' — ')[0] ?? 'Map'}`, primary: true, autofocus: true, onClick: () => (this.inFlight ? this.close() : this.quickFly()) }),
        this.item({ icon: 'target', title: 'Flight school', sub: 'Controller setup, hover, turns, and your first lap', onClick: () => this.go('flightSchool') }),
        this.item({ icon: 'plus', title: 'New game', sub: 'Local flight or multiplayer: map, drone and mode', onClick: () => this.go('new') }),
        this.item({ icon: 'server', title: 'Server browser', sub: 'Join a public room and fly with others', onClick: () => this.go('browser') }),
        ...(this.host.buildScreen ? [this.item({ icon: 'wrench', title: 'Build', sub: 'Map builder: race courses, freestyle spots, research ranges', onClick: () => this.go('build') })] : []),
        this.item({ icon: 'trophy', title: 'Leaderboard', sub: 'Fastest laps worldwide, by track and drone', onClick: () => this.go('leaderboard') }),
        this.item({ icon: 'flag', title: 'Weekly time trials', sub: 'Fly this week’s course and compare results', onClick: () => this.go('weekly') }),
        this.item({ icon: 'drone', title: 'Garage', sub: 'Save and switch between builds and tunes', onClick: () => this.openSettings('garage') }),
        this.item({ icon: 'settings', title: 'Settings', sub: 'Betaflight, controller, drone, simulation', onClick: () => this.go('settings') }),
        this.item({ icon: 'book', title: 'Betaflight quick start', sub: `${guideDone().size}/${GUIDE_CHAPTERS.length} chapters done`, onClick: () => this.go('guide') }),
      ];
    const b = this.host.build(), info = b.info;
    const pilot = loadPilot();
    const tip = el('p', {}, TIPS[this.tipIdx % TIPS.length]);
    if (!reduced()) this.timers.push(window.setInterval(() => { this.tipIdx++; tip.textContent = TIPS[this.tipIdx % TIPS.length]; }, 8000));
    const touch = this.needsController();
    return el('div', { class: 'gm-title' },
      el('div', {},
        paused ? el('h1', { class: 'gm-hero' }, 'PAUSED') : el('h1', { class: 'gm-hero' }, 'FPV SIM'),
        el('p', { class: 'gm-tagline' }, paused ? 'Disarmed · physics frozen' : 'Real Betaflight · real physics · real latency'),
        paused ? this.roomActivityView() : this.roomCardView(),
        // phones / tablets: up front, before the pilot taps Quick fly
        touch ? el('div', { class: 'gm-callout warn gm-touch', role: 'note' }, icon('alert'),
          el('p', {}, el('b', {}, 'Desktop + controller needed'), ' (or pair a Bluetooth gamepad and press a button on it). FPV Sim has no touch controls.')) : null,
        el('nav', { class: 'gm-mainnav gm-stagger', 'aria-label': 'Main' }, ...items)),
      el('aside', { class: 'gm-side gm-stagger' },
        el('div', { class: 'gm-card gm-pilot' },
          el('h3', {}, 'Pilot'),
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '12px' } },
            el('span', { style: { width: '14px', height: '14px', borderRadius: '50%', background: pilot.color, boxShadow: `0 0 12px ${pilot.color}` } }),
            el('b', { style: { fontSize: '18px' } }, pilot.name)),
          el('dl', { class: 'gm-kv' },
            el('dt', {}, 'Drone'), el('dd', {}, b.spec.name),
            el('dt', {}, 'Weight (AUW)'), el('dd', {}, `${info.auwG.toFixed(0)} g`),
            el('dt', {}, 'Thrust / weight'), el('dd', {}, `${info.thrustToWeight.toFixed(1)} : 1`),
            el('dt', {}, 'Hover throttle'), el('dd', {}, `${(info.hoverThrottle * 100).toFixed(0)} %`),
            el('dt', {}, 'Flight time'), el('dd', {}, `≈ ${info.flightTimeMixedMin.toFixed(1)} min`),
            el('dt', {}, 'Video'), el('dd', {}, info.components.video.name))),
        this.host.input.active || touch ? null : el('div', { class: 'gm-card gm-tip gm-nopad' }, el('h3', {}, 'No controller yet'),
          el('p', {}, 'Plug in or pair a controller and press any button on it: browsers only reveal a gamepad after its first input.'),
          el('p', { class: 'gm-keys' }, 'Keyboard fallback: ', el('kbd', {}, 'W'), el('kbd', {}, 'S'), ' throttle · ', el('kbd', {}, 'A'), el('kbd', {}, 'D'), ' yaw · arrow keys pitch / roll · ', el('kbd', {}, 'Space'), ' arm'),
          el('button', { class: 'gm-btn', onclick: () => this.openSettings('controller') }, icon('gamepad'), 'Controller setup')),
        el('div', { class: 'gm-card gm-tip' }, el('h3', {}, 'Tip'), tip)),
    );
  }

  /** Map builder: its drafts and templates (src/editor/session.ts, loaded with the editor). */
  private buildScreen(): HTMLElement {
    return el('div', {}, this.backBar(), el('h1', { class: 'gm-h1' }, 'Map builder'), this.host.buildScreen?.() ?? null);
  }

  // -------------------------------------------------------------------------------------------
  // New game
  private saveNg() { save(NG_KEY, { mode: this.ng.mode, preset: this.ng.preset }); }

  private tabsBar<T extends string>(ids: { id: T; label: string; icon: IconName }[], cur: T, pick: (id: T) => void): HTMLElement {
    const i = ids.findIndex((x) => x.id === cur);
    this.tabs = { count: ids.length, go: (d) => pick(ids[(i + d + ids.length) % ids.length].id) };
    return el('div', { class: 'gm-tabs', role: 'tablist' },
      ...ids.map((t) => el('button', { class: 'gm-tab', role: 'tab', 'data-key': `tab-${t.id}`, 'aria-selected': String(t.id === cur), onclick: () => pick(t.id) }, icon(t.icon), t.label)));
  }

  private ngTab: 'local' | 'multi' = 'local';

  /** LB / RB switched tabs: put focus on the newly selected tab so the pilot can see where they are. */
  private refocusTab() {
    requestAnimationFrame(() => { const t = this.screenEl?.querySelector<HTMLElement>('.gm-tab[aria-selected="true"]'); if (t && this.nav.usingPad) focusEl(t); });
  }

  private newGame(): HTMLElement {
    const rerender = () => this.render(true);
    const bar = this.tabsBar([{ id: 'local', label: 'Local', icon: 'drone' }, { id: 'multi', label: 'Multiplayer', icon: 'users' }], this.ngTab, (t) => { this.ngTab = t; rerender(); this.refocusTab(); });
    return el('div', {},
      this.backBar(), el('h1', { class: 'gm-h1' }, 'New game'),
      el('p', { class: 'gm-lead' }, this.ngTab === 'local' ? 'Fly solo. Pick a mode, a map and a drone.' : 'Host a room for friends or join one by code. Everyone flies their own quad on their own Betaflight, on a shared map.'),
      bar,
      this.ngTab === 'local' ? this.localBody(rerender) : this.multiBody(rerender));
  }

  /** Map picker (a radio group). In race mode, maps without gates can't be picked. */
  private mapTiles(onPick: () => void): HTMLElement {
    const race = this.ngTab === 'local' && this.ng.mode === 'race';
    // user maps (published by players, not reviewed) never sit among the official tiles: their own block below
    const user = userMapsBlock({
      selected: this.ng.map,
      onPick: (id) => { this.ng.map = id; onPick(); },
      onLaunch: this.ngTab === 'local' ? async ({ mapId, courseId, mode }) => {
        if (await this.confirmFly()) this.launchLocal(mode, mapId, courseId);
      } : undefined,
    });
    return el('div', {}, el('div', { class: 'gm-grid gm-stagger', role: 'radiogroup', 'aria-label': 'Map' }, ...Object.entries(MAP_LIST).filter(([id]) => !isUserMapId(id)).map(([id, m]) => {
      const gates = mapHasGates(id);
      const blocked = race && gates !== true;
      if (race && gates === undefined) void probeGates(id).then(() => { if (this.stack[this.stack.length - 1] === 'new') this.render(true); });
      return el('button', { class: 'gm-tile', role: 'radio', 'data-key': `map-${id}`, 'aria-checked': String(this.ng.map === id), disabled: blocked, onclick: () => { this.ng.map = id; onPick(); } },
        el('div', { class: 'art' }, mapArt(id)),
        el('span', { class: 'tt' }, m.name.split(' — ')[0]),
        el('span', { class: 'ts' }, m.name.split(' — ')[1] ?? (m.community ? `by ${m.community.author}` : '')),
        el('span', { class: 'stats' }, ...(blocked ? [el('span', { class: 'gm-badge' }, gates === undefined ? 'Checking for gates…' : 'No race gates')] : mapBadges(id))));
    })), user);
  }

  /** Preselect a map in New game (a user map opened from a link). */
  pickMap(id: string) { this.ng.map = id; if (this.stack[this.stack.length - 1] === 'new') this.render(true); }

  private droneTiles(onPick: () => void): HTMLElement {
    const cur = this.host.spec(), mine = loadMine();
    const opts: { idx: number; spec: DroneSpec; label: string }[] = [
      { idx: -1, spec: cur, label: 'Your current build' },
      ...(mine && !sameSpec(mine, cur) && !isPreset(mine) ? [{ idx: -2, spec: mine, label: 'Your custom build' }] : []),
      ...PRESETS.map((p, i) => ({ idx: i, spec: p, label: i === EASY_IDX ? 'Easiest · beginner' : p.name.startsWith('Beginner') ? 'Beginner friendly' : 'Preset' })),
    ];
    const badges = (st: DroneStats) => [
      el('span', { class: 'gm-badge' }, `${st.auwG.toFixed(0)} g`),
      el('span', { class: 'gm-badge rose' }, `T/W ${st.tw.toFixed(1)}`),
      el('span', { class: 'gm-badge green' }, `${st.minutes.toFixed(1)} min`)];
    return el('div', { class: 'gm-grid gm-stagger', role: 'radiogroup', 'aria-label': 'Drone' }, ...opts.map((o) => {
      // current build is already derived; presets come from the stats worker (cached after first time)
      const info = o.idx === -1 ? this.host.build().info : null;
      const known: DroneStats | null = info ? { auwG: info.auwG, tw: info.thrustToWeight, minutes: info.flightTimeMixedMin } : cachedStats(o.spec);
      const stats = el('span', { class: 'stats' }, ...(known ? badges(known) : [el('span', { class: 'gm-badge gm-badge-wait' }, 'measuring…')]));
      if (!known) void droneStats(o.spec).then((st) => { if (st) stats.replaceChildren(...badges(st)); else stats.replaceChildren(); });
      return el('button', { class: 'gm-tile', role: 'radio', 'data-key': `drone-${o.idx}`, 'aria-checked': String(this.ng.preset === o.idx), onclick: () => { this.ng.preset = o.idx; this.saveNg(); onPick(); } },
        el('span', { class: 'ts' }, o.label),
        el('span', { class: 'tt' }, o.spec.name.replace(/^Beginner: /, '')),
        stats);
    }));
  }

  /** Spec for the New Game drone choice (-1 current, -2 the pilot's saved custom build, else a preset). */
  private chosenSpec(): DroneSpec { return this.ng.preset === -2 ? loadMine() ?? this.host.spec() : this.ng.preset >= 0 ? PRESETS[this.ng.preset] ?? this.host.spec() : this.host.spec(); }

  private applyChoices(courseId?: string) {
    if (this.ng.preset !== -1) {
      const next = this.chosenSpec();
      if (!sameSpec(next, this.host.spec())) { keepMine(this.host.spec()); this.host.applySpec(structuredClone(next)); }
    }
    if (courseId !== undefined || this.ng.map !== this.host.sim().mapId) {
      this.host.applySim({ ...this.host.sim(), mapId: this.ng.map, courseId: courseId ?? '', spawnId: '' });
    }
    this.ng.preset = -1; this.saveNg(); // now the current build
  }

  private launchLocal(mode: GameMode, mapId: string, courseId?: string) {
    this.host.mp.leave();
    history.replaceState(null, '', location.pathname);
    this.ng.map = mapId;
    this.ng.mode = mode;
    this.applyChoices(courseId);
    this.host.startFlight(mode);
    this.resume();
  }

  private summary(cta: HTMLElement, extra?: HTMLElement): HTMLElement {
    const mode = MODES.find((m) => m.id === this.ng.mode)!;
    const spec = this.chosenSpec();
    return el('div', { class: 'gm-card gm-sticky' },
      el('h3', {}, 'Ready to fly'),
      el('dl', { class: 'gm-kv', style: { marginBottom: '16px' } },
        el('dt', {}, 'Mode'), el('dd', {}, mode.title),
        el('dt', {}, 'Map'), el('dd', {}, MAP_LIST[this.ng.map]?.name.split(' — ')[0] ?? this.ng.map),
        el('dt', {}, 'Drone'), el('dd', {}, spec.name)),
      extra ?? null,
      cta);
  }

  private localBody(rerender: () => void): HTMLElement {
    // race needs gates: a gateless map (or one still being checked) switches to the stadium
    if (this.ng.mode === 'race' && mapHasGates(this.ng.map) === false) this.ng.map = firstGatedMap();
    const raceMap = async () => { if (this.ng.mode === 'race' && !(await probeGates(this.ng.map))) this.ng.map = firstGatedMap(); };
    const launchStatus = el('p', { class: 'gm-room-sub', role: 'status', hidden: true });
    const launch = el('button', { class: 'gm-btn cta', style: { width: '100%' }, onclick: () => {
      void this.confirmFly().then(async (ok) => {
        if (!ok) return;
        await raceMap();
        const { mode, map } = this.ng;
        let courseId = mode === 'race' && this.host.sim().courseId === FREESTYLE_COURSE ? '' : undefined;
        if (mode === 'freestyle') {
          launch.disabled = true;
          try {
            await preloadMap(map);
            courseId = MAPS[map]().courses?.some((course) => course.id === FREESTYLE_COURSE) ? FREESTYLE_COURSE : '';
          } catch {
            launchStatus.textContent = 'This map could not load. Try again or select another map.';
            launchStatus.hidden = false;
            return;
          } finally { launch.disabled = false; }
        }
        if (this.openState && launch.isConnected && this.ng.mode === mode && this.ng.map === map) this.launchLocal(mode, map, courseId);
      });
    } }, icon('play'), 'LAUNCH');
    return el('div', { class: 'gm-two' },
      el('div', {},
        el('h2', { class: 'gm-section-title' }, '1 · Mode'),
        el('div', { class: 'gm-grid big gm-stagger', role: 'radiogroup', 'aria-label': 'Mode' }, ...MODES.map((m, i) =>
          el('button', { class: 'gm-tile', role: 'radio', 'data-key': `mode-${m.id}`, 'aria-checked': String(this.ng.mode === m.id), 'data-autofocus': i === 0 || undefined, onclick: () => {
            this.ng.mode = m.id; this.saveNg();
            if (m.id === 'race' && mapHasGates(this.ng.map) === false) this.ng.map = firstGatedMap();
            rerender();
            if (m.id === 'race' && mapHasGates(this.ng.map) === undefined) void raceMap().then(() => { if (this.stack[this.stack.length - 1] === 'new') rerender(); });
          } },
            el('span', { class: 'mico' }, icon(m.icon)),
            el('span', { class: 'tt' }, m.title), el('span', { class: 'ts' }, m.sub)))),
        el('h2', { class: 'gm-section-title' }, '2 · Map'),
        this.mapTiles(rerender),
        el('h2', { class: 'gm-section-title' }, '3 · Drone'),
        this.droneTiles(rerender),
        el('p', { class: 'gm-lead', style: { marginTop: '14px' } }, 'Want to change every component? Settings → Drone builder has frames, motors, props, batteries and video systems, with sliders for every number.')),
      el('div', {}, this.summary(launch, launchStatus)));
  }

  // -------------------------------------------------------------------------------------------
  // Multiplayer joins: Host, Join by code and the server browser wait in the menu for the room's
  // welcome ("Joining…", failures inline with Retry); the menu closes into flight only once in.
  private pending: { from: JoinFrom; code: string; room?: { name: string; public: boolean }; role?: RoomRole } | null = null;
  private joinViews: { from: JoinFrom; box: HTMLElement; btn?: HTMLButtonElement; label?: HTMLElement; idle?: string }[] = [];
  private roomCardDraw: (() => void) | null = null;

  private startJoin(from: JoinFrom, code: string, room?: { name: string; public: boolean }, role?: RoomRole) {
    this.pending = { from, code, room, role };
    this.host.joinRoom(code, room, role);
    this.drawJoin();
  }

  private cancelJoin() {
    this.pending = null;
    this.host.mp.leave(); history.replaceState(null, '', location.pathname);
    this.drawJoin();
  }

  private onMp() {
    const mp = this.host.mp, p = this.pending;
    // menu closed meanwhile (e.g. Quick fly) or another join replaced this one: forget it
    if (p && (!this.openState || mp.room !== p.code)) this.pending = null;
    else if (p && mp.connected) { this.pending = null; this.host.startFlight('free'); this.inFlight = true; this.close(); return; }
    this.drawJoin();
    this.roomCardDraw?.();
  }

  /** A status slot for one join source (+ its button, which shows "Joining…" while it waits). */
  private joinView(from: JoinFrom, btn?: HTMLButtonElement, label?: HTMLElement): HTMLElement {
    const box = el('div', { role: 'status', 'aria-live': 'polite' });
    this.joinViews.push({ from, box, btn, label, idle: label?.textContent ?? '' });
    return box;
  }

  private drawJoin() {
    const mp = this.host.mp, p = this.pending;
    this.joinViews = this.joinViews.filter((v) => v.box.isConnected); // views of screens since left
    const busy = !!p && mp.status === 'connecting';
    for (const v of this.joinViews) {
      const mine = !!p && p.from === v.from;
      if (v.btn) { v.btn.disabled = busy; v.btn.setAttribute('aria-busy', String(busy && mine)); }
      if (v.label) v.label.textContent = busy && mine ? 'Joining…' : v.idle!;
      if (!mine || !p) { v.box.replaceChildren(); continue; }
      const cancel = el('button', { class: 'gm-btn ghost', onclick: () => this.cancelJoin() }, 'Cancel');
      if (busy) v.box.replaceChildren(el('p', { class: 'gm-room-sub', style: { margin: '10px 0 0' } }, `Joining room ${p.code}…`, ' ', cancel));
      else if (mp.status === 'error') {
        v.box.replaceChildren(el('div', { class: 'gm-callout warn', style: { margin: '12px 0 0' } }, icon('alert'),
          el('div', {}, el('p', {}, mp.error || 'Could not join the room.'),
            el('div', { class: 'gm-actions', style: { marginTop: '10px' } },
              el('button', { class: 'gm-btn primary', 'data-key': `retry-${v.from}`, onclick: () => this.startJoin(p.from, p.code, p.room, p.role) }, icon('refresh'), 'Retry'), cancel))));
      } else v.box.replaceChildren();
    }
  }

  private roomActivityView(): HTMLElement {
    const box = el('div');
    if (!this.host.mp.active) return box;
    void import('./roomActivity').then(({ roomActivity }) => {
      if (!box.isConnected || !this.openState) return;
      box.append(roomActivity(this.host.mp, {
        loadedMap: this.host.mapForReadyCheck,
        hasGates: probeGates,
        resume: () => { if (!this.inFlight) this.host.startFlight('free'); this.resume(); },
      }));
    }, () => { if (box.isConnected) box.textContent = 'Room race controls could not load.'; });
    return box;
  }

  /** Title screen while in (or joining) a room, e.g. opened from an invite link: Fly / Leave. */
  private roomCardView(): HTMLElement {
    const mp = this.host.mp;
    const title = el('h3', {}), sub = el('p', { class: 'gm-room-sub', style: { margin: '0 0 12px' } });
    const flyLabel = el('span', {}, 'Fly');
    const fly = el('button', { class: 'gm-btn cta', 'data-key': 'room-fly', onclick: () => { if (!this.inFlight) this.host.startFlight('free'); this.resume(); } }, icon('play'), flyLabel);
    const retry = el('button', { class: 'gm-btn primary', 'data-key': 'room-retry', onclick: () => mp.retry() }, icon('refresh'), 'Retry') as HTMLButtonElement;
    const leave = el('button', { class: 'gm-btn ghost', 'data-key': 'room-leave', onclick: () => { mp.leave(); history.replaceState(null, '', location.pathname); } }, icon('logout'), 'Leave');
    const card = el('div', { class: 'gm-card', style: { margin: '0 0 18px', maxWidth: '520px' } },
      title, sub, el('div', { class: 'gm-actions' }, fly, retry, leave), this.roomActivityView());
    // (style.display, not the hidden attribute: .gm-card / .gm-btn set their own display)
    const show = (e: HTMLElement, on: boolean) => { e.style.display = on ? '' : 'none'; };
    const draw = () => {
      const on = !!mp.room && mp.status !== 'idle';
      show(card, on);
      if (!on) return;
      const s = mp.status;
      const pilots = mp.spectatorPilots.length + Number(!mp.spectating);
      const spectators = mp.peers.size + 1 - pilots;
      title.textContent = s === 'connected' ? `In room ${mp.room}` : s === 'error' ? `Couldn’t join room ${mp.room}` : s === 'reconnecting' ? `Reconnecting to room ${mp.room}…` : `Joining room ${mp.room}…`;
      sub.textContent = s === 'connected'
        ? [`${pilots} pilot${pilots === 1 ? '' : 's'}`, spectators ? `${spectators} watching` : '', mp.latencyMs ? `ping ${Math.round(mp.latencyMs)} ms` : '', ...mp.versionNotes()].filter(Boolean).join(' · ')
        : s === 'connecting' ? 'Connecting to the room server…' : mp.error;
      fly.disabled = s !== 'connected';
      flyLabel.textContent = mp.spectating ? 'Watch' : 'Fly';
      show(retry, s === 'error');
    };
    draw();
    this.roomCardDraw = () => { if (card.isConnected) draw(); };
    this.timers.push(window.setInterval(this.roomCardDraw, 1000)); // ping readout
    return card;
  }

  private multiBody(rerender: () => void): HTMLElement {
    const mp = this.host.mp, pilot = loadPilot();
    const nameIn = el('input', { class: 'gm-input', value: pilot.name, maxlength: 20, 'aria-label': 'Pilot name', oninput: () => { pilot.name = nameIn.value.trim() || 'Pilot'; savePilot(pilot); } }) as HTMLInputElement;
    const colorIn = el('input', { type: 'color', value: pilot.color, 'aria-label': 'Quad colour', oninput: () => { pilot.color = colorIn.value; savePilot(pilot); } }) as HTMLInputElement;
    const roomIn = el('input', { class: 'gm-input', value: `${pilot.name}'s room`, maxlength: 32, 'aria-label': 'Room name' }) as HTMLInputElement;
    // unlisted unless the host opts in: a public room shows the host's callsign to everyone
    const pub = el('input', { type: 'checkbox', checked: false, role: 'switch', 'aria-label': 'List publicly (shows your callsign)' }) as HTMLInputElement;
    const codeIn = el('input', { class: 'gm-input code', placeholder: 'CODE', maxlength: 8, 'aria-label': 'Room code', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    const joinRole = el('select', { class: 'gm-input', 'aria-label': 'Room role' },
      el('option', { value: 'pilot' }, 'Pilot'), el('option', { value: 'spectator' }, 'Spectator'));
    const msg = el('p', { class: 'gm-room-sub', role: 'status' });
    const hostLabel = el('span', {}, 'HOST ROOM'), joinLabel = el('span', {}, 'Join');
    const host = el('button', { class: 'gm-btn cta', style: { width: '100%' }, 'data-autofocus': true, onclick: () => {
      this.applyChoices();
      this.startJoin('host', randomRoomCode(), { name: roomIn.value.trim() || `${pilot.name}'s room`, public: pub.checked });
    } }, icon('users'), hostLabel) as HTMLButtonElement;
    const join = el('button', { class: 'gm-btn primary', onclick: () => {
      const c = codeIn.value.trim().toUpperCase();
      if (!/^[A-Z0-9]{4,8}$/.test(c)) { msg.textContent = 'Room codes are 4–8 letters or digits.'; codeIn.focus(); return; }
      msg.textContent = '';
      const role = joinRole.value === 'spectator' ? 'spectator' : 'pilot';
      if (role === 'pilot' && this.ng.preset !== -1) this.applyChoices();
      this.startJoin('code', c, undefined, role);
    } }, icon('logout'), joinLabel) as HTMLButtonElement;
    codeIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') join.click(); });
    const joinStatus = this.joinView('code', join, joinLabel), hostStatus = this.joinView('host', host, hostLabel);
    queueMicrotask(() => this.drawJoin()); // a join still waiting shows again after a re-render
    return el('div', { class: 'gm-two' },
      el('div', {},
        el('h2', { class: 'gm-section-title' }, 'Pilot'),
        el('div', { class: 'gm-card' },
          el('div', { style: { display: 'grid', gridTemplateColumns: '1fr auto', gap: '12px', alignItems: 'end' } },
            el('label', { class: 'gm-field', style: { margin: '0' } }, el('span', {}, 'Callsign'), nameIn),
            el('label', { class: 'gm-field', style: { margin: '0' } }, el('span', {}, 'Colour'), colorIn))),
        el('h2', { class: 'gm-section-title' }, 'Join by code'),
        el('div', { class: 'gm-card' },
          el('label', { class: 'gm-field' }, el('span', {}, 'Join as'), joinRole),
          el('div', { style: { display: 'flex', gap: '12px' } }, codeIn, join), msg, joinStatus,
          el('p', { class: 'gm-room-sub', style: { margin: '10px 0 0' } }, 'Or open an invite link: it joins the room automatically.')),
        el('h2', { class: 'gm-section-title' }, 'Room map'),
        this.mapTiles(rerender),
        el('h2', { class: 'gm-section-title' }, 'Your drone'),
        this.droneTiles(rerender)),
      el('div', {}, this.summary(el('div', {}, host, hostStatus), el('div', {},
        el('label', { class: 'gm-field' }, el('span', {}, 'Room name'), roomIn),
        el('label', { class: 'gm-switch', style: { marginBottom: '14px' } }, pub, el('span', {}, 'List publicly (shows your callsign)')),
        mp.connected ? el('p', { class: 'gm-room-sub' }, `You are in room ${mp.room}. Hosting a new room leaves it.`) : null,
        // a map from disk (or an editor draft) stays on this computer; a published user map can be shared
        isLocalMapId(this.ng.map) ? el('p', { class: 'gm-room-sub' }, 'This map is loaded from your disk, so the room can’t get it: pilots stay on their own maps. Publish it (unlisted is fine) to share it in a room.')
          : isUserMapId(this.ng.map) ? el('p', { class: 'gm-room-sub' }, 'A user map: each pilot is asked before it loads.') : null)),
      el('button', { class: 'gm-btn ghost', style: { width: '100%', marginTop: '12px' }, onclick: () => this.go('browser') }, icon('server'), 'Browse public rooms'), this.roomActivityView()));
  }

  // -------------------------------------------------------------------------------------------
  // Server browser
  private filters = { q: '', map: '', hideFull: false };
  private rooms: { list: RoomListing[]; latency: number; error: string | null; loading: boolean; at: number } = { list: [], latency: 0, error: null, loading: false, at: 0 };

  private browser(): HTMLElement {
    const tbody = el('tbody');
    const meta = el('span', { class: 'gm-chip' }, el('span', { class: 'dot' }), '…');
    const empty = el('div');
    const refreshBtn = el('button', { class: 'gm-btn', onclick: () => void load() }, icon('refresh'), 'Refresh') as HTMLButtonElement;
    const draw = () => {
      const r = this.rooms, f = this.filters;
      meta.className = `gm-chip ${r.error ? 'err' : r.loading ? 'warn' : 'ok'}`;
      meta.lastChild!.textContent = r.loading ? 'Refreshing…' : r.error ? 'Server unreachable' : `${r.list.length} room${r.list.length === 1 ? '' : 's'} · ${Math.round(r.latency)} ms`;
      refreshBtn.disabled = r.loading;
      if (r.loading && !r.list.length) {
        tbody.replaceChildren(...[0, 1, 2].map(() => el('tr', { class: 'gm-row gm-skel' }, ...[0, 1, 2, 3, 4].map(() => el('td', {}, el('span', {}, '.'))))));
        empty.replaceChildren();
        return;
      }
      const q = f.q.toLowerCase();
      const rows = r.list.filter((x) => (!q || x.name.toLowerCase().includes(q) || x.host.toLowerCase().includes(q) || x.code.toLowerCase().includes(q)) && (!f.map || x.map === f.map) && (!f.hideFull || x.players < x.max));
      tbody.replaceChildren(...rows.map((x) => {
        const full = x.players >= x.max;
        const joinIt = () => { if (full || (this.pending && this.host.mp.status === 'connecting')) return; this.startJoin('browser', x.code); };
        const watch = el('button', { class: 'gm-btn ghost', 'aria-label': `Watch ${x.name}`, onclick: (e: MouseEvent) => {
          e.stopPropagation();
          if (!this.pending || this.host.mp.status !== 'connecting') this.startJoin('browser', x.code, undefined, 'spectator');
        } }, 'Watch');
        const tr = el('tr', { class: 'gm-row', onclick: joinIt },
          el('td', {}, el('div', { class: 'gm-room-name' }, x.name), el('div', { class: 'gm-room-sub' }, `hosted by ${x.host}`)),
          el('td', {}, x.map ? MAP_LIST[x.map]?.name.split(' — ')[0] ?? x.map : '—'),
          el('td', {}, el('span', { class: 'gm-cap' }, el('span', { class: 'gm-capbar' }, el('i', { style: { width: `${(100 * x.players) / x.max}%` } })), `${x.players}/${x.max}`)),
          el('td', {}, el('code', { style: { letterSpacing: '.15em' } }, x.code)),
          el('td', {}, el('div', { class: 'gm-actions' },
            full ? el('span', { class: 'gm-badge rose' }, 'FULL') : el('button', { class: 'gm-btn primary', 'aria-label': `Join ${x.name}` }, 'Join'), watch)));
        return tr;
      }));
      if (r.error) empty.replaceChildren(el('div', { class: 'gm-empty' }, icon('wifiOff'), el('h4', {}, 'Can’t reach the room server'), el('p', {}, r.error), el('p', {}, 'You can still join with a code, or host a room under New game → Multiplayer.')));
      else if (!rows.length) empty.replaceChildren(el('div', { class: 'gm-empty' }, icon('globe'), el('h4', {}, r.list.length ? 'No rooms match your filters' : 'No public rooms right now'),
        el('p', {}, r.list.length ? 'Clear the search or show full rooms.' : 'Be the first: host a public room and it shows up here for everyone.'),
        el('div', { class: 'gm-actions', style: { justifyContent: 'center', marginTop: '12px' } }, el('button', { class: 'gm-btn primary', onclick: () => { this.ngTab = 'multi'; this.stack[this.stack.length - 1] = 'new'; this.render(); } }, icon('plus'), 'Host a room'))));
      else empty.replaceChildren();
    };
    const load = async () => {
      if (this.rooms.loading) return;
      this.rooms.loading = true; draw();
      const r = await fetchRooms();
      this.rooms = { list: r.rooms, latency: r.latencyMs, error: r.error, loading: false, at: Date.now() };
      if (this.screenEl?.contains(tbody)) draw();
    };
    const search = el('input', { class: 'gm-input', placeholder: 'Search rooms, hosts or codes', value: this.filters.q, 'aria-label': 'Search rooms', oninput: () => { this.filters.q = search.value; draw(); } }) as HTMLInputElement;
    const mapSel = el('select', { class: 'gm-input', style: { maxWidth: '260px' }, 'aria-label': 'Filter by map', onchange: () => { this.filters.map = mapSel.value; draw(); } },
      el('option', { value: '' }, 'All maps'), ...Object.entries(MAP_LIST).filter(([id]) => !isUserMapId(id)).map(([id, m]) => el('option', { value: id, selected: this.filters.map === id }, m.name.split(' — ')[0]))) as HTMLSelectElement;
    const hideFull = el('input', { type: 'checkbox', checked: this.filters.hideFull, role: 'switch', onchange: () => { this.filters.hideFull = hideFull.checked; draw(); } }) as HTMLInputElement;
    draw();
    void load();
    this.timers.push(window.setInterval(() => void load(), 10_000));
    const joinStatus = this.joinView('browser');
    queueMicrotask(() => this.drawJoin());
    return el('div', {},
      this.backBar(), el('h1', { class: 'gm-h1' }, 'Server browser'),
      el('p', { class: 'gm-lead' }, 'Public rooms on the FPV Sim relay. Up to 8 pilots per room, each on their own Betaflight. The list refreshes every 10 seconds.'),
      el('div', { class: 'gm-toolbar' }, search, mapSel, el('label', { class: 'gm-switch' }, hideFull, el('span', {}, 'Hide full')), el('span', { class: 'gm-spacer', style: { flex: '1' } }), meta, refreshBtn,
        el('button', { class: 'gm-btn primary', 'data-autofocus': true, onclick: () => { this.ngTab = 'multi'; this.stack[this.stack.length - 1] = 'new'; this.render(); } }, icon('plus'), 'Host')),
      joinStatus,
      el('table', { class: 'gm-table' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Room'), el('th', {}, 'Map'), el('th', {}, 'Pilots'), el('th', {}, 'Code'), el('th', {}, ''))),
        tbody),
      empty);
  }

  // -------------------------------------------------------------------------------------------
  // Leaderboard + posting a personal best (screens in leaderboard.ts)
  private ini: InitialsScreen | null = null;
  /** where the initials entry goes when done: back to the screen below it, or into flight */
  private iniReturn: 'back' | 'close' = 'back';

  /** Post the pending personal best: only ever on the pilot's request (HUD card, L key, pause menu). */
  openInitials() {
    if (!this.host.board.pending) return;
    if (!this.openState) { this.iniReturn = 'close'; this.inFlight = true; this.open('initials'); }
    else if (this.stack[this.stack.length - 1] !== 'initials') { this.iniReturn = 'back'; this.go('initials'); }
  }

  /** A screen from leaderboard.ts (or another lazy module): drawn once its module has loaded (at once after the first time). */
  private lazy<M = BoardModule>(build: (m: M) => HTMLElement, load: () => Promise<M> = loadBoard as unknown as () => Promise<M>, what = 'The leaderboard'): HTMLElement {
    const box = el('div', { 'aria-busy': 'true' }, this.backBar());
    void load().then((m) => {
      if (!box.isConnected) return; // left meanwhile
      box.replaceChildren(build(m));
      box.removeAttribute('aria-busy');
      this.renderFoot(); // its tabs (LB / RB)
      const pref = box.querySelector<HTMLElement>('[data-autofocus]') ?? focusables(box)[0];
      if (pref) { if (this.nav.usingPad) focusEl(pref); else pref.focus({ preventScroll: true }); }
    }, (e) => {
      if (box.isConnected) box.replaceChildren(this.backBar(), el('div', { class: 'gm-empty' }, icon('wifiOff'), el('h4', {}, `${what} didn’t load`), el('p', {}, `${(e as Error)?.message ?? e}. Check the connection and try again.`)));
    });
    return box;
  }

  private leaderboard(): HTMLElement {
    return this.lazy((m) => m.boardScreen({
      board: this.host.board,
      current: () => this.host.track(),
      backBar: () => this.backBar(),
      setTabs: (t) => { this.tabs = t; },
      post: (map, course, cls) => { if (this.host.board.offer(map, course, cls)) { this.iniReturn = 'back'; this.go('initials'); } },
      watch: (get, label) => void this.watch(get, label),
      race: this.host.raceLap ? (get, source) => void this.launchRaceLap(get, source) : undefined,
      share: (map, course, cls, entry) => this.openShare({ map, course, cls, entry }),
    }));
  }

  private racePauseItems(last: ReturnType<MenuHost['lastLap']>): HTMLElement[] {
    const items: HTMLElement[] = [];
    const track = this.host.track();
    const pb = this.host.raceLap && this.host.board.pb(track.map, track.course, track.cls);
    if (pb) items.push(this.item({ icon: 'flag', title: 'Race your best', sub: `Race the ghost of your ${formatLap(pb.lapMs)} personal best`, onClick: () => void this.launchRaceLap(
      async () => (await this.host.board.localReplay(track.map, track.course, track.cls)) ?? { error: 'Your personal best has no saved replay. Fly a new best to race its ghost.' },
      { ...track, lapMs: pb.lapMs, name: 'Your best' },
    ) }));
    const ghost = this.host.ghostName?.();
    if (ghost && this.host.clearGhost) items.push(this.item({ icon: 'flag', title: 'Remove race ghost', sub: ghost, onClick: () => { this.host.clearGhost?.(); this.render(true); } }));
    const comparison = last?.comparison;
    const finish = comparison?.splits.at(-1);
    if (last && comparison && finish) {
      const loss = comparison.largestLoss;
      const total = `${splitDelta(finish.deltaMs)} vs. ${comparison.name}`;
      const detail = loss ? ` · Biggest loss ${splitDelta(loss.sectorMs)} to ${splitName(loss.index, comparison.splits.length)}` : '';
      items.push(this.item({ icon: 'video', title: 'Lap debrief', sub: total + detail, onClick: () => void this.watch(
        () => last.replay.then((bytes) => bytes ?? { error: 'That lap couldn’t be recorded.' }),
        { source: 'last', comparison, startAt: loss?.start ?? 0 },
      ) }));
    }
    return items;
  }

  async launchRaceLap(get: () => Promise<Uint8Array | { error: string }>, source: RaceLapSource) {
    if (this.watching || !this.openState || !this.host.raceLap) return;
    this.watching = true;
    const screen = this.screenEl;
    const stillCurrent = () => this.openState && this.screenEl === screen;
    const wait = el('div', { class: 'rp-loading', role: 'status', 'aria-live': 'polite' }, el('div', { class: 'gm-card' }, el('span', { class: 'rp-spinner', 'aria-hidden': 'true' }), 'Loading race ghost…'));
    this.root.append(wait);
    let fail = '';
    try {
      const bytes = await get();
      if (!stillCurrent()) return;
      if (!(bytes instanceof Uint8Array)) fail = bytes.error;
      else if (await this.host.raceLap(bytes, source, stillCurrent) && stillCurrent()) {
        this.activeMode = 'race';
        this.resume();
      }
    } catch (e) {
      fail = (e as Error)?.message || String(e);
    } finally {
      wait.remove();
      this.watching = false;
    }
    if (fail && stillCurrent()) await confirmDialog({ title: 'Can’t race this lap', body: fail, ok: 'OK', cancel: 'Close' });
  }

  private initials(): HTMLElement {
    const p = this.host.board.pending;
    if (!p) { queueMicrotask(() => this.back()); return el('div'); } // posted or dismissed meanwhile
    return this.lazy((m) => {
      this.ini = m.initialsScreen({
        board: this.host.board, pending: p,
        trackLabel: m.trackLabelOf(p.map, p.course),
        callsign: loadPilot().name,
        usingPad: () => this.nav.usingPad,
        open: (o) => this.nav.open(o),
        share: () => this.openShare({ map: p.map, course: p.course, cls: p.cls }),
        done: (board) => {
          this.ini = null;
          m.boardChanged(p.map, p.course);
          if (board) {
            m.showBoard(p.map, p.course, p.cls);
            // posted from the leaderboard: back to it; else the board takes the entry's place
            if (this.stack[this.stack.length - 2] === 'leaderboard') this.stack.pop(); else this.stack[this.stack.length - 1] = 'leaderboard';
            this.render();
            return;
          }
          if (this.iniReturn === 'close') this.close();
          else { this.stack.pop(); this.render(); }
        },
      });
      return el('div', {}, this.backBar(), this.ini.el);
    });
  }

  // -------------------------------------------------------------------------------------------
  // Lap replays: the player (ui/replay/player.ts) covers the menu, which keeps its screen underneath
  private player: { close(): void } | null = null;
  private watching = false;

  /** A leaderboard lap's replay by its entry id (a permalink, /?replay=id&t=s), named and ranked from the board. */
  async watchEntry(id: number, startAt?: number) {
    const info = await fetchEntry(id).catch(() => null); // only for the title: the replay itself says if the lap is gone
    await this.watch(() => fetchReplay(id).then((x) => ('bytes' in x ? x.bytes : x)), { source: 'board', pilot: info?.entry?.initials, rank: info?.rank ?? null, entryId: id, startAt });
  }

  /** Load a replay (from the board, the pilot's best, the last lap or a file) and play it. */
  async watch(get: () => Promise<Uint8Array | { error: string }>, label: ReplayLabel) {
    if (this.watching || !this.openState) return;
    this.watching = true;
    const from = document.activeElement as HTMLElement | null;
    // a leaderboard lap's permalink stays in the address bar while it plays (the URL to share)
    const before = withoutReplayLink(location.href);
    const wait = el('div', { class: 'rp-loading', role: 'status', 'aria-live': 'polite' }, el('div', { class: 'gm-card' }, el('span', { class: 'rp-spinner', 'aria-hidden': 'true' }), 'Loading the replay…'));
    this.root.append(wait);
    let fail = '';
    try {
      const r = await get();
      if (!(r instanceof Uint8Array)) fail = r.error;
      else if (this.openState) {
        this.root.classList.add('gm-replaying');
        this.player = await this.host.watch(r, label, {
          root: this.root, open: (o) => this.nav.open(o), usingPad: () => this.nav.usingPad, pads: () => this.host.input.pads(),
          onClose: () => {
            this.player = null; this.watching = false;
            this.root.classList.remove('gm-replaying');
            if (label.entryId) history.replaceState(history.state, '', before);
            if (from?.isConnected) { if (this.nav.usingPad) focusEl(from); else from.focus({ preventScroll: true }); }
          },
        });
        // the menu closed while the replay loaded (Esc / Start on "Loading", or "Fly now"): the
        // pilot is flying again, so the replay must not take over the screen and the drone
        if (!this.openState) this.player?.close();
      }
    } catch (e) {
      fail = (e as Error)?.message || String(e);
      this.root.classList.remove('gm-replaying');
    } finally {
      wait.remove();
      if (!this.player) this.watching = false;
    }
    if (this.player && label.entryId) history.replaceState(history.state, '', replayUrl(location.origin, label.entryId, label.startAt));
    // a permalink that can't play: the address stops pointing at it (a reload doesn't try again)
    if (!this.player && parseReplayLink(location.search)) history.replaceState(history.state, '', before);
    if (fail) await confirmDialog({ title: 'Can’t play this replay', body: fail.charAt(0).toUpperCase() + fail.slice(1), ok: 'OK', cancel: 'Close' });
  }

  // Sharing a lap as a 9:16 card (Instagram Stories; screen in src/share/sheet.ts)
  private shareTarget: ShareTarget | null = null;

  /** Share a personal best (track + drone class), or one of the pilot's board entries. From the HUD card, the pause menu, the board. */
  openShare(t: ShareTarget) {
    this.shareTarget = t;
    if (!this.openState) { this.inFlight = true; this.open('share'); }
    else if (this.stack[this.stack.length - 1] === 'share') this.render();
    else this.go('share');
  }

  private share(): HTMLElement {
    const t = this.shareTarget;
    if (!t) { queueMicrotask(() => this.back()); return el('div'); }
    return this.lazy((m: ShareModule) => m.shareScreen({
      board: this.host.board, target: t, shots: this.host.shots,
      build: () => this.host.build(), mine: loadMine,
      callsign: () => loadPilot().name,
      usingPad: () => this.nav.usingPad,
      backBar: () => this.backBar(),
      setTabs: (x) => { this.tabs = x; },
      post: (map, course, cls) => { if (this.host.board.offer(map, course, cls)) { this.iniReturn = 'back'; this.go('initials'); } },
    }), loadShare, 'Sharing');
  }

  // -------------------------------------------------------------------------------------------
  // Settings (hosts the existing configuration panels)
  openSettings(tabId: string) {
    const i = this.host.settingsTabs.findIndex((t) => t.id === tabId);
    if (i >= 0) this.settingsIdx = i;
    if (!this.openState) this.open('settings');
    else { this.stack.push('settings'); this.render(); }
  }

  private settings(): HTMLElement {
    const tabs = this.host.settingsTabs;
    const t = tabs[this.settingsIdx] ?? tabs[0];
    const panel = el('div', { class: 'gm-settings' });
    try { panel.append(t.render()); } catch (e) { panel.append(el('p', {}, `This panel failed to load: ${(e as Error).message}`)); }
    // switching tabs throws the panel away: one with unsaved edits asks first
    const bar = this.tabsBar(tabs.map((x) => ({ id: x.id, label: x.label, icon: x.icon })), t.id, (id) => this.leave(() => { this.settingsIdx = tabs.findIndex((x) => x.id === id); this.render(true); this.refocusTab(); }));
    return el('div', {}, this.backBar(), el('h1', { class: 'gm-h1' }, 'Settings'), bar, panel);
  }

  // -------------------------------------------------------------------------------------------
  // Betaflight quick start guide
  private guideModule?: typeof import('./guide');
  private guide(): HTMLElement {
    if (this.guideModule) return this.guideContent(this.guideModule);
    return this.lazy((module) => this.guideContent(this.guideModule = module), () => import('./guide'), 'Betaflight quick start');
  }

  private guideContent({ CHAPTERS }: typeof import('./guide')): HTMLElement {
    const done = guideDone();
    const c = CHAPTERS[this.chapter] ?? CHAPTERS[0];
    markDone(c.id);
    const goCh = (i: number) => { this.chapter = Math.max(0, Math.min(CHAPTERS.length - 1, i)); this.render(true); if (this.screenEl) this.screenEl.scrollTop = 0; };
    this.tabs = { count: CHAPTERS.length, go: (d) => goCh(this.chapter + d) };
    const art = el('article', { class: 'gm-article', 'aria-labelledby': 'gm-ch-title' });
    const body = el('div');
    body.innerHTML = c.html; // static content from guide.ts
    const act = (a: GuideAction) => {
      if (a === 'fly') {
        // "Fly a hover drill" (flight modes chapter) starts the drill; "Fly now" free flight
        const mode: GameMode = c.id === 'modes' ? 'drill' : 'free';
        if (!this.inFlight) this.quickFly(mode);
        else if (mode !== this.activeMode) { this.host.startFlight(mode); this.close(); }
        else this.close();
        return;
      }
      this.openSettings({ bf: 'bf', controller: 'controller', builder: 'builder', sim: 'sim' }[a]);
    };
    art.append(
      el('div', { class: 'gm-tagline', style: { margin: '0 0 6px' } }, `Chapter ${this.chapter + 1} of ${CHAPTERS.length} · ${c.minutes} min read`),
      el('h2', { id: 'gm-ch-title' }, c.title),
      body,
      c.figure ? c.figure() : el('span'),
      c.actions?.length ? el('div', { class: 'gm-actions', style: { marginTop: '18px' } }, ...c.actions.map((x) => el('button', { class: 'gm-btn primary', onclick: () => act(x.go) }, icon(x.go === 'fly' ? 'play' : x.go === 'controller' ? 'gamepad' : 'cpu'), x.label))) : el('span'),
      el('div', { class: 'gm-steps-nav' },
        el('button', { class: 'gm-btn ghost', 'data-key': 'ch-prev', disabled: this.chapter === 0, onclick: () => goCh(this.chapter - 1) }, icon('chevronLeft'), 'Previous'),
        this.chapter < CHAPTERS.length - 1
          ? el('button', { class: 'gm-btn primary', 'data-key': 'ch-next', 'data-autofocus': true, onclick: () => goCh(this.chapter + 1) }, `Next: ${CHAPTERS[this.chapter + 1].title}`, icon('chevron'))
          : el('button', { class: 'gm-btn cta', 'data-autofocus': true, onclick: () => act('fly') }, icon('play'), 'FLY')));
    return el('div', {},
      this.backBar(), el('h1', { class: 'gm-h1' }, 'Betaflight quick start'),
      el('p', { class: 'gm-lead' }, 'Everything a new pilot needs to know about the firmware on their quad, using the real Betaflight that runs in this sim.'),
      el('div', { class: 'gm-guide' },
        el('nav', { class: 'gm-chapters', 'aria-label': 'Chapters' }, ...CHAPTERS.map((x, i) =>
          el('button', { class: `gm-chapter${done.has(x.id) && i !== this.chapter ? ' done' : ''}`, 'data-key': `ch-${i}`, 'aria-current': i === this.chapter ? 'step' : undefined, onclick: () => goCh(i) },
            el('span', { class: 'n' }, done.has(x.id) && i !== this.chapter ? icon('check') : String(i + 1)), x.title))),
        art));
  }

  // -------------------------------------------------------------------------------------------
  // About: version, license, notices, support
  private about(): HTMLElement {
    const base = import.meta.env.BASE_URL ?? '/';
    const ext = (href: string, text: string, autofocus = false) => el('a', { class: 'gm-btn', href, target: '_blank', rel: 'noopener', 'data-autofocus': autofocus || undefined }, text, icon('external'));
    const fw = this.host.fwStatus();
    const commit = APP_COMMIT ? el('a', { href: commitUrl(), target: '_blank', rel: 'noopener' }, APP_COMMIT.slice(0, 7)) : '—';
    const bug = ext(`${REPO_URL}/issues/new`, 'Report a bug') as HTMLAnchorElement;
    bug.addEventListener('click', () => { bug.href = bugReportUrl({ version: APP_VERSION, commit: APP_COMMIT, userAgent: navigator.userAgent, gpu: gpuRenderer(), controller: this.host.input.active?.id ?? '', page: location.origin + location.pathname }); });
    return el('div', {},
      this.backBar(), el('h1', { class: 'gm-h1' }, 'About FPV Sim'),
      el('p', { class: 'gm-lead' }, 'A browser FPV drone trainer that runs the real Betaflight flight controller firmware against a physics model of your quad.'),
      el('div', { class: 'gm-two gm-about' },
        el('div', { style: { display: 'grid', gap: '16px' } },
          el('section', { class: 'gm-card', 'aria-labelledby': 'gm-ab-lic' },
            el('h3', { id: 'gm-ab-lic' }, 'License'),
            el('p', {}, 'FPV Sim is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.'),
            el('p', {}, 'This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.'),
            el('div', { class: 'gm-actions' }, ext(REPO_URL, 'Source code', true), ext('https://www.gnu.org/licenses/gpl-3.0.html', 'GPL-3.0 text'))),
          el('section', { class: 'gm-card', 'aria-labelledby': 'gm-ab-not' },
            el('h3', { id: 'gm-ab-not' }, 'Notices'),
            el('p', {}, 'FPV Sim includes Betaflight (GPL-3.0), its OSD fonts, Three.js and three-mesh-bvh (MIT), the Russo One and Chakra Petch fonts (SIL OFL 1.1) and map data under their own licenses. Map credits are also listed in Settings → Simulation → Credits & licenses.'),
            el('div', { class: 'gm-actions' }, ext(`${base}licenses.txt`, 'Third-party notices'), ext(`${base}privacy.html`, 'Privacy notice'))),
          el('p', { class: 'gm-affil' }, 'FPV Sim is an independent project. It is not affiliated with, endorsed by or sponsored by Betaflight, DJI, HDZero, Walksnail / Caddx, ExpressLRS, id Software, the Freedoom project, Valve, Microsoft, Sony or any other company or project named in it. Product names and trademarks belong to their owners.')),
        el('div', {},
          el('section', { class: 'gm-card', 'aria-labelledby': 'gm-ab-ver' },
            el('h3', { id: 'gm-ab-ver' }, 'Version'),
            el('dl', { class: 'gm-kv', style: { marginBottom: '16px' } },
              el('dt', {}, 'FPV Sim'), el('dd', {}, versionLabel(APP_VERSION, '')),
              el('dt', {}, 'Commit'), el('dd', {}, commit),
              el('dt', {}, 'Firmware'), el('dd', {}, fw ? 'loading…' : `${this.host.fwName()} (WebAssembly)`),
              el('dt', {}, 'Controller'), el('dd', {}, this.host.input.active ? shortPad(this.host.input.active.id) : 'Keyboard')),
            el('p', { class: 'gm-room-sub', style: { margin: '0 0 12px' } }, 'Found a problem? The report opens on GitHub with your version, browser, GPU and controller filled in. Nothing is sent until you submit it there.'),
            bug))));
  }
}

/** The loading splash in index.html: fade it out once the menu is up. */
function hideSplash() {
  const s = document.getElementById('splash');
  if (!s || s.classList.contains('done')) return;
  s.classList.add('done');
  setTimeout(() => s.remove(), 450);
}

// ---------------------------------------------------------------------------------------------
function shortPad(id: string): string {
  const s = id.replace(/\(.*?\)/g, '').replace(/STANDARD GAMEPAD/i, '').replace(/Vendor:.*$/i, '').trim();
  return (s || 'Controller').slice(0, 24);
}

function mapBadges(id: string): HTMLElement[] {
  const m = MAP_LIST[id];
  const b = (t: string, c = '') => el('span', { class: `gm-badge ${c}` }, t);
  if (id === 'field') return [b('Race gates', 'rose'), b('Outdoor')];
  if (id === 'gym') return [b('Whoop course', 'rose'), b('Indoor, no wind')];
  if (id === 'practice') return [b('Spec track + drills', 'rose'), b('Outdoor')];
  if (id === 'park') return [b('Freestyle'), b('Open field')];
  if (id === 'mountains') return [b('Long range'), b('4 km', 'green')];
  if (id === 'night') return [b('Race gates', 'rose'), b('Night')];
  if (id === 'bando') return [b('Freestyle'), b('Indoor + outdoor')];
  if (id.startsWith('quake')) return [b('Indoor'), b('Classic', 'green')];
  if (id.startsWith('freedoom')) return [b('Indoor'), b('Classic', 'green')];
  if (m?.community?.user) return [el('span', { class: 'gm-badge', style: { background: 'rgba(251, 191, 36, 0.16)', color: '#fde68a' } }, USER_BADGE)];
  return [b(m?.community?.local ? 'From disk' : 'Community', 'green'), ...(mapHasGates(id) ? [b('Race gates', 'rose')] : [])];
}

/** Small generated illustrations for map tiles (no image assets needed). */
function mapArt(id: string): SVGSVGElement {
  const t = document.createElement('template');
  const sky = id === 'field' ? ['#4c1d95', '#0f0f23'] : id === 'bando' ? ['#334155', '#0f172a'] :
    id === 'gym' ? ['#1e293b', '#0b1220'] : id === 'night' ? ['#0b1026', '#02030a'] : id === 'mountains' ? ['#0e7490', '#0f172a'] : (id === 'park' || id === 'practice') ? ['#166534', '#0f172a'] : id.startsWith('quake') ? ['#7c2d12', '#1c0f0a'] : id.startsWith('freedoom') ? ['#14532d', '#0a1a10'] : ['#1e3a8a', '#0f0f23'];
  let scene: string;
  if (id === 'field') scene = `<ellipse cx="160" cy="98" rx="150" ry="34" fill="#1e1c35" stroke="#a78bfa" stroke-opacity=".5"/><ellipse cx="160" cy="98" rx="110" ry="22" fill="#166534" opacity=".7"/>
    ${[70, 130, 190, 250].map((x, i) => `<rect x="${x}" y="${62 - i * 2}" width="26" height="22" rx="3" fill="none" stroke="${i === 1 ? '#f43f5e' : '#c4b5fd'}" stroke-width="3"/>`).join('')}
    <path d="M0 60 L30 30 L290 30 L320 60" fill="none" stroke="#a78bfa" stroke-opacity=".35" stroke-width="6"/>`;
  else if (id === 'bando') scene = `<rect x="40" y="30" width="120" height="70" fill="#475569"/><rect x="170" y="45" width="90" height="55" fill="#334155"/>
    ${[0, 1, 2, 3].map((i) => `<rect x="${52 + i * 27}" y="44" width="16" height="16" fill="#0f172a"/><rect x="${52 + i * 27}" y="70" width="16" height="16" fill="#0f172a"/>`).join('')}
    <rect x="186" y="60" width="22" height="40" fill="#0f172a"/><path d="M0 100 H320" stroke="#64748b" stroke-width="4"/>`;
  else if (id.startsWith('quake') || id.startsWith('freedoom')) {
    const c = id.startsWith('quake') ? '#b45309' : '#16a34a';
    scene = `<path d="M20 100 L20 40 L90 26 L90 100 Z M110 100 L110 20 L210 20 L210 100 Z M230 100 L230 26 L300 40 L300 100 Z" fill="${c}" opacity=".45"/>
      <path d="M110 100 L140 60 L180 60 L210 100" fill="#000" opacity=".45"/><path d="M0 100 H320" stroke="${c}" stroke-width="4"/>`;
  } else scene = `<path d="M0 100 Q80 50 160 80 T320 60 V120 H0Z" fill="#1d4ed8" opacity=".4"/><circle cx="250" cy="34" r="14" fill="#fbbf24" opacity=".8"/>`;
  t.innerHTML = `<svg viewBox="0 0 320 120" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs><linearGradient id="sk-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${sky[0]}"/><stop offset="1" stop-color="${sky[1]}"/></linearGradient></defs><rect width="320" height="120" fill="url(#sk-${id})"/>${scene}</svg>`;
  return t.content.firstElementChild as SVGSVGElement;
}
