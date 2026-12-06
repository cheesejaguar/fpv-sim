// Live multiplayer client. Every pilot runs their own full simulation (physics + Betaflight); the
// room relay only carries compact pose updates (30 Hz), roster changes, the shared map, and laps.
// Remote quads are rendered ~100 ms in the past and interpolated between received poses, timed by
// when the sender sampled them (see addPose), which hides network jitter. There are no physical
// collisions between pilots (ghost-style flying). A dropped connection is retried with backoff.
import { multiplayerUrl } from './config';
import { HEAT_DURATION_MS, HEAT_PROTOCOL, isLocalMapId, MAP_ID_RE, MAX_HEAT_LAPS, parseRelay, PeerInfo, PING, PROTOCOL, RelayMsg, RoomRole, versionNote } from './protocol';
import type { HeatState } from './protocol';

export type { HeatRacer, HeatState, PeerInfo, RoomRole } from './protocol';
/** r: rpm per motor (Betaflight order); h: 1 while that pilot is paused (menu open) */
export interface PeerPose { at: number; p: number[]; q: number[]; r: number[]; a: number; h: number }
interface PeerClock { off: number; min: number; prev: number; win: number }
export interface Peer { info: PeerInfo; poses: PeerPose[]; lap?: { lap: number; last: number; best: number }; clock?: PeerClock }
export type MpStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';
/** Why the last join / connection ended (the menu offers Retry). */
export type MpFailure = 'full' | 'busy' | 'unreachable' | 'timeout' | 'lost' | 'config' | null;
export interface JoinInfo { name: string; color: string; frame: string; map: string; room?: { name: string; public: boolean }; role?: RoomRole }

/** Minimal WebSocket surface (the browser's, or a fake in tests). */
export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export interface MpDeps { url?: () => string | null; socket?: (url: string) => WsLike; now?: () => number }

const SEND_HZ = 30;
const PAUSED_HZ = 2;              // a paused pilot's pose doesn't change: just keep it from going stale
// a disarmed quad holding still within the message's own resolution (mm, 1e-4, 1 rpm) is sent at the
// paused rate as well (shown flying, not parked): a lobby full of pilots on their pads costs 2 Hz each
const STILL_M = 0.001, STILL_Q = 1e-4, STILL_RPM = 1;
const INTERP_DELAY_MS = 100;
export const JOIN_TIMEOUT_MS = 8000;
export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const PING_EVERY_MS = 2000;
const PONG_TIMEOUT_MS = 8000;     // an unanswered ping this old: the connection is dead
const CLOCK_WINDOW_MS = 2000;
const CLOCK_SLEW_MS = 2;          // per pose (30 Hz): playback rate changes by at most 6 %
const MAX_PEERS = 32;
const OPEN = 1;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

export function randomRoomCode(n = 5): string {
  const a = new Uint32Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => ALPHABET[x % ALPHABET.length]).join('');
}

export class MultiplayerClient {
  status: MpStatus = 'idle';
  error = '';
  failure: MpFailure = null;
  /** the room joined (kept after a failure, for Retry) */
  room: string | null = null;
  myId = 0;
  map: string | null = null;
  peers = new Map<number, Peer>();
  latencyMs = 0;
  /** reconnect attempt (1..maxAttempts) while status is 'reconnecting' */
  attempt = 0;
  readonly maxAttempts = RECONNECT_DELAYS_MS.length;
  /** the relay's protocol version (from welcome; 1 = a relay from before versions) */
  relayV = 0;
  heat: HeatState | null = null;
  heatHost: number | null = null;
  role: RoomRole = 'pilot';
  spectatorPilotId: number | null = null;
  spectatorCamera: 'chase' | 'orbit' = 'chase';
  onMap: ((map: string) => void) | null = null;
  /** Listeners for roster / status / map / lap changes; a listener returning false is removed. */
  private listeners = new Set<() => boolean | void>();
  listen(fn: () => boolean | void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private changed() { for (const fn of [...this.listeners]) if (fn() === false) this.listeners.delete(fn); }
  private ws: WsLike | null = null;
  private live = false;        // the current socket got its welcome
  private welcomed = false;    // this join was welcomed at least once: only then is a drop retried
  private lastSend = 0;
  // the last pose sent (as sent: rounded), and when a still pose was last held back since then
  private lastP: number[] = [NaN, NaN, NaN];
  private lastQ: number[] = [NaN, NaN, NaN, NaN];
  private lastR: number[] = [NaN, NaN, NaN, NaN];
  private lastA = true;
  private heldAt = -1;
  private pingAt: number | null = null; // when the outstanding ping went out (one at a time: the pong has no id)
  private heatClockAt: number | null = null;
  private heatClock: { offset: number; rtt: number; at: number } | null = null;
  private heatSnapshot = false; // this socket has confirmed the current heat
  private pendingHeatLaps: { id: number; lap: number; lastMs: number; sentAt: number | null }[] = [];
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private attemptTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private joined: { code: string; me: JoinInfo; resume: string } | null = null;
  private deps: Required<MpDeps>;

  constructor(deps: MpDeps = {}) {
    this.deps = { url: deps.url ?? multiplayerUrl, socket: deps.socket ?? ((u) => new WebSocket(u) as unknown as WsLike), now: deps.now ?? (() => performance.now()) };
  }

  get connected() { return this.status === 'connected'; }
  /** in a room or trying to be */
  get active() { return this.status === 'connecting' || this.status === 'connected' || this.status === 'reconnecting'; }
  get supportsHeats() { return this.connected && this.relayV >= HEAT_PROTOCOL; }
  get spectating() { return this.role === 'spectator' && this.active; }
  get myHeatRacer() { return this.connected && !this.heatSnapshot ? undefined : this.heat?.racers.find((r) => r.id === this.myId); }
  get mapLocked() { return this.active && this.heat !== null && this.heat.phase !== 'finished'; }
  get spectatorPilots() { return [...this.peers.values()].filter((p) => p.info.role !== 'spectator'); }

  heatStartInMs(now = this.deps.now()): number | null {
    if (this.heat?.startAt == null || !this.heatClock) return null;
    return this.heat.startAt - (now + this.heatClock.offset);
  }

  heatPhase(now = this.deps.now()): HeatState['phase'] | null {
    const h = this.heat;
    if (!h || h.phase !== 'countdown') return h?.phase ?? null;
    return (this.heatStartInMs(now) ?? Infinity) <= 0 ? 'running' : 'countdown';
  }

  /** room: optional description, applied only if we are the first pilot in (the host). */
  join(code: string, me: JoinInfo): void { this.startJoin(code, me); }

  private startJoin(code: string, me: JoinInfo, resume?: string) {
    this.teardown();
    this.peers.clear();
    this.room = code.toUpperCase();
    if (!resume) { this.clearHeat(); this.map = null; this.spectatorPilotId = null; }
    resume ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('');
    this.joined = { code: this.room, me: { ...me }, resume };
    this.role = me.role ?? 'pilot';
    this.welcomed = false; this.attempt = 0; this.myId = 0; this.relayV = 0;
    this.error = ''; this.failure = null;
    if (!this.deps.url()) { this.fail('No multiplayer server is configured for this site.', 'config'); return; }
    this.status = 'connecting';
    this.connect();
    this.changed();
  }

  /** Try the last join again (after a failure). */
  retry(): void { const j = this.joined; if (j) this.startJoin(j.code, j.me, j.resume); }

  leave(): void {
    this.teardown();
    this.peers.clear();
    this.status = 'idle'; this.room = null; this.map = null; this.myId = 0; this.relayV = 0; this.joined = null;
    this.role = 'pilot'; this.spectatorPilotId = null;
    this.clearHeat();
    this.error = ''; this.failure = null; this.attempt = 0;
    this.changed();
  }

  /** Pilots on another protocol version, for the roster / status ("X uses an older version"). */
  versionNotes(): string[] {
    return [...this.peers.values()].flatMap((p) => { const n = versionNote(p.info.v); return n ? [`${p.info.name} ${n}`] : []; });
  }

  private teardown() {
    clearInterval(this.pingTimer); clearTimeout(this.attemptTimer); clearTimeout(this.retryTimer);
    this.pingTimer = this.attemptTimer = this.retryTimer = undefined;
    const ws = this.ws;
    this.ws = null; this.live = false; this.pingAt = this.heatClockAt = null;
    if (ws) try { ws.close(1000, 'leave'); } catch { /* ignore */ }
  }

  private fail(msg: string, kind: MpFailure) {
    this.teardown();
    this.peers.clear();
    this.status = 'error'; this.error = msg; this.failure = kind;
    this.changed();
  }

  private connect() {
    const base = this.deps.url();
    if (!base || !this.room) { this.fail('No multiplayer server is configured for this site.', 'config'); return; }
    let ws: WsLike;
    try { ws = this.deps.socket(`${base.replace(/\/$/, '')}/room/${encodeURIComponent(this.room)}`); }
    catch { this.dropped(1006, false); return; }
    this.ws = ws; this.live = false;
    ws.onopen = () => { if (this.ws === ws) ws.send(JSON.stringify(this.hello())); };
    ws.onmessage = (ev) => { if (this.ws === ws) this.handle(ev.data); };
    ws.onclose = (ev) => { if (this.ws === ws) { this.ws = null; this.dropped(ev.code, false); } };
    ws.onerror = () => { /* a close event follows */ };
    // no welcome in time (a hung connect, or a relay that never answers): give up on this socket
    this.attemptTimer = setTimeout(() => {
      if (this.ws !== ws || this.live) return;
      this.ws = null;
      try { ws.close(); } catch { /* ignore */ }
      this.dropped(0, true);
    }, JOIN_TIMEOUT_MS);
  }

  private hello() {
    const { me, resume } = this.joined!;
    // a pilot's own from-disk maps ("local-…") are never shared with a room
    const spectator = me.role === 'spectator';
    const map = !spectator && me.map && !isLocalMapId(me.map) && MAP_ID_RE.test(me.map) ? me.map : undefined;
    return { t: 'hello', v: PROTOCOL, name: me.name, color: me.color, frame: me.frame, resume,
      ...(map ? { map } : {}), ...(!spectator && me.room ? { room: me.room } : {}), ...(spectator ? { role: 'spectator' } : {}) };
  }

  /** The socket closed (or timed out). Retry with backoff only if this join had been welcomed. */
  private dropped(code: number, timedOut: boolean) {
    clearInterval(this.pingTimer); clearTimeout(this.attemptTimer);
    this.pingTimer = this.attemptTimer = undefined;
    this.live = false; this.pingAt = this.heatClockAt = null;
    this.peers.clear();
    this.pendingHeatLaps.forEach((lap) => { lap.sentAt = null; });
    if (code === 4001) return this.fail('That room is full (8 pilots).', 'full');
    if (code === 4002) return this.fail('The spectator slots in that room are full.', 'full');
    if (code === 4003) return this.fail('This room connection was resumed elsewhere.', 'lost');
    if (!this.welcomed) {
      if (code === 1013) return this.fail('That room is busy right now. Try again in a few seconds.', 'busy');
      return timedOut ? this.fail('The room server did not answer in time.', 'timeout') : this.fail('Could not reach the room server.', 'unreachable');
    }
    if (this.attempt >= RECONNECT_DELAYS_MS.length) return this.fail(`Disconnected from room ${this.room}.`, 'lost');
    const d = RECONNECT_DELAYS_MS[this.attempt++];
    this.status = 'reconnecting';
    this.error = `Connection to room ${this.room} lost. Reconnecting (attempt ${this.attempt} of ${RECONNECT_DELAYS_MS.length})…`;
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; if (this.status === 'reconnecting') this.connect(); }, d);
    this.changed();
  }

  private ping() {
    const now = this.deps.now();
    if (this.pingAt !== null && now - this.pingAt > PONG_TIMEOUT_MS) {
      // the relay stopped answering: the connection is dead even if the browser hasn't noticed
      const ws = this.ws;
      this.ws = null;
      try { ws?.close(); } catch { /* ignore */ }
      this.dropped(1006, false);
      return;
    }
    this.flushHeatLaps(now);
    if (this.pingAt !== null) return;
    this.pingAt = now;
    // v2 relays answer the fixed ping in the runtime; v1 relays need the client clock in it
    this.sendRaw(this.relayV >= 2 ? PING : JSON.stringify({ t: 'ping', c: now }));
  }

  private addPeer(p: PeerInfo) {
    if (p.id === this.myId || (this.peers.size >= MAX_PEERS && !this.peers.has(p.id))) return;
    this.peers.set(p.id, { info: p, poses: [] });
  }

  private clearHeat() {
    this.heat = null; this.heatHost = null; this.heatClock = null; this.pendingHeatLaps = [];
  }

  private updateMap(map: string) {
    if (this.map === map) return;
    this.map = map;
    // Poses and lap readings belong to the previous map until their next updates arrive.
    for (const p of this.peers.values()) { p.poses.length = 0; p.lap = undefined; }
  }

  private syncHeatClock() {
    if (!this.supportsHeats) return;
    this.heatClockAt = this.deps.now();
    this.send({ t: 'heat_clock', c: this.heatClockAt });
  }

  private pickSpectatorPilot() {
    if (this.peers.get(this.spectatorPilotId ?? -1)?.info.role === 'spectator' || !this.peers.has(this.spectatorPilotId ?? -1)) {
      this.spectatorPilotId = this.spectatorPilots[0]?.info.id ?? null;
    }
  }

  private handle(raw: unknown) {
    const m = parseRelay(raw);
    if (!m) return; // malformed, or a type we don't know
    const now = this.deps.now();
    switch (m.t) {
      case 'welcome': {
        // A fresh roster every time. A returning heat entry can keep its relay id.
        const wantsSpectator = this.joined?.me.role === 'spectator';
        if (wantsSpectator && (m.v < HEAT_PROTOCOL || m.role !== 'spectator')) {
          this.fail('This relay does not support spectators. Join as a pilot to fly here.', 'config');
          return;
        }
        clearTimeout(this.attemptTimer); clearInterval(this.pingTimer);
        this.attemptTimer = this.pingTimer = undefined;
        this.peers.clear();
        this.live = true; this.welcomed = true; this.attempt = 0;
        this.myId = m.id; this.relayV = m.v; this.status = 'connected'; this.error = ''; this.failure = null;
        this.heatSnapshot = false;
        if (!this.supportsHeats) this.clearHeat();
        this.role = m.role ?? 'pilot';
        this.lastA = true; this.heldAt = -1; // (re)joined: the next pose goes out at once, still or not
        for (const p of m.players) this.addPeer(p);
        this.pickSpectatorPilot();
        this.map = m.map;
        const me = this.joined?.me;
        if (me) me.role = this.role;
        if (m.map && me) { me.map = m.map; this.onMap?.(m.map); }
        this.pingAt = null;
        this.ping();
        this.syncHeatClock();
        this.pingTimer = setInterval(() => this.ping(), PING_EVERY_MS);
        this.changed();
        break;
      }
      case 'join': this.addPeer(m.player); this.pickSpectatorPilot(); this.changed(); break;
      case 'leave': if (this.peers.delete(m.id)) { this.pickSpectatorPilot(); this.changed(); } break;
      case 'role':
        if (!this.supportsHeats) break;
        this.role = m.role;
        if (this.joined) this.joined.me.role = m.role;
        this.lastA = true; this.heldAt = -1;
        this.error = '';
        this.pickSpectatorPilot();
        this.changed();
        break;
      case 'heat_clock': {
        if (!this.supportsHeats || m.c !== this.heatClockAt) break;
        this.heatClockAt = null;
        const rtt = now - m.c;
        if (rtt < 0 || rtt > 5000) break;
        const last = this.heatClock;
        if (!last || rtt <= last.rtt || now - last.at > 60_000) {
          this.heatClock = { offset: m.now - (m.c + now) / 2, rtt, at: now };
        }
        break;
      }
      case 'heat': {
        if (!this.supportsHeats) break;
        this.heatSnapshot = true;
        if (!this.heatClock) this.heatClock = { offset: m.now + this.latencyMs / 2 - now, rtt: Infinity, at: now };
        const refresh = this.heat?.id !== m.heat?.id || this.heat?.phase !== m.heat?.phase;
        this.heat = m.heat;
        this.heatHost = m.host;
        this.error = '';
        const racer = this.myHeatRacer;
        this.pendingHeatLaps = racer && !racer.dnf && racer.finishMs === null && (m.heat?.phase === 'running' || m.heat?.phase === 'countdown')
          ? this.pendingHeatLaps.filter((lap) => lap.id === m.heat?.id && lap.lap > racer.laps) : [];
        if (refresh) this.syncHeatClock();
        this.changed();
        this.flushHeatLaps();
        break;
      }
      case 's': { const peer = this.peers.get(m.id); if (peer) this.addPose(peer, m, now); break; }
      case 'map':
        this.updateMap(m.map);
        if (this.joined) this.joined.me.map = m.map;
        this.onMap?.(m.map);
        this.changed();
        break;
      case 'lap': { const peer = this.peers.get(m.id); if (peer) { peer.lap = { lap: m.lap, last: m.last, best: m.best }; this.changed(); } break; }
      case 'pong': {
        const sent = m.c ?? this.pingAt;
        this.pingAt = null;
        if (sent !== null && now - sent >= 0 && now - sent < 30_000) this.latencyMs = this.latencyMs ? this.latencyMs * 0.7 + (now - sent) * 0.3 : now - sent;
        break;
      }
      case 'error': this.error = m.msg; this.changed(); break;
      case 'bye': { // act now: the close handshake can take seconds to reach onclose
        const ws = this.ws;
        this.ws = null;
        try { ws?.close(); } catch { /* ignore */ }
        this.dropped(m.code, false);
        break;
      }
    }
  }

  /** Time a pose by when the sender sampled it, mapped onto our clock: off = the sender-to-us clock
   *  offset plus the fastest recent trip (min of arrival - sender time over a sliding 2-4 s window).
   *  Network jitter then only delays arrival (absorbed by the 100 ms playback delay) instead of moving
   *  the pose in time, so remote quads don't speed up and slow down with it. The estimate slews so
   *  playback never jumps; it snaps only when far off (the sender's clock restarted). Poses from v1
   *  pilots (no sender clock) are timed by arrival, as before. */
  private addPose(peer: Peer, m: Extract<RelayMsg, { t: 's' }>, now: number) {
    const ps = peer.poses;
    let at = now;
    if (m.c !== undefined) {
      const d = now - m.c;
      const k = (peer.clock ??= { off: d, min: d, prev: d, win: now });
      if (now - k.win > CLOCK_WINDOW_MS) { k.prev = k.min; k.min = d; k.win = now; } else k.min = Math.min(k.min, d);
      const err = Math.min(k.min, k.prev) - k.off;
      if (Math.abs(err) > 500) { k.off += err; ps.length = 0; } else k.off += Math.max(-CLOCK_SLEW_MS, Math.min(CLOCK_SLEW_MS, err));
      at = m.c + k.off;
    }
    const last = ps[ps.length - 1];
    if (last && at <= last.at) { if (m.c !== undefined) return; at = last.at + 1; } // repeated sample
    ps.push({ at, p: m.p, q: m.q, r: m.r, a: m.a, h: m.h });
    if (ps.length > 30) ps.splice(0, ps.length - 30);
  }

  private sendRaw(s: string) { if (this.ws && this.ws.readyState === OPEN) try { this.ws.send(s); } catch { /* closing */ } }
  private send(o: object) { this.sendRaw(JSON.stringify(o)); }

  /** A pose would be sent now (the 30 Hz rate allows it): the caller can skip sampling one otherwise. */
  poseDue(now: number): boolean { return this.connected && !this.spectating && now - this.lastSend >= 1000 / SEND_HZ; }

  /** Send our pose (ENU position m, body->world quaternion w,x,y,z, rpm per motor or one mean, armed,
   *  paused = menu open); throttled to 30 Hz, 2 Hz while paused or disarmed and holding still. */
  sendPose(now: number, p: number[], q: number[], rpm: number | number[], armed: boolean, paused = false) {
    if (!this.connected || this.spectating) return;
    const since = now - this.lastSend;
    if (since < 1000 / SEND_HZ) return;
    const still = !paused && !armed && !this.lastA && this.samePose(p, q, rpm);
    if ((paused || still) && since < 1000 / PAUSED_HZ) { if (still) this.heldAt = now; return; }
    const rs = (Array.isArray(rpm) ? rpm : [rpm, rpm, rpm, rpm]).slice(0, 4).map((v) => Math.round(Math.abs(v)));
    if (rs.length !== 4 || ![...p, ...q, ...rs].every(Number.isFinite)) return; // the relay would drop it anyway
    // moving again after a quiet stretch: the still pose first, stamped when it was last seen, so the
    // other pilots' interpolation doesn't spread the first move over the whole stretch
    if (!still && !paused && this.heldAt > this.lastSend) this.poseMsg(this.heldAt, this.lastP, this.lastQ, this.lastR, this.lastA, false);
    this.heldAt = -1;
    this.lastSend = now;
    this.poseMsg(now, p, q, rs, armed, paused);
  }

  /** Same pose as the last one sent, to the resolution it is sent with. */
  private samePose(p: number[], q: number[], rpm: number | number[]): boolean {
    for (let i = 0; i < 3; i++) if (!(Math.abs(p[i] - this.lastP[i]) < STILL_M)) return false;
    for (let i = 0; i < 4; i++) if (!(Math.abs(q[i] - this.lastQ[i]) < STILL_Q)) return false;
    for (let i = 0; i < 4; i++) if (!(Math.abs(Math.abs(Array.isArray(rpm) ? rpm[i] : rpm) - this.lastR[i]) < STILL_RPM)) return false;
    return true;
  }

  private poseMsg(at: number, p: number[], q: number[], rs: number[], armed: boolean, paused: boolean) {
    const base = { t: 's', p: p.map((v) => Math.round(v * 1000) / 1000), q: q.map((v) => Math.round(v * 10000) / 10000), a: armed ? 1 : 0 };
    this.lastP = base.p; this.lastQ = base.q; this.lastR = rs; this.lastA = armed;
    // v1 relays relay one mean rpm and drop unknown fields
    this.send(this.relayV >= 2 ? { ...base, r: rs, c: Math.round(at), h: paused ? 1 : 0 } : { ...base, r: Math.round(rs.reduce((s, x) => s + x, 0) / 4) });
  }

  sendMap(map: string) {
    if (this.spectating || this.mapLocked) return;
    if (this.joined) this.joined.me.map = map;
    if (isLocalMapId(map) || !MAP_ID_RE.test(map)) return; // a pilot's from-disk maps stay theirs
    this.updateMap(map);
    this.send({ t: 'map', map });
  }
  sendLap(lap: number, last: number, best: number) {
    if (this.connected && !this.spectating) this.send({ t: 'lap', lap, last, best: Number.isFinite(best) ? best : 0 });
  }

  openHeat(laps: number) {
    if (!this.supportsHeats || this.heatHost !== this.myId || this.mapLocked || !this.map
      || !Number.isInteger(laps) || laps < 1 || laps > MAX_HEAT_LAPS) return;
    this.syncHeatClock();
    this.send({ t: 'heat_open', map: this.map, laps });
  }

  clearHeatResults() {
    if (this.supportsHeats && this.heat && this.heatHost === this.myId) this.send({ t: 'heat_clear', id: this.heat.id });
  }

  setHeatReady(ready: boolean) {
    if (!this.supportsHeats || this.spectating || this.heat?.phase !== 'ready' || !this.myHeatRacer) return;
    this.syncHeatClock();
    this.send({ t: 'heat_ready', id: this.heat.id, ready });
  }

  forfeitHeat() {
    if (this.supportsHeats && this.heat && this.myHeatRacer) this.send({ t: 'heat_forfeit', id: this.heat.id });
  }

  /** Submit one completed course lap, deduplicated by heat id / lap number across reconnects. */
  sendHeatLap(lastSeconds: number, now = this.deps.now()) {
    const h = this.heat, r = this.myHeatRacer;
    if (!this.active || this.spectating || !h || !r || r.dnf || r.finishMs !== null || this.heatPhase(now) !== 'running') return;
    const lastMs = Math.round(lastSeconds * 1000);
    const lap = r.laps + this.pendingHeatLaps.length + 1;
    if (!Number.isFinite(lastMs) || lastMs <= 0 || lastMs > HEAT_DURATION_MS || lap > h.laps) return;
    this.pendingHeatLaps.push({ id: h.id, lap, lastMs, sentAt: null });
    this.flushHeatLaps(now);
  }

  private flushHeatLaps(now = this.deps.now()) {
    const lap = this.pendingHeatLaps[0];
    // The countdown clock is an estimate. The relay only accepts laps once it confirms the start.
    if (!lap || !this.supportsHeats || !this.heatSnapshot || this.spectating || this.heat?.phase !== 'running'
      || lap.id !== this.heat.id || this.myHeatRacer?.laps !== lap.lap - 1
      || (lap.sentAt !== null && now - lap.sentAt < PING_EVERY_MS)) return;
    lap.sentAt = now;
    this.send({ t: 'heat_lap', id: lap.id, lap: lap.lap, lastMs: lap.lastMs });
  }

  setRole(role: RoomRole) {
    if (this.supportsHeats && this.role !== role) this.send({ t: 'role', role, ...(!this.map && this.joined ? { map: this.joined.me.map } : {}) });
  }

  selectSpectatorPilot(id: number) {
    const peer = this.peers.get(id);
    if (!peer || peer.info.role === 'spectator' || this.spectatorPilotId === id) return;
    this.spectatorPilotId = id;
    this.changed();
  }

  setSpectatorCamera(camera: 'chase' | 'orbit') {
    if (this.spectatorCamera === camera) return;
    this.spectatorCamera = camera;
    this.changed();
  }

  /** Interpolated pose of a peer at (now - delay); null if nothing received recently. Between two
   *  samples the result is written into `out` when one is given (a renderer calling this for every
   *  peer every frame passes its own), else into a new object. A held sample is returned as is. */
  poseOf(peer: Peer, now: number, out?: PeerPose): PeerPose | null {
    const ps = peer.poses;
    if (!ps.length || now - ps[ps.length - 1].at > 3000) return null;
    const t = now - INTERP_DELAY_MS;
    if (t <= ps[0].at) return ps[0];
    for (let i = ps.length - 1; i > 0; i--) {
      const a = ps[i - 1], b = ps[i];
      if (t >= a.at) {
        if (t >= b.at) return b; // no newer sample yet: hold
        const u = (t - a.at) / Math.max(1, b.at - a.at);
        const o = out ?? { at: 0, p: [0, 0, 0], q: [0, 0, 0, 0], r: [0, 0, 0, 0], a: 0, h: 0 };
        // shortest-path nlerp for the quaternion
        const d = a.q[0] * b.q[0] + a.q[1] * b.q[1] + a.q[2] * b.q[2] + a.q[3] * b.q[3];
        const s = d < 0 ? -1 : 1;
        const q0 = a.q[0] + (s * b.q[0] - a.q[0]) * u, q1 = a.q[1] + (s * b.q[1] - a.q[1]) * u;
        const q2 = a.q[2] + (s * b.q[2] - a.q[2]) * u, q3 = a.q[3] + (s * b.q[3] - a.q[3]) * u;
        const n = Math.hypot(q0, q1, q2, q3) || 1;
        o.q[0] = q0 / n; o.q[1] = q1 / n; o.q[2] = q2 / n; o.q[3] = q3 / n;
        for (let k = 0; k < 3; k++) o.p[k] = a.p[k] + (b.p[k] - a.p[k]) * u;
        o.r.length = a.r.length;
        for (let k = 0; k < a.r.length; k++) o.r[k] = a.r[k] + (b.r[k] - a.r[k]) * u;
        o.at = t; o.a = b.a; o.h = b.h;
        return o;
      }
    }
    return ps[ps.length - 1];
  }
}
