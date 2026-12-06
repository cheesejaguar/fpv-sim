// Platform-independent multiplayer room logic (relay + roster + shared map), used by the Cloudflare
// Durable Object in index.ts and unit-tested directly. The server is a relay: each pilot's own
// browser runs the full simulation (physics + Betaflight); peers only exchange compact pose updates.
import { cleanDisplayName } from './sanitize';
import { HEAT_COUNTDOWN_MS, HEAT_DURATION_MS, HEAT_PROTOCOL, MAX_HEAT_LAPS, PROTOCOL } from '../../src/net/protocol';
import type { HeatRacer, HeatState, RoomRole } from '../../src/net/protocol';

export const MAX_PLAYERS = 8;          // pilots who said hello
export const MAX_SPECTATORS = 4;
export const MAX_SOCKETS = MAX_PLAYERS + MAX_SPECTATORS;
export const MAX_MSG_BYTES = 1024;
export const RATE_LIMIT_PER_S = 40;    // client sends 30 Hz state + occasional control messages
export const NAME_MAX = 20;
export const ROOM_NAME_MAX = 32;
export const HELLO_TIMEOUT_MS = 10_000;
export const MAP_COOLDOWN_MS = 5_000;  // at most one map change per room per 5 s
export { PROTOCOL };
export const HEAT_RECONNECT_MS = 45_000;
// Answered by the runtime itself (DurableObjectState.setWebSocketAutoResponse), so keepalive pings
// never wake a hibernated room. Fixed strings: the client times the round trip itself.
export const PING = '{"t":"ping"}';
export const PONG = '{"t":"pong"}';

/** v: the pilot's protocol version (1 = clients from before versions existed). */
export interface PlayerInfo { id: number; name: string; color: string; frame: string; v: number; role?: 'spectator' }

/** Set by the room's first pilot (the host): display name and whether it is listed in the browser.
 *  owner: hashed client IP of the host (caps listed rooms per client; never shown). */
export interface RoomMeta { name: string; public: boolean; host: string; owner?: string }

/** A socket's hibernation attachment: enough to rebuild the roster silently after the room wakes. */
export interface SockState { at: number; ip?: string; info?: PlayerInfo; nextId?: number; resume?: string }

/** What one message changed, so the Durable Object persists / reports only real changes. */
export interface MsgResult { joined: PlayerInfo | null; left: PlayerInfo | null; mapChanged: string | null; metaChanged: boolean; roleChanged?: boolean; dropped?: boolean }

/** Minimal socket surface the core needs (a Cloudflare WebSocket satisfies it). */
export interface Sock { send(data: string): void; close(code?: number, reason?: string): void }

interface Conn { sock: Sock; info: PlayerInfo | null; tokens: number; lastRefill: number; at: number; ip: string; resume?: string }
interface Racer extends Omit<HeatRacer, 'connected'> { resume?: string; disconnectedAt: number | null; totalMs: number }
interface Heat extends Omit<HeatState, 'racers'> { racers: Racer[] }
export interface SavedHeat { heat: Heat | null; lastId: number; nextId: number }

// ---------- message validation ----------
const num = (v: unknown, lim = 1e7): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= lim;
const vec = (v: unknown, n: number, lim = 1e7): v is number[] => Array.isArray(v) && v.length === n && v.every((x) => num(x, lim));
// never JS prototype member names, never a pilot's own from-disk map ("local-…", not shareable)
export const MAP_RE = /^(?!(?:__proto__|constructor|prototype)$)(?!local-)[a-z0-9_-]{1,24}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const FRAME_RE = /^[a-z0-9_-]{1,12}$/i;
const OWNER_RE = /^[0-9a-f]{8,64}$/;
const RESUME_RE = /^[0-9a-f]{32}$/;
const validResume = (v: unknown): v is string => typeof v === 'string' && RESUME_RE.test(v);

export function sanitizeName(s: unknown): string { return cleanDisplayName(s, NAME_MAX) || 'Pilot'; }
export function sanitizeRoomName(s: unknown): string { return cleanDisplayName(s, ROOM_NAME_MAX); }

const validInfo = (i: any): i is PlayerInfo => !!i && Number.isInteger(i.id) && i.id > 0 && typeof i.name === 'string' && typeof i.color === 'string' && typeof i.frame === 'string';
export const validMeta = (m: any): m is RoomMeta => !!m && typeof m.name === 'string' && typeof m.public === 'boolean' && typeof m.host === 'string';

const noChange = (): MsgResult => ({ joined: null, left: null, mapChanged: null, metaChanged: false });

export class RoomCore {
  private conns = new Map<Sock, Conn>();
  private nextIdV = 1;
  private lastMapChange = -Infinity;
  private heat: Heat | null = null;
  private lastHeatId = -1;
  private heatRevisionV = 0;
  map: string | null = null;
  meta: RoomMeta | null = null;
  constructor(private now: () => number = () => Date.now(), initialMap: string | null = null) { this.map = initialMap; }

  /** raw sockets (hello'd or not) */
  get size() { return this.conns.size; }
  get nextId() { return this.nextIdV; }
  get heatRevision() { return this.heatRevisionV; }
  private get heatLocked() { return this.heat !== null && this.heat.phase !== 'finished'; }
  private get heatActive() { return this.heat?.phase === 'countdown' || this.heat?.phase === 'running'; }
  private get heatHost() {
    return this.players().reduce<number | null>((first, p) =>
      p.v >= HEAT_PROTOCOL && (first === null || p.id < first) ? p.id : first, null);
  }

  /** Directory entry for the server browser, or null if the room is private or empty. */
  listing(code: string): { code: string; name: string; map: string | null; players: number; max: number; host: string; owner?: string } | null {
    const n = this.players().length;
    if (!this.meta?.public || n === 0) return null;
    return { code, name: this.meta.name, map: this.map, players: n, max: MAX_PLAYERS, host: this.meta.host, ...(this.meta.owner ? { owner: this.meta.owner } : {}) };
  }
  private roster(): PlayerInfo[] { return [...this.conns.values()].flatMap((c) => (c.info ? [c.info] : [])); }
  players(): PlayerInfo[] { return this.roster().filter((p) => p.role !== 'spectator'); }
  private spectators() { return this.roster().filter((p) => p.role === 'spectator').length; }

  /** A socket connected. The role (and its capacity check) is known after hello. */
  open(sock: Sock, at = this.now(), ip = ''): boolean {
    // half-open connections that never say hello are swept after HELLO_TIMEOUT_MS: "try again later"
    // Leave one handshake slot for a racer replacing a connection the relay still sees as open.
    const canReplace = this.heatActive && this.heat!.racers.some((r) => r.resume && !r.dnf && r.finishMs === null);
    if (this.conns.size >= MAX_SOCKETS + Number(canReplace)) { this.bye(sock, 1013, 'room busy'); return false; }
    this.conns.set(sock, { sock, info: null, tokens: RATE_LIMIT_PER_S, lastRefill: this.now(), at, ip: OWNER_RE.test(ip) ? ip : '' });
    return true;
  }

  /** Re-register a socket that survived hibernation, from its attachment: same id, no join broadcast,
   *  no second welcome (the pilot never noticed the room went to sleep). */
  restore(sock: Sock, st: unknown): void {
    const s = (st && typeof st === 'object' ? st : {}) as Partial<SockState>;
    const info = validInfo(s.info) ? { ...s.info, v: Number.isInteger(s.info.v) ? s.info.v : 1 } : null;
    this.conns.set(sock, { sock, info, tokens: RATE_LIMIT_PER_S, lastRefill: this.now(), at: num(s.at, 1e15) ? s.at : this.now(),
      ip: typeof s.ip === 'string' && OWNER_RE.test(s.ip) ? s.ip : '', resume: validResume(s.resume) ? s.resume : undefined });
    if (info) this.nextIdV = Math.max(this.nextIdV, info.id + 1);
    if (Number.isInteger(s.nextId)) this.nextIdV = Math.max(this.nextIdV, s.nextId!);
  }

  /** Attachment to store for a socket (call after its hello was accepted). */
  state(sock: Sock): SockState | null {
    const c = this.conns.get(sock);
    return c ? { at: c.at, ...(c.ip ? { ip: c.ip } : {}), ...(c.info ? { info: c.info } : {}),
      ...(c.resume ? { resume: c.resume } : {}), nextId: this.nextIdV } : null;
  }

  /** Socket gone. Returns the pilot who left (null if it never said hello or was unknown). */
  close(sock: Sock, forfeit = false): PlayerInfo | null {
    const c = this.conns.get(sock);
    if (!c) return null;
    this.conns.delete(sock);
    if (c.info) {
      this.broadcast({ t: 'leave', id: c.info.id }, sock, c.info.role === 'spectator' ? HEAT_PROTOCOL : 1);
      const racer = this.heat?.racers.find((p) => p.id === c.info!.id);
      if (racer && this.heatActive && racer.disconnectedAt === null) {
        racer.disconnectedAt = this.now();
        if ((forfeit || !racer.resume) && racer.finishMs === null) {
          racer.dnf = true;
          this.finishHeat(racer.disconnectedAt);
        }
      }
      this.refreshReady();
      this.updateHeat();
    }
    return c.info;
  }

  /** Close a socket from our side (oversized message, room full at hello, hello timeout). tell: send
   *  a last {t:'bye'} first, so the client can act at once (the close handshake itself can take
   *  seconds to reach its onclose); never for abuse such as oversized messages. */
  drop(sock: Sock, code: number, reason: string, tell = false): PlayerInfo | null {
    const left = this.close(sock);
    if (tell) this.bye(sock, code, reason);
    else try { sock.close(code, reason); } catch { /* already closed */ }
    return left;
  }
  private bye(sock: Sock, code: number, reason: string) {
    this.send(sock, { t: 'bye', code, msg: reason });
    try { sock.close(code, reason); } catch { /* already closed */ }
  }

  /** Close sockets that have not said hello within HELLO_TIMEOUT_MS. Returns how many were closed. */
  sweep(t = this.now()): number {
    let n = 0;
    for (const c of [...this.conns.values()]) if (!c.info && t - c.at >= HELLO_TIMEOUT_MS) { this.drop(c.sock, 4008, 'hello timeout', true); n++; }
    this.advanceHeat(t);
    return n;
  }
  /** When the next un-hello'd socket times out (ms epoch), or null. */
  helloDeadline(): number | null {
    let d: number | null = null;
    for (const c of this.conns.values()) if (!c.info) d = Math.min(d ?? Infinity, c.at + HELLO_TIMEOUT_MS);
    return d;
  }

  /** The room emptied: forget its map, name and visibility so a new host can set them. */
  reset(): void {
    this.map = null; this.meta = null; this.nextIdV = 1; this.lastMapChange = -Infinity;
    this.heat = null; this.lastHeatId = -1; this.heatRevisionV++;
  }

  savedHeat(): SavedHeat {
    const heat = this.heat ? { ...this.heat, racers: this.heat.racers.map((r) => ({ ...r })) } : null;
    return { heat, lastId: this.lastHeatId, nextId: this.nextIdV };
  }
  restoreHeat(saved: SavedHeat) {
    this.heat = saved.heat; this.lastHeatId = saved.lastId;
    this.nextIdV = Math.max(this.nextIdV, saved.nextId);
    const h = this.heat;
    if (!h || h.phase === 'finished') return;
    const pilots = new Set(this.players().map((p) => p.id));
    const now = this.now();
    let changed = false;
    if (h.phase === 'ready') {
      const previous = new Set(h.racers.map((r) => r.id));
      this.refreshReady(now);
      changed = h.phase !== 'ready' || h.racers.length !== previous.size || h.racers.some((r) => !previous.has(r.id));
    } else {
      for (const r of h.racers) {
        if (r.dnf || r.finishMs !== null) continue;
        if (pilots.has(r.id) && r.disconnectedAt !== null) {
          r.disconnectedAt = null;
          changed = true;
        } else if (!pilots.has(r.id) && r.disconnectedAt === null) {
          r.disconnectedAt = now;
          if (!r.resume) r.dnf = true;
          changed = true;
        }
      }
      if (changed) this.finishHeat(now);
    }
    if (changed) this.updateHeat();
  }

  heatDeadline(): number | null {
    if (!this.heat) return null;
    if (this.heat.phase === 'countdown') return this.heat.startAt;
    if (this.heat.phase !== 'running') return null;
    let at = this.heat.endAt!;
    for (const r of this.heat.racers) if (r.disconnectedAt !== null && !r.dnf && r.finishMs === null) {
      at = Math.min(at, r.disconnectedAt + HEAT_RECONNECT_MS);
    }
    return at;
  }

  /** Handle one text message. */
  message(sock: Sock, raw: string): MsgResult {
    const res = noChange();
    const c = this.conns.get(sock);
    if (!c) return res;
    // checked before anything is parsed or stored; never answered, the connection just ends
    if (raw.length > MAX_MSG_BYTES) { res.left = this.drop(sock, 1009, 'message too big'); res.dropped = true; return res; }
    // token bucket rate limit
    const t = this.now();
    c.tokens = Math.min(RATE_LIMIT_PER_S, c.tokens + ((t - c.lastRefill) / 1000) * RATE_LIMIT_PER_S);
    c.lastRefill = t;
    if (c.tokens < 1) return res; // silently drop excess (state is superseded by the next one anyway)
    c.tokens -= 1;
    let m: any;
    try { m = JSON.parse(raw); } catch { this.err(sock, 'bad json'); return res; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') { this.err(sock, 'bad message'); return res; }

    this.advanceHeat(t);
    if (m.t === 'hello') {
      if (c.info) return res; // a repeated hello changes nothing (and costs nothing)
      const v = Number.isInteger(m.v) && m.v > 0 && m.v < 1000 ? m.v : 1;
      const resume: string | undefined = v >= HEAT_PROTOCOL && validResume(m.resume) ? m.resume : undefined;
      const racer = this.heatActive && resume ? this.heat?.racers.find((r) => r.resume === resume && !r.dnf && r.finishMs === null) : undefined;
      const spectator = v >= HEAT_PROTOCOL && (m.role === 'spectator' || (this.heatActive && !racer));
      if (spectator ? this.spectators() >= MAX_SPECTATORS : !racer && this.pilotsAndReservations() >= MAX_PLAYERS) {
        this.drop(sock, spectator ? 4002 : 4001, spectator ? 'spectator slots full' : 'room full', true);
        res.dropped = true;
        return res;
      }
      if (!spectator && racer) {
        const prior = [...this.conns.values()].find((other) => other.info?.id === racer.id);
        if (prior) {
          this.conns.delete(prior.sock);
          this.bye(prior.sock, 4003, 'connection resumed elsewhere');
        }
      }
      const info: PlayerInfo = {
        id: !spectator && racer ? racer.id : this.nextIdV++,
        name: sanitizeName(m.name),
        color: typeof m.color === 'string' && COLOR_RE.test(m.color) ? m.color.toLowerCase() : '#39b6ff',
        frame: typeof m.frame === 'string' && FRAME_RE.test(m.frame) ? m.frame : '5in',
        v,
        ...(spectator ? { role: 'spectator' } : {}),
      };
      if (!spectator && !this.map && typeof m.map === 'string' && MAP_RE.test(m.map)) { this.map = m.map; res.mapChanged = this.map; }
      // the first pilot to describe the room (normally its creator) names it and picks visibility
      if (!spectator && !this.meta && m.room && typeof m.room === 'object') {
        this.meta = { name: sanitizeRoomName(m.room.name) || `${info.name}'s room`, public: m.room.public === true, host: info.name, ...(c.ip ? { owner: c.ip } : {}) };
        res.metaChanged = true;
      }
      c.info = info; res.joined = info;
      if (racer && !spectator) {
        c.resume = resume;
        racer.disconnectedAt = null;
      } else if (!racer && resume && ![...this.conns.values()].some((other) => other.resume === resume)) c.resume = resume;
      this.send(sock, { t: 'welcome', id: info.id, v: PROTOCOL, map: this.map,
        players: (v >= HEAT_PROTOCOL ? this.roster() : this.players()).filter((p) => p.id !== info.id),
        ...(spectator ? { role: 'spectator' } : {}) });
      this.broadcast({ t: 'join', player: info }, sock, spectator ? HEAT_PROTOCOL : 1);
      if (res.mapChanged) this.broadcast({ t: 'map', map: this.map, by: info.id }, sock);
      this.refreshReady();
      if (v >= HEAT_PROTOCOL) this.updateHeat();
      return res;
    }
    if (!c.info) { this.err(sock, 'say hello first'); return res; }
    const id = c.info.id;
    switch (m.t) {
      case 's': { // pose: position (m), quaternion, rpm (per motor, or one mean from v1 clients), armed
        if (c.info.role === 'spectator') return res;
        if (!vec(m.p, 3, 1e5) || !vec(m.q, 4, 2) || !(num(m.r, 1e6) || vec(m.r, 4, 1e6)) || (m.a !== 0 && m.a !== 1)) return res;
        // v2: sender clock (ms) so receivers can time poses by when they were sampled, and paused
        const clock = num(m.c, 1e13) ? m.c : undefined, paused = m.h === 1 ? 1 : 0;
        const mean = typeof m.r === 'number' ? m.r : (m.r as number[]).reduce((s, x) => s + Math.abs(x), 0) / 4;
        this.broadcastPose({ t: 's', id, p: m.p, q: m.q, r: m.r, a: m.a, ...(clock !== undefined ? { c: clock } : {}), h: paused }, { t: 's', id, p: m.p, q: m.q, r: Math.round(mean), a: m.a }, sock);
        return res;
      }
      case 'map':
        if (typeof m.map !== 'string' || !MAP_RE.test(m.map) || m.map === this.map) return res;
        if (c.info.role === 'spectator' || this.heatLocked) {
          if (this.map) this.send(sock, { t: 'map', map: this.map, by: 0 });
          this.err(sock, this.heatLocked ? 'The heat has a fixed map.' : 'Spectators cannot change the room map.');
          return res;
        }
        if (t - this.lastMapChange < MAP_COOLDOWN_MS) {
          // flood guard: refused, and the sender is told which map the room is still flying
          if (this.map) this.send(sock, { t: 'map', map: this.map, by: 0 });
          this.err(sock, 'map changes are limited to one every 5 s');
          return res;
        }
        this.map = m.map; this.lastMapChange = t;
        this.broadcast({ t: 'map', map: this.map, by: id }, null);
        res.mapChanged = this.map;
        return res;
      case 'lap':
        if (c.info.role === 'spectator') return res;
        if (!num(m.lap, 1e6) || !num(m.last, 1e6) || !num(m.best, 1e7)) return res;
        this.broadcast({ t: 'lap', id, lap: m.lap, last: m.last, best: m.best }, sock);
        return res;
      case 'role':
        if (c.info.v >= HEAT_PROTOCOL && (m.role === 'pilot' || m.role === 'spectator')) {
          if (this.changeRole(c, c.info, m.role)) {
            res.roleChanged = true;
            if (m.role === 'pilot' && !this.map && typeof m.map === 'string' && MAP_RE.test(m.map)) {
              this.map = m.map; res.mapChanged = this.map;
              this.broadcast({ t: 'map', map: this.map, by: id }, null);
            }
          }
        }
        return res;
      case 'heat_clock':
        if (c.info.v >= HEAT_PROTOCOL && num(m.c, 1e15) && m.c >= 0) this.send(sock, { t: 'heat_clock', c: m.c, now: t });
        return res;
      case 'heat_open':
      case 'heat_clear':
      case 'heat_ready':
      case 'heat_lap':
      case 'heat_forfeit':
        if (c.info.v >= HEAT_PROTOCOL && c.info.role !== 'spectator') this.heatMessage(c.info, m, t);
        return res;
      case 'ping': // v1 clients (the runtime answers the fixed v2 ping before it gets here)
        if (num(m.c, 1e15)) this.send(sock, { t: 'pong', c: m.c });
        else if (raw === PING) this.send(sock, JSON.parse(PONG));
        return res;
      default:
        this.err(sock, 'unknown type');
        return res;
    }
  }

  private pilotsAndReservations() {
    const reserved = this.heatActive ? this.heat!.racers.filter((r) =>
      r.disconnectedAt !== null && !r.dnf && r.finishMs === null && r.resume !== undefined).length : 0;
    return this.players().length + reserved;
  }

  private changeRole(c: Conn, info: PlayerInfo, role: RoomRole): boolean {
    if ((info.role ?? 'pilot') === role) return false;
    const spectator = role === 'spectator';
    const racer = this.heat?.racers.find((r) => r.id === info.id);
    if (this.heatActive && (!spectator || (racer && !racer.dnf && racer.finishMs === null))) {
      this.err(c.sock, 'You can change roles when your heat is over.');
      return false;
    }
    if (spectator ? this.spectators() >= MAX_SPECTATORS : this.pilotsAndReservations() >= MAX_PLAYERS) {
      this.err(c.sock, spectator ? 'The spectator slots are full.' : 'The pilot slots are full.');
      return false;
    }
    if (spectator) {
      info.role = 'spectator';
      // Legacy clients only see pilots. New clients receive the updated roster entry.
      for (const other of this.conns.values()) if (other.info && other.info.v < HEAT_PROTOCOL) {
        this.send(other.sock, { t: 'leave', id: info.id });
      }
    } else delete info.role;
    this.send(c.sock, { t: 'role', role });
    this.broadcast({ t: 'join', player: info }, c.sock, spectator ? HEAT_PROTOCOL : 1);
    this.refreshReady();
    this.updateHeat();
    return true;
  }

  private refreshReady(t = this.now()) {
    const h = this.heat;
    if (h?.phase !== 'ready') return;
    const previous = new Map(h.racers.map((r) => [r.id, r]));
    h.racers = [...this.conns.values()].flatMap(({ info, resume }) => {
      if (!info || info.role === 'spectator' || info.v < HEAT_PROTOCOL) return [];
      return [previous.get(info.id) ?? { id: info.id, name: info.name, color: info.color, ready: false, laps: 0,
        bestMs: null, splitMs: null, finishMs: null, dnf: false, disconnectedAt: null, totalMs: 0, resume }];
    });
    if (h.racers.length && h.racers.every((r) => r.ready)) {
      h.phase = 'countdown';
      h.startAt = t + HEAT_COUNTDOWN_MS;
      h.endAt = h.startAt + HEAT_DURATION_MS;
    }
  }

  private heatMessage(info: PlayerInfo, m: any, t: number) {
    const h = this.heat;
    if (m.t === 'heat_open') {
      if (info.id !== this.heatHost || this.heatLocked || !this.map || m.map !== this.map
        || !Number.isInteger(m.laps) || m.laps < 1 || m.laps > MAX_HEAT_LAPS) return;
      this.lastHeatId = Math.max(t, this.lastHeatId + 1);
      this.heat = { id: this.lastHeatId, map: this.map, laps: m.laps, phase: 'ready', startAt: null, endAt: null, racers: [] };
      this.refreshReady(t);
      this.updateHeat();
      return;
    }
    if (!h || m.id !== h.id) return;
    if (m.t === 'heat_clear' && info.id === this.heatHost && (h.phase === 'ready' || h.phase === 'finished')) {
      this.heat = null;
      this.updateHeat(true);
      return;
    }
    const r = h.racers.find((p) => p.id === info.id);
    if (!r) return;
    if (m.t === 'heat_ready' && h.phase === 'ready' && typeof m.ready === 'boolean' && r.ready !== m.ready) {
      r.ready = m.ready;
      this.refreshReady(t);
    } else if (m.t === 'heat_forfeit' && this.heatActive && !r.dnf && r.finishMs === null) {
      r.dnf = true;
      this.finishHeat(t);
    } else if (m.t === 'heat_lap' && h.phase === 'running' && !r.dnf && r.finishMs === null) {
      const elapsed = t - h.startAt!;
      if (m.lap !== r.laps + 1 || !Number.isInteger(m.lastMs) || m.lastMs <= 0
        || m.lastMs > HEAT_DURATION_MS || r.totalMs + m.lastMs > elapsed + 500) return;
      r.laps++;
      r.splitMs = elapsed;
      r.totalMs += m.lastMs;
      r.bestMs = Math.min(r.bestMs ?? Infinity, m.lastMs);
      if (r.laps === h.laps) r.finishMs = elapsed;
      this.finishHeat(t);
    } else return;
    this.updateHeat();
  }

  private advanceHeat(t: number) {
    const h = this.heat;
    if (!h || !this.heatActive) return;
    let changed = false;
    if (h.phase === 'countdown' && t >= h.startAt!) { h.phase = 'running'; changed = true; }
    for (const r of h.racers) {
      if (r.dnf || r.finishMs !== null) continue;
      if (t >= h.endAt! || (r.disconnectedAt !== null && t >= r.disconnectedAt + HEAT_RECONNECT_MS)) {
        r.dnf = true;
        changed = true;
      }
    }
    if (changed) {
      this.finishHeat(t);
      this.updateHeat();
    }
  }

  private finishHeat(t: number) {
    const h = this.heat!;
    if (h.racers.every((r) => r.dnf || r.finishMs !== null)) {
      h.phase = 'finished';
      h.endAt = Math.max(h.startAt!, Math.min(t, h.endAt!));
    }
  }

  private updateHeat(persist = this.heat !== null) {
    if (persist) this.heatRevisionV++;
    const h = this.heat;
    const pilots = new Set(this.players().map((p) => p.id));
    const racers = h?.racers.map(({ resume: _resume, disconnectedAt: _disconnected, totalMs: _total, ...r }) =>
      ({ ...r, connected: pilots.has(r.id) }));
    racers?.sort((a, b) => Number(a.dnf) - Number(b.dnf)
      || (a.finishMs ?? Infinity) - (b.finishMs ?? Infinity)
      || b.laps - a.laps || (a.splitMs ?? Infinity) - (b.splitMs ?? Infinity) || a.id - b.id);
    this.broadcast({ t: 'heat', heat: h ? { ...h, racers } : null, host: this.heatHost, now: this.now() }, null, HEAT_PROTOCOL);
  }

  private send(sock: Sock, msg: object) { try { sock.send(JSON.stringify(msg)); } catch { /* socket gone */ } }
  private err(sock: Sock, msg: string) { this.send(sock, { t: 'error', msg }); }
  private broadcast(msg: object, except: Sock | null, minVersion = 1) {
    const s = JSON.stringify(msg);
    for (const c of this.conns.values()) if (c.sock !== except && c.info && c.info.v >= minVersion) { try { c.sock.send(s); } catch { /* ignore */ } }
  }
  /** Poses go out in the receiver's protocol: v1 clients only understand one mean rpm. */
  private broadcastPose(v2: object, v1: object, except: Sock) {
    let s2: string | null = null, s1: string | null = null;
    for (const c of this.conns.values()) {
      if (c.sock === except || !c.info) continue;
      const s = c.info.v >= 2 ? (s2 ??= JSON.stringify(v2)) : (s1 ??= JSON.stringify(v1));
      try { c.sock.send(s); } catch { /* ignore */ }
    }
  }
}

// ---------- origin allow-list ----------
const patterns = new Map<string, RegExp | null>();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Compile one allow-list entry. Without "*" it is an exact origin (any scheme, e.g. the desktop
 *  build's "app://fpv-sim"). http(s) entries may use "*" for part of ONE host label ([a-z0-9-]+:
 *  "https://fpv-sim-*-team.vercel.app") or for the port ("http://localhost:*"). A "*" that is a whole
 *  label, or sits in the registrable domain ("https://*.vercel.app", "https://x.*.app"), would admit
 *  other people's sites, so such entries are refused (they match nothing). */
export function originPattern(entry: string): RegExp | null {
  const a = entry.trim().toLowerCase();
  if (!a.includes('*')) return a ? new RegExp(`^${esc(a)}$`) : null;
  const m = /^(https?):\/\/([a-z0-9.*-]+)(?::(\d{1,5}|\*))?$/.exec(a);
  if (!m) return null;
  const labels = m[2].split('.');
  if (labels.some((l) => !l || /^\**$/.test(l))) return null;
  if (labels.length > 1 && labels.slice(-2).some((l) => l.includes('*'))) return null;
  const host = labels.map((l) => l.split('*').map(esc).join('[a-z0-9-]+')).join('\\.');
  const port = m[3] === undefined ? '' : m[3] === '*' ? ':\\d{1,5}' : `:${m[3]}`;
  return new RegExp(`^${m[1]}://${host}${port}$`);
}

export function originAllowed(origin: string | null, allowList: string[]): boolean {
  if (!origin || origin.length > 256) return false;
  const o = origin.toLowerCase();
  return allowList.some((a) => {
    if (!patterns.has(a)) patterns.set(a, originPattern(a));
    return patterns.get(a)?.test(o) ?? false;
  });
}
