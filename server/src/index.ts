// Cloudflare Worker + Durable Objects for FPV Sim live multiplayer.
//   GET /room/:CODE  (WebSocket upgrade)  -> Durable Object "Room" named by the code
//   GET /rooms                             -> public room directory (server browser), JSON, CORS
//   GET /leaderboard?map=&course=&class=   -> a global lap leaderboard, JSON, CORS
//   GET /leaderboard/entry/:id             -> one entry, its track, rank and board top 5 (share links), JSON, CORS
//   POST /leaderboard                      -> submit a lap with its replay (allowed origins only)
//   GET /leaderboard/weekly[/:week]         -> current or archived weekly time trial and standings
//   POST /leaderboard/weekly/:week          -> submit a lap to the named UTC week
//   GET /leaderboard/:id/replay            -> an entry's replay (.fpvreplay), CORS, cached
//   DELETE /leaderboard/:id                -> remove an entry (Authorization: Bearer ADMIN_TOKEN)
//   /maps, /maps/u-…[/package.zip|/preview|/report|/status] -> published user maps (mapStore.ts)
//   GET /health                            -> "ok"
// Each room is one Durable Object instance using the WebSocket Hibernation API, so idle rooms cost
// nothing: keepalive pings are answered by the runtime without waking the object, and a room's
// alarm runs only for public rooms (directory heartbeat) and for sockets that still owe a hello.
// Public rooms report to a single "Lobby" Durable Object when pilots join or leave (debounced) and on
// the heartbeat. Lap leaderboards live in one "Leaderboard" Durable Object (SQLite). The relay,
// directory and leaderboard logic live in roomCore.ts, lobbyCore.ts and leaderboardCore.ts
// (platform-independent, unit-tested).
import { decide, Entry, entryView, MAX_BODY_BYTES, MAX_POST_BYTES, packLap, parseQuery, parseSubmission, rankOf, ranked, SubmitLimiter, toPublic, trackKey, unpackLap } from './leaderboardCore';
import { HEARTBEAT_MS, LobbyCore, RoomListing } from './lobbyCore';
import { checkReplay } from './replayCheck';
import { MAX_REPLAY_BYTES, REPLAY_MIME } from './replayFormat';
import { isMapsPath, mapsRoute } from './mapStore';
import { MAP_RE, MAX_MSG_BYTES, originAllowed, PING, PONG, RoomCore, SavedHeat, Sock, SockState, validMeta } from './roomCore';
import { weeklyEventAt, weeklyEventById, weeklyMatch, weeklyOpen } from './weeklyCore';
// the user-map index Durable Object (mapStore.ts), exported here as the runtime requires
export { MapIndex } from './mapStore';

export interface Env {
  ROOMS: DurableObjectNamespace;
  LOBBY: DurableObjectNamespace;
  LEADERBOARD: DurableObjectNamespace;
  /** comma-separated origins / patterns, see originPattern() in roomCore.ts */
  ALLOWED_ORIGINS: string;
  /** optional Workers Rate Limiting binding: room connections per client IP */
  RATE_LIMITER?: RateLimit;
  /** optional KV namespace: a key "code:ABCDE" or "ip:203.0.113.7" refuses that room / client */
  DENYLIST?: KVNamespace;
  /** optional secret: salt for the hashed client IPs (listed rooms per client, leaderboard entries) */
  IP_SALT?: string;
  /** optional secret: enables DELETE /leaderboard/:id and DELETE /maps/:id (removal requests, moderation) */
  ADMIN_TOKEN?: string;
  /** user maps (mapStore.ts): the R2 bucket with packages and previews, and the metadata index; without them /maps answers 503 */
  USER_MAPS?: R2Bucket;
  MAP_INDEX?: DurableObjectNamespace;
}

const CODE_RE = /^[A-Z0-9]{4,8}$/;
// (not exported: every export of a Worker's main module must be a handler or a Durable Object class)
const ROOMS_CACHE_MS = 3_000;   // GET /rooms: one lobby read per isolate per 3 s
const REPORT_URGENT_MS = 1_000; // join / leave reach the directory at once (at most 1/s)
const REPORT_MIN_MS = 5_000;    // other changes (map) at most every 5 s

function allowList(env: Env): string[] { return (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean); }

function cors(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('Origin');
  return origin && originAllowed(origin, allowList(env))
    ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin', 'Cross-Origin-Resource-Policy': 'cross-origin' }
    : { 'Vary': 'Origin' };
}

const lobbyStub = (env: Env) => env.LOBBY.get(env.LOBBY.idFromName('global'));

/** Hashed client IP: lets the directory cap rooms per client without storing addresses. */
async function hashIp(ip: string, salt = 'fpv-sim-rooms'): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}|${ip}`));
  return [...new Uint8Array(d).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Any of these denylist keys present ("code:ABCDE", "ip:203.0.113.7")? */
async function denied(kv: KVNamespace, keys: string[]): Promise<boolean> {
  try {
    return (await Promise.all(keys.map((k) => kv.get(k, { cacheTtl: 60 })))).some((v) => v !== null);
  } catch { return false; } // the denylist is best-effort: never take the relay down with it
}

// GET /rooms is polled by every open server browser (10 s); keep one lobby read in flight per isolate
let roomsCache: { at: number; body: Promise<string> } | null = null;
function roomsJson(env: Env): Promise<string> {
  const now = Date.now();
  if (!roomsCache || now - roomsCache.at > ROOMS_CACHE_MS) {
    const body = lobbyStub(env).fetch('https://lobby/list').then((r) => { if (!r.ok) throw new Error(`lobby ${r.status}`); return r.text(); });
    const entry = { at: now, body };
    roomsCache = entry;
    body.catch(() => { if (roomsCache === entry) roomsCache = null; });
  }
  return roomsCache.body;
}

// ---------------------------------------------------------------------------------------------
// Leaderboard routes
const BOARD_CACHE_MS = 10_000; // GET /leaderboard: one board read per isolate per 10 s
const boardStub = (env: Env) => env.LEADERBOARD.get(env.LEADERBOARD.idFromName('global'));
const boardCache = new Map<string, { at: number; body: Promise<string> }>();
const json = (body: unknown, status: number, headers: Record<string, string>) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function boardJson(env: Env, q: { map: string; course: string; cls: string }): Promise<string> {
  const key = `${trackKey(q.map, q.course)}|${q.cls}`, now = Date.now();
  let hit = boardCache.get(key);
  if (!hit || now - hit.at > BOARD_CACHE_MS) {
    const qs = new URLSearchParams({ map: q.map, course: q.course, class: q.cls });
    const body = boardStub(env).fetch(`https://board/list?${qs}`).then((r) => { if (!r.ok) throw new Error(`board ${r.status}`); return r.text(); });
    const entry = { at: now, body };
    boardCache.set(key, (hit = entry));
    body.catch(() => { if (boardCache.get(key) === entry) boardCache.delete(key); });
  }
  return hit.body;
}

// GET /leaderboard/entry/:id (share links): the same 10 s isolate cache, dropped whenever a lap is posted
const ENTRY_CACHE_MAX = 500;
const entryCache = new Map<number, { at: number; body: Promise<{ status: number; text: string }> }>();
function entryJson(env: Env, id: number): Promise<{ status: number; text: string }> {
  const now = Date.now();
  let hit = entryCache.get(id);
  if (!hit || now - hit.at > BOARD_CACHE_MS) {
    if (entryCache.size >= ENTRY_CACHE_MAX) entryCache.clear();
    const body = boardStub(env).fetch(`https://board/entry?id=${id}`).then(async (r) => {
      if (!r.ok && r.status !== 404) throw new Error(`board ${r.status}`);
      return { status: r.status, text: await r.text() };
    });
    const entry = { at: now, body };
    entryCache.set(id, (hit = entry));
    body.catch(() => { if (entryCache.get(id) === entry) entryCache.delete(id); });
  }
  return hit.body;
}

/** Bearer token check that doesn't leak the token's length or prefix through timing. */
async function adminOk(req: Request, env: Env): Promise<boolean> {
  const token = env.ADMIN_TOKEN, got = /^Bearer (.+)$/.exec(req.headers.get('Authorization') ?? '')?.[1];
  if (!token || !got) return false;
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([h(token), h(got)]);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/** Worker -> Leaderboard object: { raw, owner, net } and the replay, in the same envelope as a posted lap. */
const packBoard = (o: { raw: unknown; owner: string; net: string }, replay: Uint8Array) => packLap(JSON.stringify(o), replay);

/** The request body, or null once it grows past `max` bytes (a missing or false Content-Length can't get around it). */
async function readBody(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader(), parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { await reader.cancel(); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// GET /leaderboard/:id/replay: an entry's replay never changes (a faster lap is a new entry, with a
// new id), so browsers and the edge cache keep it for a day. Removed entries (DELETE, a full board)
// stop being served once that day is over; the edge copy in the deleting data centre goes at once.
const REPLAY_CACHE_S = 86_400;
const replayKey = (id: number) => new Request(`https://replay-cache.fpv-sim/${id}`);
const edgeCache = (): Cache | null => (typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null);

async function replay(req: Request, env: Env, id: number, ctx?: ExecutionContext): Promise<Response> {
  const c = cors(req, env);
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed', { status: 405, headers: c });
  const cache = edgeCache(), key = replayKey(id);
  let hit = await cache?.match(key).catch(() => undefined);
  if (!hit) {
    const r = await boardStub(env).fetch(`https://board/replay?id=${id}`);
    if (r.status === 404) return new Response('no replay', { status: 404, headers: { 'Cache-Control': 'public, max-age=60', ...c } });
    if (!r.ok) return new Response('leaderboard unavailable', { status: 503, headers: { 'Cache-Control': 'no-store', ...c } });
    hit = new Response(await r.arrayBuffer(), { headers: { 'Content-Type': REPLAY_MIME, 'Cache-Control': `public, max-age=${REPLAY_CACHE_S}` } });
    if (cache) { const put = cache.put(key, hit.clone()).catch(() => {}); if (ctx) ctx.waitUntil(put); else await put; }
  }
  const h = new Headers(hit.headers);
  for (const [k, v] of Object.entries(c)) h.set(k, v);
  return new Response(req.method === 'HEAD' ? null : hit.body, { status: 200, headers: h });
}

async function leaderboard(req: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const c = cors(req, env);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...c, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });
  const rp = /^\/leaderboard\/(\d{1,12})\/replay$/.exec(url.pathname);
  if (rp) return replay(req, env, Number(rp[1]), ctx);
  const one = /^\/leaderboard\/entry\/(\d{1,12})$/.exec(url.pathname);
  if (one) {
    if (req.method !== 'GET') return new Response('method not allowed', { status: 405, headers: c });
    try {
      const r = await entryJson(env, Number(one[1]));
      return json(r.text, r.status, { 'Cache-Control': r.status === 200 ? `public, max-age=${BOARD_CACHE_MS / 1000}` : 'no-store', ...c });
    } catch {
      return json({ error: 'leaderboard unavailable' }, 503, { 'Cache-Control': 'no-store', ...c });
    }
  }
  const del = /^\/leaderboard\/(\d{1,12})$/.exec(url.pathname);
  if (del) {
    if (req.method !== 'DELETE' || !(await adminOk(req, env))) return new Response('not found', { status: 404 });
    const id = Number(del[1]);
    const r = await boardStub(env).fetch('https://board/delete', { method: 'POST', body: JSON.stringify({ id }) });
    boardCache.clear(); entryCache.clear();
    await edgeCache()?.delete(replayKey(id)).catch(() => false);
    return json(await r.text(), r.status, { 'Cache-Control': 'no-store' });
  }
  const weekly = /^\/leaderboard\/weekly(?:\/([^/]+))?$/.exec(url.pathname);
  if (url.pathname !== '/leaderboard' && !weekly) return new Response('not found', { status: 404 });
  const reply = (body: unknown, status: number) => json(body, status, { 'Cache-Control': 'no-store', ...c });
  if (req.method === 'GET' && weekly) {
    const qs = new URLSearchParams();
    if (weekly[1]) qs.set('event', weekly[1]);
    try {
      const r = await boardStub(env).fetch(`https://board/weekly?${qs}`);
      return reply(await r.text(), r.status);
    } catch {
      return reply({ error: 'weekly time trials unavailable' }, 503);
    }
  }
  if (req.method === 'GET') {
    const q = parseQuery(url.searchParams);
    if (!q) return json({ entries: [], error: 'unknown board' }, 400, { 'Cache-Control': 'no-store', ...c });
    try {
      return json(await boardJson(env, q), 200, { 'Cache-Control': `public, max-age=${BOARD_CACHE_MS / 1000}`, ...c });
    } catch {
      return json({ entries: [], error: 'leaderboard unavailable' }, 503, { 'Cache-Control': 'no-store', ...c });
    }
  }
  if (req.method !== 'POST' || (weekly && !weekly[1])) return new Response('method not allowed', { status: 405, headers: c });
  if (!originAllowed(req.headers.get('Origin'), allowList(env))) return reply({ ok: false, error: 'origin not allowed' }, 403);
  const event = weekly ? weeklyEventById(weekly[1]) : null;
  if (weekly && !event) return reply({ ok: false, error: 'unknown weekly event' }, 404);
  if (event && !weeklyOpen(event, Date.now())) return reply({ ok: false, error: 'this weekly event is closed to submissions' }, 409);
  if (Number(req.headers.get('Content-Length') ?? 0) > MAX_POST_BYTES) return reply({ ok: false, error: 'too big' }, 413);
  // the lap's JSON and its replay (packLap); a body without the envelope is a bare JSON lap
  const body = await readBody(req, MAX_POST_BYTES);
  const lap = body && unpackLap(body);
  if (!body || (!lap && body.length > MAX_BODY_BYTES)) return reply({ ok: false, error: 'too big' }, 413);
  let raw: unknown;
  try { raw = JSON.parse(lap ? lap.json : new TextDecoder().decode(body)); } catch { return reply({ ok: false, error: 'bad json' }, 400); }
  const p = parseSubmission(raw);
  if (!p.ok) return reply({ ok: false, error: p.error }, 400);
  if (event && !weeklyMatch(event, p.sub)) return reply({ ok: false, error: 'this lap is for another course or drone class' }, 400);
  if (!lap?.replay.length) return reply({ ok: false, error: 'a lap is posted with its replay' }, 400);
  if (lap.replay.length > MAX_REPLAY_BYTES) return reply({ ok: false, error: 'replay too big' }, 413);
  const ip = req.headers.get('CF-Connecting-IP') ?? '';
  if (env.RATE_LIMITER && ip) {
    try { if (!(await env.RATE_LIMITER.limit({ key: `lb:${ip}` })).success) return reply({ ok: false, error: 'too many submissions, try again in a minute' }, 429); } catch { /* limiter unavailable: allow */ }
  }
  if (env.DENYLIST && ip && (await denied(env.DENYLIST, [`ip:${ip}`]))) return reply({ ok: false, error: 'forbidden' }, 403);
  // the replay must fly the lap it came with (gates in order at the splits, plausible for the class)
  const check = await checkReplay(lap.replay, p.sub);
  if (!check.ok) return reply({ ok: false, error: check.error }, 400);
  if (event && (!Number.isSafeInteger(check.header.date) || !weeklyOpen(event, check.header.date))) {
    return reply({ ok: false, error: 'the replay was recorded outside this weekly event' }, 400);
  }
  // the board stores hashes only: of the client's random token (one entry per pilot per board) and
  // of its IP (entries per network), both salted
  const [owner, net] = await Promise.all([hashIp(`client|${p.sub.client}`, env.IP_SALT), ip ? hashIp(ip, env.IP_SALT) : Promise.resolve('')]);
  const destination = event ? `https://board/submit?event=${event.id}` : 'https://board/submit';
  let r: Response;
  try {
    r = await boardStub(env).fetch(destination, { method: 'POST', body: packBoard({ raw, owner, net }, lap.replay) });
  } catch {
    return reply({ ok: false, error: 'leaderboard unavailable' }, 503);
  }
  if (!event) {
    const track = trackKey(p.sub.map, p.sub.course);
    for (const k of boardCache.keys()) if (k.startsWith(`${track}|`)) boardCache.delete(k);
  }
  entryCache.clear(); // ranks on that board may have moved
  // entries this lap replaced or pushed off the board: their replays leave this data centre's cache now
  let text = await r.text();
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j?.removed)) {
      const cache = edgeCache();
      if (cache) await Promise.all(j.removed.map((id: number) => cache.delete(replayKey(id)).catch(() => false)));
      delete j.removed; text = JSON.stringify(j);
    }
  } catch { /* not JSON: pass it on */ }
  return reply(text, r.status);
}

// ---------------------------------------------------------------------------------------------
// User maps (mapStore.ts): the routes get the bindings and the Worker's CORS, denylist, limiter and hashing
function userMaps(req: Request, env: Env, url: URL): Promise<Response> {
  const ip = req.headers.get('CF-Connecting-IP') ?? '';
  const index = env.MAP_INDEX ? env.MAP_INDEX.get(env.MAP_INDEX.idFromName('global')) : undefined;
  return mapsRoute(req, url, {
    bucket: env.USER_MAPS, index: index && { fetch: (u, init) => index.fetch(u, init) },
    cors: cors(req, env), originOk: originAllowed(req.headers.get('Origin'), allowList(env)), ip,
    adminOk: () => adminOk(req, env),
    denied: async (keys) => !!env.DENYLIST && (await denied(env.DENYLIST, keys)),
    limit: async (key) => {
      if (!env.RATE_LIMITER || !ip) return true;
      try { return (await env.RATE_LIMITER.limit({ key })).success; } catch { return true; } // limiter unavailable: allow
    },
    hash: (s) => hashIp(s, env.IP_SALT),
    readBody,
  });
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/health') return new Response('ok');
    if (url.pathname === '/leaderboard' || url.pathname.startsWith('/leaderboard/')) return leaderboard(req, env, url, ctx);
    if (isMapsPath(url.pathname)) return userMaps(req, env, url);
    if (url.pathname === '/rooms') {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors(req, env), 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
      if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
      try {
        const body = await roomsJson(env);
        return new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ROOMS_CACHE_MS / 1000}`, ...cors(req, env) } });
      } catch {
        return new Response(JSON.stringify({ rooms: [], error: 'directory unavailable' }), { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req, env) } });
      }
    }
    const m = /^\/room\/([A-Za-z0-9]{4,8})$/.exec(url.pathname);
    if (!m) return new Response('not found', { status: 404 });
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (!originAllowed(req.headers.get('Origin'), allowList(env))) return new Response('origin not allowed', { status: 403 });
    const code = m[1].toUpperCase();
    if (!CODE_RE.test(code)) return new Response('bad room code', { status: 400 });
    const ip = req.headers.get('CF-Connecting-IP') ?? '';
    if (env.RATE_LIMITER && ip) {
      try { if (!(await env.RATE_LIMITER.limit({ key: ip })).success) return new Response('too many connections', { status: 429 }); } catch { /* limiter unavailable: allow */ }
    }
    if (env.DENYLIST && (await denied(env.DENYLIST, [`code:${code}`, ...(ip ? [`ip:${ip}`] : [])]))) return new Response('forbidden', { status: 403 });
    const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
    // the object can't recover its own name from the id, so tell it (it reports it to the lobby);
    // both headers are always overwritten here, so a client can't supply its own
    const fwd = new Request(req, { headers: new Headers(req.headers) });
    fwd.headers.set('X-Room-Code', code);
    fwd.headers.set('X-Client-Hash', ip ? await hashIp(ip, env.IP_SALT) : '');
    return stub.fetch(fwd);
  },
};

export class Room implements DurableObject {
  private core = new RoomCore();
  private ready: Promise<void>;
  private code: string | null = null;
  private codeSaved = false;
  private listed = false;
  private lastReport = 0;              // ms epoch of the last directory report
  private reportDue = 0;               // a debounced report is owed at this time (0: none)
  private lobbyWrite = Promise.resolve(); // directory updates for this room must arrive in order
  private alarmAt: number | null = null;
  private wiped = true;                // storage is already empty (nothing to delete)

  constructor(private state: DurableObjectState, private env: Env) {
    // pings never wake (or bill) a hibernated room: the runtime answers them
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    this.ready = this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get<unknown>(['map', 'code', 'meta', 'heat']);
      const map = saved.get('map'), code = saved.get('code'), meta = saved.get('meta');
      if (typeof map === 'string' && MAP_RE.test(map)) this.core.map = map;
      if (typeof code === 'string' && CODE_RE.test(code)) { this.code = code; this.codeSaved = true; }
      if (validMeta(meta)) { this.core.meta = meta; this.listed = meta.public; } // may be listed: remove it when it empties
      this.alarmAt = await this.state.storage.getAlarm();
      this.wiped = saved.size === 0 && this.alarmAt === null;
      // woken from hibernation: rebuild the roster from the sockets' attachments (same ids, no join
      // broadcast, no second welcome), so pilots never notice the room slept
      for (const ws of this.state.getWebSockets()) {
        const attachment = ws.deserializeAttachment();
        if (attachment !== null) this.core.restore(ws as unknown as Sock, attachment);
      }
      const heat = saved.get('heat') as SavedHeat | undefined;
      if (heat) {
        const heatRevision = this.core.heatRevision;
        this.core.restoreHeat(heat);
        if (this.core.heatRevision !== heatRevision) {
          await Promise.all([this.persistHeat(heatRevision), this.schedule()]);
        }
      }
    });
  }

  async fetch(req: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    await this.accept(server, req.headers.get('X-Room-Code'), req.headers.get('X-Client-Hash'));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A new connection (separate from fetch() so tests can drive it without a WebSocketPair). */
  async accept(server: WebSocket, code: string | null, ipHash: string | null): Promise<void> {
    await this.ready;
    let saved: Promise<void> | undefined;
    if (code && CODE_RE.test(code) && (!this.codeSaved || this.code !== code)) {
      this.code = code; this.codeSaved = true; this.wiped = false;
      saved = this.state.storage.put('code', code);
    }
    this.state.acceptWebSocket(server);
    const st: SockState = { at: Date.now(), ...(ipHash ? { ip: ipHash } : {}) };
    // refused (room full / too many sockets) -> already closed with 4001 / 1013
    const opened = this.core.open(server as unknown as Sock, st.at, st.ip);
    if (opened) server.serializeAttachment(st);
    await Promise.all([saved, opened ? this.schedule() : undefined]);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ready;
    const sock = ws as unknown as Sock;
    const heatRevision = this.core.heatRevision;
    if (typeof message !== 'string') {
      // the protocol is text only; oversized binary ends the connection like oversized text
      if (message.byteLength > MAX_MSG_BYTES) {
        const left = this.core.drop(sock, 1009, 'message too big');
        if (ws.readyState !== WebSocket.CLOSED) ws.serializeAttachment(null);
        await Promise.all([this.persistHeat(heatRevision), this.settle(left ? 'roster' : null)]);
      }
      return;
    }
    const res = this.core.message(sock, message); // size-checked first: nothing oversized is parsed or stored
    // only an accepted hello is stored, so hibernation can restore the pilot (repeated hellos cost
    // nothing). Every socket's attachment carries the room's next id too, so a restored room never
    // hands out the id of a pilot who already left.
    if (res.joined || res.roleChanged) this.saveRoster();
    else if (res.dropped && ws.readyState !== WebSocket.CLOSED) ws.serializeAttachment(null);
    const puts: Record<string, unknown> = {};
    if (res.mapChanged) puts.map = res.mapChanged;
    if (res.metaChanged) puts.meta = this.core.meta;
    const heatChanged = this.core.heatRevision !== heatRevision;
    if (heatChanged) puts.heat = this.core.savedHeat();
    let saved: Promise<void> | undefined;
    if (Object.keys(puts).length) { this.wiped = false; saved = this.state.storage.put(puts); }
    const settled = res.joined || res.left || res.roleChanged ? this.settle('roster')
      : res.mapChanged ? this.settle('map') : heatChanged ? this.schedule() : undefined;
    if (saved || settled) await Promise.all([saved, settled]);
  }

  async webSocketClose(ws: WebSocket, code?: number, reason?: string): Promise<void> {
    await this.ready;
    const heatRevision = this.core.heatRevision;
    const left = this.core.close(ws as unknown as Sock, code === 1000 && reason === 'leave');
    if (ws.readyState !== WebSocket.CLOSED) ws.serializeAttachment(null);
    try { ws.close(); } catch { /* already closed */ }
    await Promise.all([this.persistHeat(heatRevision), this.settle(left ? 'roster' : null)]);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.ready;
    const heatRevision = this.core.heatRevision;
    const left = this.core.close(ws as unknown as Sock);
    if (ws.readyState !== WebSocket.CLOSED) ws.serializeAttachment(null);
    await Promise.all([this.persistHeat(heatRevision), this.settle(left ? 'roster' : null)]);
  }

  private async persistHeat(previous: number) {
    if (this.core.heatRevision === previous) return;
    this.wiped = false;
    await this.state.storage.put('heat', this.core.savedHeat());
  }

  private saveRoster(removedOnly = false) {
    // The runtime can still return sockets waiting for a close handshake. Leave a tombstone so a
    // wake does not restore their roster entries, especially after another socket takes their id.
    for (const ws of this.state.getWebSockets()) {
      const current = this.core.state(ws as unknown as Sock);
      if (!current || !removedOnly) ws.serializeAttachment(current);
    }
  }

  /** Hello deadlines, heat transitions, directory reports and the heartbeat share one alarm. */
  async alarm(): Promise<void> {
    await this.ready;
    this.alarmAt = null;
    const heatRevision = this.core.heatRevision;
    if (this.core.sweep(Date.now())) this.saveRoster(true);
    if (this.core.size === 0 && this.core.heatDeadline() === null) { await this.wipe(); return; }
    const now = Date.now();
    const heartbeat = this.core.meta?.public && now - this.lastReport >= HEARTBEAT_MS - 100;
    const report = (this.reportDue && now >= this.reportDue - 100) || heartbeat ? this.report(0) : undefined;
    await Promise.all([this.persistHeat(heatRevision), this.schedule(), report]);
  }

  /** After a change: wipe an empty room, else tell the directory (debounced) and re-arm the alarm. */
  private async settle(kind: 'roster' | 'map' | null): Promise<void> {
    if (this.core.size === 0 && this.core.heatDeadline() === null) { await this.wipe(); return; }
    const report = kind ? this.report(kind === 'roster' ? REPORT_URGENT_MS : REPORT_MIN_MS) : undefined;
    await Promise.all([this.schedule(), report]);
  }

  /** Tell the lobby about this room (or that it is gone), at most once per minGap ms; a report that
   *  comes too soon is owed and sent by the alarm. Private rooms never talk to the lobby. */
  private report(minGap: number): Promise<void> | undefined {
    if (!this.code || !(this.core.meta?.public || this.listed)) { this.reportDue = 0; return; }
    const now = Date.now();
    if (now - this.lastReport < minGap) { const due = this.lastReport + minGap; this.reportDue = this.reportDue ? Math.min(this.reportDue, due) : due; return; }
    this.reportDue = 0; this.lastReport = now;
    const entry = this.core.listing(this.code);
    if (entry) {
      this.listed = true;
      return this.writeLobby('upsert', entry);
    }
    if (this.listed) {
      this.listed = false;
      return this.writeLobby('remove', { code: this.code });
    }
  }

  private writeLobby(path: 'upsert' | 'remove', entry: object): Promise<void> {
    const body = JSON.stringify(entry);
    this.lobbyWrite = this.lobbyWrite.then(async () => {
      try { await lobbyStub(this.env).fetch(`https://lobby/${path}`, { method: 'POST', body }); }
      catch { /* best effort; public rooms report again on the heartbeat */ }
    });
    return this.lobbyWrite;
  }

  private async schedule(): Promise<void> {
    let at = Infinity;
    const hello = this.core.helloDeadline();
    if (hello !== null) at = Math.min(at, hello);
    const heat = this.core.heatDeadline();
    if (heat !== null) at = Math.min(at, heat);
    if (this.reportDue) at = Math.min(at, this.reportDue);
    if (this.code && this.core.meta?.public && this.core.players().length) at = Math.min(at, this.lastReport + HEARTBEAT_MS);
    // an earlier alarm than needed just fires and re-arms: only move it earlier (fewer storage writes)
    if (at === Infinity || (this.alarmAt !== null && this.alarmAt <= at)) return;
    this.alarmAt = at;
    this.wiped = false;
    await this.state.storage.setAlarm(at);
  }

  /** The room emptied: delist it and delete everything it stored. */
  private async wipe(): Promise<void> {
    const report = this.listed && this.code ? this.writeLobby('remove', { code: this.code }) : undefined;
    this.core.reset();
    this.listed = false; this.reportDue = 0; this.lastReport = 0; this.code = null;
    if (!this.wiped) {
      this.wiped = true; this.codeSaved = false; this.alarmAt = null;
      await Promise.all([this.state.storage.deleteAlarm(), this.state.storage.deleteAll(), report]);
    } else await report;
  }
}

/** Single global directory of public rooms. Kept in memory and mirrored to storage, because an idle
 *  object can be evicted between room heartbeats. The copy is written only when a room is added or
 *  removed, not on heartbeats; after an eviction, rooms whose stored timestamp has expired reappear
 *  on their next heartbeat (<= HEARTBEAT_MS). */
export class Lobby implements DurableObject {
  private core = new LobbyCore();
  private ready: Promise<void>;
  constructor(private state: DurableObjectState, _env: Env) {
    this.ready = this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get<RoomListing[]>('rooms');
      if (Array.isArray(saved)) this.core.restore(saved);
    });
  }

  async fetch(req: Request): Promise<Response> {
    await this.ready;
    const path = new URL(req.url).pathname;
    if (path === '/list') return new Response(JSON.stringify({ rooms: this.core.list(), now: Date.now() }), { headers: { 'Content-Type': 'application/json' } });
    if (req.method !== 'POST') return new Response('bad request', { status: 400 });
    let body: any;
    try { body = await req.json(); } catch { return new Response('bad json', { status: 400 }); }
    let changed = false, reply = 'ok', status = 200;
    if (path === '/upsert') {
      const r = this.core.upsert(body);
      changed = r === 'added';
      if (!r) { reply = 'refused'; status = 429; }
    } else if (path === '/remove' && typeof body?.code === 'string') changed = this.core.remove(body.code);
    else return new Response('not found', { status: 404 });
    if (changed) { this.core.prune(); await this.state.storage.put('rooms', this.core.snapshot()); }
    return new Response(reply, { status });
  }
}

/** The minimal SQL surface used (a SQLite-backed Durable Object's `storage.sql`; tests pass node:sqlite). */
export interface Sql { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } }

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS laps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    map TEXT NOT NULL, course TEXT NOT NULL, cls TEXT NOT NULL,
    owner TEXT NOT NULL, net TEXT NOT NULL,
    initials TEXT NOT NULL, lap_ms INTEGER NOT NULL, splits TEXT NOT NULL, summary TEXT NOT NULL, at INTEGER NOT NULL,
    event TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS laps_track ON laps (map, course, lap_ms)',
  // an entry's replay (.fpvreplay, ≤ MAX_REPLAY_BYTES), deleted with its entry. Entries posted before
  // replays existed simply have no row here: nothing to migrate.
  'CREATE TABLE IF NOT EXISTS replays (lap_id INTEGER PRIMARY KEY, data BLOB NOT NULL, bytes INTEGER NOT NULL)',
];

/**
 * Every lap leaderboard, in one SQLite-backed object: a board holds at most BOARD_SIZE entries per
 * track and class and each pilot (hashed client token) at most once, so the tables stay small
 * (tracks x classes x 100 rows, each with a replay of typically 20-100 KB: well within the object's
 * storage). Reached only through the Worker, which validates, checks the replay and hashes first;
 * submissions are checked again here. A faster lap replaces the pilot's entry with a new one (new
 * id), so an id's replay never changes.
 */
export class Leaderboard implements DurableObject {
  private sql: Sql;
  private limiter = new SubmitLimiter();
  constructor(private state: DurableObjectState, _env: Env) {
    this.sql = state.storage.sql as unknown as Sql;
    for (const q of SCHEMA) this.sql.exec(q);
    if (!this.sql.exec('PRAGMA table_info(laps)').toArray().some((column) => column.name === 'event')) {
      this.sql.exec("ALTER TABLE laps ADD COLUMN event TEXT NOT NULL DEFAULT ''");
    }
    this.sql.exec('CREATE INDEX IF NOT EXISTS laps_event_track ON laps (event, map, course, lap_ms)');
  }

  private track(map: string, course: string, event = ''): Entry[] {
    return this.sql.exec('SELECT id, map, course, cls, owner, net, initials, lap_ms, splits, summary, at, EXISTS (SELECT 1 FROM replays WHERE lap_id = laps.id) AS has_replay FROM laps WHERE event = ? AND map = ? AND course = ?', event, map, course).toArray().map((r) => ({
      id: Number(r.id), map: String(r.map), course: String(r.course), cls: String(r.cls), owner: String(r.owner), net: String(r.net),
      initials: String(r.initials), lapMs: Number(r.lap_ms), splitsMs: JSON.parse(String(r.splits)) as number[], summary: String(r.summary), at: Number(r.at),
      replay: Number(r.has_replay) === 1,
    }));
  }

  /** Delete an entry and its replay; returns whether it existed. */
  private remove(id: number): boolean {
    this.sql.exec('DELETE FROM replays WHERE lap_id = ?', id);
    return this.sql.exec('DELETE FROM laps WHERE id = ? RETURNING id', id).toArray().length > 0;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const out = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname === '/list') {
      const q = parseQuery(url.searchParams);
      if (!q) return out({ entries: [], error: 'unknown board' }, 400);
      return out({ map: q.map, course: q.course, class: q.cls, entries: ranked(this.track(q.map, q.course), q.cls).map(toPublic), now: Date.now() });
    }
    if (url.pathname === '/weekly' && req.method === 'GET') {
      const now = Date.now(), current = weeklyEventAt(now), id = url.searchParams.get('event');
      const event = id === null ? current : weeklyEventById(id);
      if (!current || !event || event.opensAt > now) return out({ error: 'unknown weekly event' }, 404);
      const archive = this.sql.exec("SELECT DISTINCT event FROM laps WHERE event > '' AND event < ? ORDER BY event DESC", current.id)
        .toArray().map((r) => weeklyEventById(String(r.event))).filter((event) => event !== null);
      const entries = ranked(this.track(event.map, event.course, event.id), event.cls).map(toPublic);
      return out({ event, current, archive, entries, now });
    }
    if (url.pathname === '/replay') {
      const id = Number(url.searchParams.get('id'));
      const row = Number.isInteger(id) ? this.sql.exec('SELECT data FROM replays WHERE lap_id = ?', id).toArray()[0] : undefined;
      if (!row) return new Response('no replay', { status: 404 });
      return new Response(row.data as ArrayBuffer, { headers: { 'Content-Type': REPLAY_MIME } });
    }
    if (url.pathname === '/entry') {
      const id = Number(url.searchParams.get('id'));
      const at = Number.isInteger(id) && id > 0 ? this.sql.exec('SELECT map, course, event FROM laps WHERE id = ?', id).toArray()[0] : undefined;
      const view = at ? entryView(this.track(String(at.map), String(at.course), String(at.event)), id) : null;
      return view ? out(view) : out({ error: 'not found' }, 404);
    }
    if (req.method !== 'POST') return out({ ok: false, error: 'bad request' }, 400);
    // JSON, or the lap envelope (packBoard): JSON plus the replay
    let body: any, replay: Uint8Array | null = null;
    try {
      const buf = new Uint8Array(await req.arrayBuffer()), lap = unpackLap(buf, 4 * MAX_BODY_BYTES);
      body = JSON.parse(lap ? lap.json : new TextDecoder().decode(buf));
      if (lap?.replay.length) replay = lap.replay;
    } catch { return out({ ok: false, error: 'bad json' }, 400); }
    if (url.pathname === '/delete') {
      const id = Number(body?.id);
      const n = Number.isInteger(id) && this.state.storage.transactionSync(() => this.remove(id)) ? 1 : 0;
      return out({ ok: n > 0, deleted: n }, n ? 200 : 404);
    }
    if (url.pathname !== '/submit') return out({ ok: false, error: 'not found' }, 404);
    const p = parseSubmission(body?.raw);
    const owner = typeof body?.owner === 'string' ? body.owner : '', net = typeof body?.net === 'string' ? body.net : '';
    if (!p.ok) return out({ ok: false, error: p.error }, 400);
    if (!owner) return out({ ok: false, error: 'bad request' }, 400);
    const s = p.sub, now = Date.now();
    const eventId = url.searchParams.get('event');
    if (eventId !== null) {
      const event = weeklyEventById(eventId);
      if (!event || !weeklyOpen(event, now)) return out({ ok: false, error: 'this weekly event is closed to submissions' }, 409);
      if (!weeklyMatch(event, s)) return out({ ok: false, error: 'this lap is for another course or drone class' }, 400);
      if (!replay) return out({ ok: false, error: 'a lap is posted with its replay' }, 400);
    }
    if (net && !this.limiter.take(net)) return out({ ok: false, error: 'too many submissions, try again later' }, 429);
    const rows = this.track(s.map, s.course, eventId ?? ''), board = rows.filter((r) => r.cls === s.cls);
    const d = decide(board, s, owner, net, now);
    if (d.kind === 'network') return out({ ok: false, error: 'too many entries from your network on this board' }, 429);
    if (d.kind === 'unranked') return out({ ok: true, stored: false, reason: 'unranked', entries: ranked(board, s.cls).map(toPublic) });
    if (d.kind === 'slower') {
      const list = ranked(board, s.cls);
      return out({ ok: true, stored: false, reason: 'slower', id: d.best.id, rank: rankOf(list, d.best.id), entries: list.map(toPublic) });
    }
    // the pilot's slower entry (and its replay) makes way for the new one: a new id, never reused
    // (AUTOINCREMENT), so GET /leaderboard/:id/replay can be cached
    const id = this.state.storage.transactionSync(() => {
      if (d.update !== null) this.remove(d.update);
      const id = Number(this.sql.exec('INSERT INTO laps (initials, lap_ms, splits, summary, at, net, map, course, cls, owner, event) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
        s.initials, s.lapMs, JSON.stringify(s.splitsMs), s.summary, now, net, s.map, s.course, s.cls, owner, eventId ?? '').toArray()[0].id);
      // (a BLOB is bound as an ArrayBuffer of exactly its bytes)
      if (replay) this.sql.exec('INSERT INTO replays (lap_id, data, bytes) VALUES (?, ?, ?)', id, replay.slice().buffer, replay.length);
      for (const e of d.evict) this.remove(e);
      return id;
    });
    const list = ranked(this.track(s.map, s.course, eventId ?? ''), s.cls);
    // removed: for the Worker (it drops their replays from the edge cache), never sent to clients
    return out({ ok: true, stored: true, id, rank: rankOf(list, id), entries: list.map(toPublic), removed: [...(d.update !== null ? [d.update] : []), ...d.evict] });
  }
}
