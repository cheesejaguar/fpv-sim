// Composition root: loads settings, starts the sim worker, builds the world and the services, wires
// input, multiplayer, the menu and the HUD, then runs the frame loop. The pieces live in src/app/.
// boot comes first: it checks the browser and turns errors thrown before the menu is up into a page.
import { bootDone, onBeforeReset, showFatal } from './app/boot';
import * as THREE from 'three';
import './style.css';
import { ApiHost } from './app/apiHost';
import { WorkerBridge } from './app/bridge';
import { opsEventText } from './app/opsText';
import { AppCtx, makeLog } from './app/context';
import type { Dvr } from './app/dvr';
import { parseReplayLink } from './app/replayLink';
import type { FreestyleEnd } from './app/freestyle';
import { startFrameLoop } from './app/frameLoop';
import type { Garage } from './app/garage';
import { HudController } from './app/hudController';
import { SpectrumView, SticksView } from './app/instruments';
import { courseOf, LapBoard } from './app/leaderboard';
import { KEYS, load, save, validSim, validSpec, validView } from './app/persist';
import { newDrill, newRace, onGate, onRespawn, resetLaps, toggleDrill } from './app/race';
import { selectRaceGhost, type RaceLapSource } from './app/raceGhost';
import { LapRecorder } from './app/replayRecorder';
import type { WeeklyTrials } from './app/weekly';
import type { ViewSettings } from './app/viewSettings';
import { markPoint, newPractice, onPracticeMessage, onPracticeTelemetry, PRACTICE_KEYS, recallPoint } from './app/practice';
import { buildDrone, DroneBuild, DroneSpec, hasPropTable, preloadPropTable, PRESETS } from './builder/derive';
import type { WeeklyEvent } from '../server/src/weeklyCore';
import type { FlightLesson } from './training/flightSchool';
import type { EditorHost } from './editor/host';
import { droneClass } from './builder/droneClass';
import { InputManager, SimAction } from './input/gamepad';
import { isLocalMap, onLocalMap } from './maps/localMaps';
import { hasMap, MAP_LIST, MAPS, preloadMap } from './maps/maps';
import { PrimitiveWorld, withCourse, withSpawn } from './maps/world';
import { MultiplayerClient, type RoomRole } from './net/multiplayer';
import { isUserMapId } from './net/protocol';
import { installUserMaps } from './app/userMapsHost';
import { MotorAudio } from './render/audio';
import { cameraMountQuat } from './render/coords';
import { buildDroneMesh, preloadDroneMesh, droneMeshReady } from './render/droneMesh';
import { autoCubeSize, FpvCamera } from './render/fpvCamera';
import { OsdRenderer } from './render/osdRenderer';
import { RemoteQuads } from './render/remoteQuads';
import { buildScene } from './render/scene';
import { VideoLink } from './render/videoLink';
import { PbShots } from './share/capture';
import { Blackbox } from './ui/blackbox';
import { el } from './ui/dom';
import { EASY_SPEC, GameMenu, GameMode } from './ui/menu/gameMenu';
import { inviteLink, loadPilot, multiplayerPanel } from './ui/multiplayerPanel';
import { createShared, newestTime, R, REC, sampleRing, SimSettings, type FromWorker } from './worker/shared';

// debugging handle window.__fpv (installed at the end): in dev builds, with ?debug in the URL, or
// after localStorage.setItem('fpv-debug', '1'). Read now: joining an invite link rewrites the URL.
const debug = import.meta.env.DEV || new URLSearchParams(location.search).has('debug') || (() => { try { return localStorage.getItem('fpv-debug') === '1'; } catch { return false; } })();

// ---------------------------------------------------------------------------------------------
// saved settings are versioned and validated (src/app/persist.ts). A slider drag changes them on
// every input event: each key is written once it has been still for 250 ms (last value wins), and at
// once when the page is hidden or closed.
const unsaved = new Map<string, unknown>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function flushStore() { clearTimeout(saveTimer); saveTimer = undefined; for (const [k, v] of unsaved) save(k, v); unsaved.clear(); }
const store = (k: string, v: unknown) => { unsaved.set(k, v); clearTimeout(saveTimer); saveTimer = setTimeout(flushStore, 250); };
addEventListener('pagehide', flushStore);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushStore(); });
/** The physics rate the overload governor lowered to this session (not saved), and the pilot's own. */
let governedHz: number | null = null, chosenHz = 0;
/** the firmware the worker last reported running (the menu's status chip) */
let fwName = 'Betaflight 4.5.5';
/** Save simulation settings, with the pilot's own physics rate in place of a governed one. */
const storeSim = (s: SimSettings) => store(KEYS.sim, governedHz !== null && s.physicsHz === governedHz ? { ...s, physicsHz: chosenHz } : s);

const appEl = document.getElementById('app')!;

// first run starts on the easiest quad (65 mm tiny whoop); after that, whatever the pilot flew last
// (a saved build with parts this version doesn't have falls back to the whoop too)
const spec0: DroneSpec = load(KEYS.spec, (r) => validSpec(r, EASY_SPEC));
let garage: Garage | undefined;
let trials: WeeklyTrials | undefined;
const sim0: SimSettings = load(KEYS.sim, validSim);
chosenHz = sim0.physicsHz;
const view0: ViewSettings = load(KEYS.view, validView);

// ---------------------------------------------------------------------------------------------
// Worker + shared memory
const sh = createShared();
const bridge = new WorkerBridge();
type MapLoaded = Extract<FromWorker, { type: 'mapLoaded' }>;
let startupMap: MapLoaded | undefined;
bridge.onMessage = (m) => { if (m.type === 'mapLoaded') startupMap = m; };
onBeforeReset(() => bridge.worker.terminate()); // it holds the EEPROM database open
onBeforeReset(() => { clearTimeout(saveTimer); unsaved.clear(); }); // a pending save must not bring settings back
bridge.send({ type: 'init', sab: sh.sab, spec: spec0, settings: sim0 });

// Rendering
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.shadowMap.autoUpdate = false;
renderer.toneMapping = THREE.NoToneMapping;
renderer.outputColorSpace = THREE.SRGBColorSpace;
appEl.append(renderer.domElement);
// GPU reset, driver update, sleep / wake, too many GPU tabs: the scene can't be trusted after this
renderer.domElement.addEventListener('webglcontextlost', () => {
  showFatal({
    title: 'Graphics stopped',
    lead: 'The browser lost the 3D graphics context. This can happen after a graphics driver update or reset, when the computer wakes from sleep, or when many tabs use the GPU. Reload to continue: your settings are kept.',
    report: 'WebGL context lost',
  });
  try { if (!ctx.menuOpen) gameMenu.open(); } catch { /* still starting up */ } // pause: a flying quad would crash meanwhile
});

// a user map flown last session is restored from this device's cache once the app is up (userMaps.boot)
const savedUserMap = isUserMapId(sim0.mapId) ? sim0.mapId : null;
if (!hasMap(sim0.mapId)) sim0.mapId = 'field';
// the map's data and the prop's precomputed BEMT table (else buildDrone spends ~1.2 s building it)
await Promise.all([
  preloadMap(sim0.mapId).catch((e) => { console.warn(e); sim0.mapId = 'field'; }),
  preloadPropTable(spec0.prop),
  preloadDroneMesh(spec0),
]);
const map0 = withSpawn(withCourse(MAPS[sim0.mapId](), sim0.courseId), sim0.spawnId);
const build0 = buildDrone(spec0);
const makeDroneModel = (b: DroneBuild) => buildDroneMesh(b.spec, b.info, b.params.rotors.map((r) => ({ ...r.pos, dir: r.dir })), b.info.cgMm);

const logLines: string[] = [];
const ctx: AppCtx = {
  spec: spec0, sim: sim0, view: view0,
  build: build0, map: map0, mapReady: false, mapRingHead: 0, world: new PrimitiveWorld(map0), scene: buildScene(map0, { timeOfDay: view0.timeOfDay }), drone: makeDroneModel(build0),
  mountQ: cameraMountQuat(spec0.cameraUptiltDeg),
  sh, send: bridge.send, renderer,
  fpv: new FpvCamera(renderer, view0.cubeSize || autoCubeSize(build0.info.components.video, view0.renderScale)), osd: new OsdRenderer(), link: new VideoLink(), audio: new MotorAudio(),
  input: new InputManager(), mp: new MultiplayerClient(), remotes: new RemoteQuads(), blackbox: new Blackbox(),
  tel: null, fwStatus: 'Loading Betaflight firmware…', menuOpen: false,
  rec: new Float64Array(REC), rcOverride: null, run: { active: false }, pilot: { x: 0, y: 0, z: 1.6 },
  race: newRace(), drill: newDrill(), lb: new LapBoard(), replays: new LapRecorder(), replay: null, practice: newPractice(), logLines, log: makeLog(logLines),
};
ctx.scene.scene.add(ctx.drone.root);
ctx.fpv.setVideo(ctx.build.info.components.video, ctx.view.renderScale);
// the saved sound settings (applyView only runs on a change)
ctx.audio.enabled = view0.audio; ctx.audio.volume = view0.volume; ctx.audio.beeperLevel = view0.beeperVolume;
void ctx.osd.setFont(ctx.view.osdFont);

const sticks = new SticksView(), spectrum = new SpectrumView();
bridge.onMessage = (m) => {
  switch (m.type) {
    case 'ready': ctx.fwStatus = ''; fwName = /^Ardu/.test(m.fw) ? m.fw : 'Betaflight 4.5.5'; ctx.log(`Firmware running: ${m.fw}`); break;
    case 'fwMissing': ctx.fwStatus = m.reason; ctx.log(m.reason); break;
    case 'fatal': {
      // the bridge already restarted the worker once: a second failure needs a reload
      ctx.fwStatus = `The simulator stopped: ${m.reason} — reload the page`; ctx.log(ctx.fwStatus);
      showFatal({
        title: 'The simulator stopped',
        lead: 'The flight simulation (Betaflight and the physics) stopped and could not be restarted. Reload to continue: your settings and your Betaflight configuration are kept.',
        detail: m.reason,
        report: `Simulator worker failed: ${m.reason}`,
      });
      break;
    }
    case 'telemetry': ctx.tel = m.tel; apiHost.onTelemetry(m.tel); onPracticeTelemetry(ctx, m.tel.practice); break;
    case 'practice': onPracticeMessage(ctx, m); break;
    case 'log': ctx.log(m.text); apiHost.onLog(m.text); break;
    case 'opsEvent': ctx.log(opsEventText(m.e)); apiHost.onOps(m.e); break;
    case 'gate': {
      if (!ctx.mapReady) break;
      if (!roomControlsLocked() && gameMenu.activeMode !== 'freestyle') {
        const lap = onGate(ctx, m.gate, m.t);
        if (lap) {
          trials?.onLap(lap);
          if (!lap.invalid && ctx.mp.heatPhase() === 'running' && ctx.mp.myHeatRacer) ctx.mp.sendHeatLap(lap.lapMs / 1000);
        }
      }
      apiHost.onGate(m.gate, m.t);
      break;
    }
    case 'mavlink': apiHost.onMavlink(m.data); break;
    case 'detect': if (m.on) ctx.log(`Detected by ${m.name}`); break; // (the HUD alert reads the shared flags)
    case 'spectrum': spectrum.onSpectrum(m.spec); break;
    case 'runState': ctx.run = { active: m.active, seed: m.seed ?? ctx.run.seed, reason: m.reason }; if (!m.active && m.reason) ctx.log(`Reproducible run ended: ${m.reason}`); break;
    case 'mapLoaded': onWorkerMap(m); break;
    case 'overload': {
      // the worker already flies at the lower rate: settings follow, so later messages don't undo it,
      // but it is not saved: a slow moment (a busy tab, a first visit's downloads) must not lower the
      // rate for every later session; the next page load starts from the chosen rate again
      ctx.sim = { ...ctx.sim, physicsHz: m.physicsHz }; governedHz = m.physicsHz;
      ctx.log(`This computer can't run the simulation in real time (${Math.round(m.simRate * 100)} %): physics rate lowered to ${m.physicsHz} Hz`);
      break;
    }
  }
};

// ---------------------------------------------------------------------------------------------
// Settings changes
let pendingFreestyle: { start?: () => void } | null = null;
function stopFreestyle(reason: FreestyleEnd) { pendingFreestyle = null; ctx.freestyle?.end(reason); }
function sendReset(fullBattery = false) {
  stopFreestyle('Reset');
  ctx.input.disarm(); onRespawn(ctx); apiHost.onRespawn();
  ctx.send({ type: 'reset', repair: true, fullBattery });
}
function teleport(p: { x: number; y: number; z: number }, yawDeg = 0) {
  stopFreestyle('Flight changed');
  onRespawn(ctx); apiHost.onRespawn();
  ctx.send({ type: 'reset', repair: true, at: { x: p.x, y: p.y, z: p.z, yawDeg } });
}

// The control API (src/app/apiHost.ts): a program flying through window.fpvSim or a local relay
const apiHost = new ApiHost({
  ctx,
  applySim: (s) => applySim(s),
  applySpec: (s) => applySpec(s),
  assertCanReset: assertFlightSetup,
  waitForMap: waitForSelectedMap,
  respawn: (full) => { assertRoomControls(); sendReset(full); },
  teleport: (p, yawDeg) => { assertFlightSetup(); teleport(p, yawDeg); },
  cliBatch: (lines) => bridge.cliBatch(lines),
  sync: () => bridge.sync(),
  setOps: (config) => bridge.setOps(config),
  injectFaults: (faults) => bridge.opsFaults(faults),
  dropPayload: () => bridge.opsDrop(),
  apRequest: (op) => bridge.apRequest(op),
  mavlinkWrite: (bytes) => bridge.send({ type: 'mavlink', data: bytes }),
  hardwareCli: async (keepOsdLayout, propsOut) => (await import('./bf/defaults')).simHardwareCli(ctx.build, { keepOsdLayout, propsOut }),
  fly: () => { if (ctx.menuOpen) gameMenu.resume(); },
  pause: () => { if (!ctx.menuOpen) { gameMenu.inFlight = true; gameMenu.open('pause'); } },
});

let specSeq = 0;
function applySpec(s: DroneSpec) {
  if (garage?.switching) throw new Error('Wait for the current garage build switch to finish.');
  if (!ctx.flightSchool) garage?.leave();
  ctx.input.disarm();
  ctx.send({ type: 'spec', spec: s });
  adoptSpec(s);
}
function adoptSpec(s: DroneSpec) {
  trials?.stop();
  stopFreestyle('Flight changed');
  ctx.replay?.close(); // a replay on screen puts the live quad back first
  ctx.spec = s;
  if (!ctx.flightSchool) store(KEYS.spec, s);
  ctx.mountQ = cameraMountQuat(s.cameraUptiltDeg);
  // the rendered quad: a prop whose precomputed BEMT table isn't here yet waits for it (a short
  // download) instead of building it on the main thread (~1.2 s); the newest spec wins
  const n = ++specSeq;
  if (hasPropTable(s.prop) && droneMeshReady(s)) showBuild(s);
  // (a failed download still shows the new build: the table is then made here, the mesh falls back)
  else void Promise.all([preloadPropTable(s.prop), preloadDroneMesh(s)]).catch((e) => console.warn('build assets', e)).then(() => { if (n === specSeq) showBuild(s); });
}
function showBuild(s: DroneSpec) {
  // a replay is on screen: it owns ctx.build / the mesh until it ends, then the live build is this one
  if (ctx.replay) { ctx.afterReplay = () => showBuild(s); return; }
  ctx.build = buildDrone(s);
  ctx.scene.scene.remove(ctx.drone.root); ctx.drone.dispose();
  ctx.drone = makeDroneModel(ctx.build); ctx.scene.scene.add(ctx.drone.root);
  ctx.fpv.setVideo(ctx.build.info.components.video, ctx.view.renderScale);
}

let applyingRoomMap = false;
let heatRules: { key: string; map: string; prepared: boolean; previous: Pick<SimSettings, 'timeScale' | 'wind'> } | null = null;
const heatWind = { speed: 0, direction: 0, turbulence: 0, gusts: 0 };
const mapKey = (id: string, course = '', spawn = '') => `${id}/${course}/${spawn}`;
const selectedMapKey = () => mapKey(ctx.sim.mapId, ctx.sim.courseId, ctx.sim.spawnId);
let renderedMapKey = selectedMapKey(), workerMapKey = '';
const mapReadyListeners = new Set<() => void>();
function updateMapReadiness() {
  const selected = selectedMapKey();
  ctx.mapReady = workerMapKey === selected && renderedMapKey === selected;
  for (const listener of mapReadyListeners) listener();
}

function waitForSelectedMap() {
  const expected = selectedMapKey();
  return new Promise<void>((resolve, reject) => {
    const finish = (reason?: string) => {
      clearTimeout(timer);
      mapReadyListeners.delete(check);
      if (reason) reject(new Error(reason)); else resolve();
    };
    const check = () => {
      if (selectedMapKey() !== expected) finish('The flight map changed while the course was loading.');
      else if (ctx.mapReady) finish();
    };
    const timer = setTimeout(() => finish('The simulator did not finish loading the course.'), 15_000);
    mapReadyListeners.add(check);
    check();
  });
}
/** Rebuild the rendered scene of the current map (new map, or the time of day changed). */
function rebuildScene() {
  ctx.replay?.close();
  ctx.scene.scene.remove(ctx.drone.root); ctx.scene.dispose();
  ctx.scene = buildScene(ctx.map, { timeOfDay: ctx.view.timeOfDay }); ctx.scene.scene.add(ctx.drone.root);
}
/** Rebuild the rendered world for a map that is loaded (preloaded or built in). */
function showMap(id: string) {
  ctx.map = withSpawn(withCourse(MAPS[id](), ctx.sim.courseId), ctx.sim.spawnId); ctx.world = new PrimitiveWorld(ctx.map);
  rebuildScene();
  resetLaps(ctx);
  renderedMapKey = selectedMapKey();
  updateMapReadiness();
}
function applySim(s: SimSettings, reloadMap = false) {
  if (heatRules) s = { ...s, mapId: heatRules.map, courseId: '', spawnId: '', timeScale: 1, wind: heatWind };
  else if ((ctx.mp.spectating || ctx.mp.mapLocked) && ctx.mp.map && hasMap(ctx.mp.map)) {
    s = { ...s, mapId: ctx.mp.map, courseId: '', spawnId: '' };
  }
  const shown = ctx.map.id; // what is on screen (and what the physics flew so far)
  const mapChanged = reloadMap || s.mapId !== ctx.sim.mapId || (s.courseId ?? '') !== (ctx.sim.courseId ?? '') || (s.spawnId ?? '') !== (ctx.sim.spawnId ?? '');
  if (mapChanged) { ctx.mapReady = false; workerMapKey = ''; }
  if (mapChanged || s.timeScale !== ctx.sim.timeScale) { stopFreestyle('Flight changed'); trials?.stop(); }
  // the pilot picked another physics rate: that one is theirs (and the governor's no longer applies)
  if (s.physicsHz !== ctx.sim.physicsHz) { chosenHz = s.physicsHz; governedHz = null; }
  ctx.sim = s;
  if (!ctx.flightSchool) storeSim(heatRules ? { ...s, ...heatRules.previous } : s);
  if (mapChanged) updateMapReadiness();
  // loading is async (Quake maps fetch their sources): remember now whether the room asked for it
  const fromRoom = applyingRoomMap;
  if (mapChanged) void preloadMap(s.mapId).then(() => {
    if (ctx.sim.mapId !== s.mapId) return; // superseded while loading
    showMap(s.mapId);
    if (ctx.mp.connected && !fromRoom && !isLocalMap(s.mapId)) ctx.mp.sendMap(s.mapId); // the room flies one shared map
  }, (e) => {
    if (ctx.sim.mapId !== s.mapId) return;
    // physics and render must never disagree: stay on the map on screen and send the worker back to it
    ctx.log(`Map ${s.mapId} failed to load (${(e as Error)?.message ?? e}); staying on ${ctx.map.name}`);
    ctx.sim = { ...ctx.sim, mapId: hasMap(shown) ? shown : 'field' };
    if (!ctx.flightSchool) storeSim(ctx.sim);
    updateMapReadiness();
    if (ctx.sim.mapId !== ctx.map.id) showMap(ctx.sim.mapId);
    ctx.send({ type: 'settings', settings: { ...ctx.sim, paused: ctx.menuOpen } });
  });
  ctx.send({ type: 'settings', settings: { ...s, paused: ctx.menuOpen } });
}
/** The worker reports which map its physics actually loaded: the renderer follows its fallback. */
function onWorkerMap({ id, requested, courseId, spawnId, ringHead, ok, error }: MapLoaded) {
  workerMapKey = mapKey(id, courseId, spawnId);
  ctx.mapRingHead = ringHead;
  updateMapReadiness();
  if (id === ctx.sim.mapId) return;
  if (!ok && requested === ctx.sim.mapId) {
    ctx.sim = { ...ctx.sim, mapId: id };
    if (!ctx.flightSchool) storeSim(ctx.sim);
    updateMapReadiness();
    void preloadMap(id).then(() => {
      if (ctx.sim.mapId !== id) return;
      showMap(id);
      ctx.log(`Map ${requested} failed to load in the simulator${error ? ` (${error})` : ''}; flying ${ctx.map.name} instead`);
    }, (e) => ctx.log(`Map ${id} failed to load: ${e}`));
    return;
  }
  // the worker flies a map we don't show (an older request, or our own fallback at start-up): resync
  ctx.send({ type: 'settings', settings: { ...ctx.sim, paused: ctx.menuOpen } });
}

// maps loaded from disk: the worker needs them too; reloading the selected one rebuilds it
onLocalMap((id, info, urls) => {
  ctx.send({ type: 'registerMap', id, info, urls });
  if (ctx.sim.mapId === id) applySim(ctx.sim, true);
});

function applyView(v: ViewSettings) {
  const fontChanged = v.osdFont !== ctx.view.osdFont, scaleChanged = v.renderScale !== ctx.view.renderScale, todChanged = v.timeOfDay !== ctx.view.timeOfDay;
  ctx.view = v; store(KEYS.view, v);
  if (todChanged) rebuildScene();
  if (fontChanged) void ctx.osd.setFont(v.osdFont);
  if (scaleChanged) ctx.fpv.setVideo(ctx.build.info.components.video, v.renderScale);
  ctx.audio.enabled = v.audio; ctx.audio.volume = v.volume; ctx.audio.beeperLevel = v.beeperVolume;
}

// ---------------------------------------------------------------------------------------------
// Input: poll fast (250 Hz) for low latency, independent of the render rate
const input = ctx.input;
input.onReset = () => {
  if (roomControlsLocked()) return;
  stopFreestyle('Reset');
  onRespawn(ctx); apiHost.onRespawn();
  ctx.send({ type: 'reset', repair: true });
};
input.onMenu = () => (ctx.editor ? ctx.editor.onMenu() : gameMenu.toggle());
input.onAction = (a) => simAction(a);
/** Shared by keyboard keys and controller buttons (B, D-pad). */
function simAction(a: SimAction) {
  if (roomControlsLocked()) return;
  if (a === 'camera') { const order: ViewSettings['view'][] = ['fpv', 'chase', 'los']; applyView({ ...ctx.view, view: order[(order.indexOf(ctx.view.view) + 1) % 3] }); }
  if (a === 'telemetry') applyView({ ...ctx.view, telemetry: !ctx.view.telemetry });
  if (a === 'drill' && !heatRules && !ctx.flightSchool) {
    stopFreestyle('Flight changed');
    toggleDrill(ctx);
    gameMenu.activeMode = ctx.drill.on ? 'drill' : gameMenu.activeMode === 'drill' ? 'free' : gameMenu.activeMode;
    ctx.freestyleMode = gameMenu.activeMode === 'freestyle';
  }
  if (a === 'battery') sendReset(true);
  if (a === 'spectrum') ctx.send({ type: 'spectrum', on: spectrum.toggle() });
  if (a === 'markPoint') markPoint(ctx);
  if (a === 'recallPoint' && !heatRules) recallPoint(ctx, () => { stopFreestyle('Reset'); ctx.link.reset(); apiHost.onRespawn(); });
}
// ~1 kHz, timestamped samples into the shared stick ring (~125 Hz while a menu has the controls and the
// simulation is paused; back to full rate the moment the menu hands them back)
// (a program flying through the control API replaces the pilot's channels; the pad is still polled
// for the menu and for taking the controls back)
const parkedChannels = new Float32Array([1500, 1500, 1000, 1500, 1000, 1000, 1000, 1000, 1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500]);
const stickPoller = WorkerBridge.pollSticks(sh, () => {
  const ch = input.poll();
  return roomControlsLocked() || pendingFreestyle || garage?.switching ? parkedChannels : apiHost.rc ?? ch;
}, () => (apiHost.rc ? null : input.active), { slow: () => input.suspended });
input.onResume = stickPoller.wake;
let dvr: Dvr | null = null, loadingDvr = false;
function toggleDvr() {
  if (dvr) { dvr.toggle(); return; }
  if (loadingDvr) return;
  loadingDvr = true;
  void import('./app/dvr').then(({ initDvr }) => {
    dvr = initDvr(ctx);
    if (!ctx.menuOpen) dvr.toggle();
  }, () => ctx.log('The video recorder could not load.')).finally(() => { loadingDvr = false; });
}
window.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
  if (ctx.menuOpen) return; // the menu handles its own keys
  if (e.repeat) return; // one action per press (held R spammed resets, C cycled cameras)
  if (e.code === 'Escape') gameMenu.toggle();
  if (e.code === 'KeyV' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (!target?.isContentEditable && target?.tagName !== 'TEXTAREA' && target?.tagName !== 'SELECT') toggleDvr();
  }
  if (e.code === 'KeyR' && !roomControlsLocked()) sendReset();
  if (e.code === 'KeyL' && !roomControlsLocked() && !Atomics.load(ctx.sh.ctrl, 5)) gameMenu.openInitials(); // post a new personal best (disarmed)
  const a = ({ KeyC: 'camera', KeyH: 'telemetry', KeyG: 'drill', KeyB: 'battery', KeyF: 'spectrum', [`Key${PRACTICE_KEYS.markPoint}`]: 'markPoint', [`Key${PRACTICE_KEYS.recallPoint}`]: 'recallPoint' } as Record<string, SimAction>)[e.code];
  if (a) simAction(a);
});
// Every page gesture (not just the first) unlocks / resumes audio: controller input can't, and the
// browser may suspend the context later (tab switch, audio device change).
for (const ev of ['pointerdown', 'keydown', 'touchstart'] as const) window.addEventListener(ev, () => ctx.audio.unlock(), { capture: true });
// Tab hidden while flying: pause (the sim keeps running in its worker otherwise) and silence the
// motors. Coming back stays paused on the pause menu; sound resumes with the next click or key.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (!ctx.menuOpen) { gameMenu.inFlight = true; gameMenu.open('pause'); }
  ctx.audio.update([0, 0, 0, 0], 0, 2, 14); // no frames run while hidden: ramp the motor voices down now
});

// ---------------------------------------------------------------------------------------------
// Live multiplayer: remote pilots' poses arrive through the room relay and are drawn in our scene.
function applyRoomMap(m: string) {
  applyingRoomMap = true;
  applySim({ ...ctx.sim, mapId: m, courseId: '', spawnId: '' }); // the room shares the map; everyone flies its default course
  applyingRoomMap = false;
  ctx.log(`Room switched the map to ${MAP_LIST[m]?.name ?? m}`);
}
ctx.mp.onMap = (m) => {
  if (m === ctx.sim.mapId && !ctx.sim.courseId && !ctx.sim.spawnId) return;
  // a user map this pilot doesn't have: a consent card, then download + verify (userMapsHost.ts)
  if (!hasMap(m)) { if (isUserMapId(m)) void userMaps.offerRoomMap(m); return; }
  applyRoomMap(m);
};
/** room: name / visibility, used if we are the first pilot in (the host) */
function joinRoom(code: string, room?: { name: string; public: boolean }, role?: RoomRole) {
  trials?.stop();
  stopFreestyle('Flight changed');
  selectRaceGhost(ctx, null);
  const p = loadPilot();
  ctx.mp.join(code, { name: p.name, color: p.color, frame: ctx.build.info.components.frame.sizeClass, map: ctx.sim.mapId, room, role });
  history.replaceState(null, '', inviteLink(code));
}

function roomControlsLocked() {
  const { mp } = ctx;
  return mp.spectating || (!!mp.myHeatRacer && (mp.heatPhase() === 'countdown' || (heatRules !== null && !heatRules.prepared)));
}

function assertRoomControls() {
  if (roomControlsLocked()) throw new Error('Flight controls are unavailable while spectating or while a heat is preparing to start.');
}

function assertFlightSetup() {
  assertRoomControls();
  if (heatRules) throw new Error('Finish the current heat before changing the flight setup.');
  if (garage?.switching) throw new Error('Wait for the current garage build switch to finish.');
}

function syncRoomHeat() {
  const { mp } = ctx, heat = mp.heat, phase = mp.heatPhase();
  if (heat && mp.myHeatRacer && !mp.spectating && (phase === 'countdown' || phase === 'running') && hasMap(heat.map)) {
    if (garage?.switching) return;
    const key = `${mp.room}:${heat.id}`;
    if (heatRules?.key !== key) {
      const previous = heatRules?.previous ?? { timeScale: ctx.sim.timeScale, wind: ctx.sim.wind };
      heatRules = { key, map: heat.map, previous, prepared: false };
      applySim(ctx.sim);
    }
    if (heatRules.prepared || !ctx.mapReady) return;
    heatRules.prepared = true;
    gameMenu.activeMode = 'race';
    startFlight('race');
  } else if (heatRules && (!mp.active || mp.spectating || phase === 'finished' || !heat)) {
    const { previous } = heatRules;
    heatRules = null;
    applySim({ ...ctx.sim, ...previous });
  }
}

// ---------------------------------------------------------------------------------------------
// HUD + menu (title screen, new game, server browser, settings, Betaflight guide, pause)
const hudCtl = new HudController(ctx, sticks, spectrum);
hudCtl.hud.onMenuTap = () => gameMenu.toggle(); // the Esc key hint is a button on touch screens
hudCtl.onPostLap = () => gameMenu.openInitials();
hudCtl.onShareLap = () => { const p = ctx.lb.pending; if (p) gameMenu.openShare({ map: p.map, course: p.course, cls: p.cls }); };
appEl.append(hudCtl.hud.root);
// the view at each new personal best (share cards), and the newest best of this session
const shots = new PbShots(ctx);

function blackboxPanel(): HTMLElement {
  const root = el('div', { class: 'panel' });
  const bblStatus = el('p', { class: 'note' }, '');
  // Betaflight's own log from its serial blackbox port: a real .bbl for Blackbox Explorer / PIDtoolbox
  const downloadBbl = async () => {
    bblStatus.textContent = 'Collecting the Betaflight log…';
    const { data, sessions } = await bridge.getBbl();
    if (!data.byteLength) { bblStatus.textContent = 'No Betaflight log yet: it records from arming to disarming.'; return; }
    const a = el('a', { href: URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' })), download: `fpv-sim-${new Date().toISOString().replace(/[:.]/g, '-')}.bbl` }) as HTMLAnchorElement;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    bblStatus.textContent = `Downloaded ${sessions} flight${sessions === 1 ? '' : 's'} (${(data.byteLength / 1048576).toFixed(1)} MB).`;
  };
  const render = () => root.replaceChildren(el('section', { class: 'sec' }, el('h3', {}, 'Blackbox-lite recorder'),
    el('p', {}, `Records the 1 kHz true state, raw gyro, motor DShot outputs and RPM, battery and your RC sticks whenever the quad is armed (the last ${Math.round(ctx.blackbox.seconds / 60)} minutes are kept). ${ctx.blackbox.length} samples recorded.`),
    el('div', { class: 'actions' }, el('button', { class: 'primary', onclick: () => ctx.blackbox.download() }, 'Download CSV'), el('button', { onclick: () => { ctx.blackbox.clear(); render(); } }, 'Clear'))),
  el('section', { class: 'sec' }, el('h3', {}, 'Betaflight blackbox (.bbl)'),
    el('p', {}, 'Betaflight logs every armed flight itself at 2 kHz (blackbox on a serial port, as with an OpenLog): gyro raw and filtered, PID terms, setpoints, RC, motors, eRPM, battery. Opens in Blackbox Explorer and PIDtoolbox like a log from a real quad. The newest 32 MB are kept.'),
    el('div', { class: 'actions' }, el('button', { class: 'primary', onclick: () => void downloadBbl() }, 'Download .bbl'), el('button', { onclick: () => { bridge.clearBbl(); bblStatus.textContent = 'Betaflight log cleared.'; } }, 'Clear')),
    bblStatus));
  render();
  return root;
}
/** New game / respawn from the menu: repaired quad, fresh battery, the chosen mode. */
function startFlight(mode: GameMode, restart = false) {
  ctx.freestyleMode = mode === 'freestyle';
  if (!restart) trials?.stop();
  if (mode !== 'race') selectRaceGhost(ctx, null);
  toggleDrill(ctx, mode === 'drill');
  resetLaps(ctx);
  sendReset(true);
  if (mode === 'freestyle') {
    const request: NonNullable<typeof pendingFreestyle> = {};
    pendingFreestyle = request;
    void Promise.all([import('./app/freestyle'), bridge.sync()]).then(([{ FreestyleRun }]) => {
      if (pendingFreestyle !== request) return;
      request.start = () => {
        ctx.freestyle ??= new FreestyleRun();
        ctx.freestyle.start(ctx.map, ctx.sh);
      };
    }).catch((e) => {
      if (pendingFreestyle !== request) return;
      pendingFreestyle = null;
      ctx.log(`Freestyle could not start: ${e instanceof Error ? e.message : e}`);
    });
  }
}

function leaveRoomForSolo() {
  if (!ctx.mp.room) return;
  ctx.mp.leave();
  history.replaceState(null, '', location.pathname);
}

async function startFlightLesson(lesson: FlightLesson) {
  const { trainingSession } = await import('./training/session');
  leaveRoomForSolo();
  stopFreestyle('Flight changed');
  trials?.stop();
  selectRaceGhost(ctx, null);
  ctx.freestyleMode = false;
  gameMenu.activeMode = lesson.id === 'first-lap' ? 'race' : 'free';
  const session = trainingSession({ ctx, api: apiHost, fly: () => { toggleDrill(ctx, false); gameMenu.resume(); } });
  await session.startLesson(lesson, () => gameMenu.open('flightSchool'));
}

async function raceSetup(target: Pick<RaceLapSource, 'map' | 'course' | 'cls'>) {
  const current = ctx.spec;
  const spec = droneClass(current) === target.cls ? current : PRESETS.find((preset) => droneClass(preset) === target.cls);
  if (!spec) throw new Error('Select a drone in the same class before starting this race.');
  if (!hasMap(target.map)) throw new Error('This course’s map is not installed.');
  await Promise.all([preloadMap(target.map), preloadPropTable(spec.prop), preloadDroneMesh(spec)]);
  const map = withCourse(MAPS[target.map](), target.course);
  if (!map.gates.length || courseOf(map) !== target.course) throw new Error('This race course is unavailable.');
  return { map, spec };
}

async function launchRace(map: string, course: string, spec: DroneSpec, stillCurrent: () => boolean) {
  leaveRoomForSolo();
  if (spec !== ctx.spec) applySpec(structuredClone(spec));
  applySim({ ...ctx.sim, mapId: map, courseId: course, spawnId: '', timeScale: 1 });
  await waitForSelectedMap();
  if (!stillCurrent()) return false;
  selectRaceGhost(ctx, null);
  gameMenu.activeMode = 'race';
  startFlight('race');
  return true;
}

async function raceLap(bytes: Uint8Array, source: RaceLapSource, stillCurrent: () => boolean) {
  const { prepareRaceGhost } = await import('./app/raceGhost');
  const { map, spec } = await raceSetup(source);
  const ghost = await prepareRaceGhost(bytes, source, map, spec);
  if (!stillCurrent() || !await launchRace(source.map, source.course, spec, stillCurrent)) return false;
  selectRaceGhost(ctx, ghost);
  return true;
}

const loadTrials = () => import('./app/weekly').then(({ WeeklyTrials }) => (trials ??= new WeeklyTrials()));
async function startWeekly(event: WeeklyEvent, stillCurrent: () => boolean) {
  const [{ spec }, weekly] = await Promise.all([raceSetup(event), loadTrials()]);
  if (!stillCurrent() || !await launchRace(event.map, event.course, spec, stillCurrent)) return;
  weekly.start(event);
  gameMenu.resume();
}

async function activateGarageBuild(spec: DroneSpec, tune: string | null) {
  const { saveTuneBackup } = await import('./bf/tunes');
  if (Atomics.load(sh.ctrl, 5)) throw new Error('Disarm the aircraft before switching builds.');
  if (heatRules) throw new Error('Finish the current heat before switching builds.');
  input.disarm();
  const before = specSeq;
  const result = await bridge.garageApply(spec, tune);
  if (!result.ok) throw new Error(result.message);
  if (result.backup && !saveTuneBackup(result.backup)) ctx.log('The previous Betaflight tune could not be saved in this browser.');
  if (before !== specSeq) throw new Error('Another build was selected during the switch.');
  adoptSpec(spec);
  flushStore();
}

async function captureGarageTune() {
  const [{ captureTune }, { apVehicle }] = await Promise.all([import('./bf/tunes'), import('./ap/apConfig')]);
  if (apVehicle(ctx.spec)) throw new Error('Switch to a Betaflight build to copy its tune.');
  if (Atomics.load(sh.ctrl, 5)) throw new Error('Disarm the aircraft before capturing its tune.');
  return captureTune(bridge);
}
/**
 * A settings tab whose code loads the first time it is opened (the Controller, Betaflight and Drone
 * builder panels are ~45 kB that the menu doesn't need to open): a "Loading…" placeholder that the
 * panel replaces once its chunk is in; from then on the panel renders at once, as before. A tab left
 * before its chunk arrived is not rendered into the detached placeholder (its listeners would never
 * be unmounted). The chunks are fetched in the background a few seconds after the menu is up.
 */
function lazyTab<M>(load: () => Promise<M>, render: (m: M) => HTMLElement): { render: () => HTMLElement; warm: () => void } {
  let mod: M | undefined, pending: Promise<M> | undefined;
  const get = () => (pending ??= load().then((m) => (mod = m), (e) => { pending = undefined; throw e; }));
  return {
    render: () => {
      if (mod) return render(mod);
      const box = el('div', { class: 'panel', 'aria-busy': 'true' }, el('p', { class: 'note' }, 'Loading…'));
      get().then((m) => { if (box.isConnected) box.replaceWith(render(m)); },
        (e) => { if (box.isConnected) box.replaceChildren(el('p', {}, `This panel failed to load: ${(e as Error)?.message ?? e}. Check the connection and open it again.`)); });
      return box;
    },
    warm: () => { get().catch(() => { /* retried when opened */ }); },
  };
}
const controllerLazy = lazyTab(() => import('./ui/inputPanel'), (m) => m.inputPanel(input));
const bfLazy = lazyTab(() => Promise.all([import('./ui/bfPanel'), import('./bf/defaults')]), ([p, d]) => p.bfPanel(bridge, {
  hardwareCli: (keepOsdLayout, propsOut) => d.simHardwareCli(ctx.build, { keepOsdLayout, propsOut }),
  propsOut: () => ctx.spec.propDirection === 'props-out',
  setPropsOut: (out) => applySpec({ ...ctx.spec, propDirection: out ? 'props-out' : 'props-in' }),
  factoryReset: () => ctx.send({ type: 'factoryReset' }),
}));
const loadGarage = () => import('./app/garage').then(({ Garage }) => (garage ??= new Garage(ctx.spec)));
const builderLazy = lazyTab(() => Promise.all([import('./ui/builderPanel'), loadGarage()]), ([m, builds]) => m.builderPanel(() => ctx.spec, (s) => { applySpec(s); gameMenu.resume(); }, { garage: builds }));
const garageLazy = lazyTab(() => Promise.all([import('./ui/garagePanel'), loadGarage()]), ([m, builds]) => m.garagePanel(builds, { getSpec: () => ctx.spec, activate: activateGarageBuild, captureTune: captureGarageTune }));
const simLazy = lazyTab(() => import('./ui/settingsPanel'), (m) => m.settingsPanel(ctx.sim, ctx.view, applySim, applyView, {
  video: () => ctx.build.info.components.video,
  effectiveLatencyMs: () => (ctx.fpv as { effectiveLatencyMs?: number }).effectiveLatencyMs,
}, () => ctx.sim));
const researchLazy = lazyTab(() => import('./ui/researchPanel'), (m) => m.researchPanel({ ctx, api: apiHost, bridge, fly: () => gameMenu.resume() }));
const trainingLazy = lazyTab(() => import('./ui/trainingPanel'), (m) => m.trainingPanel({ ctx, api: apiHost, fly: () => { toggleDrill(ctx, false); gameMenu.resume(); } }));
const controllerTab = controllerLazy.render, bfTab = bfLazy.render, builderTab = builderLazy.render;

// Map builder (src/editor/, its own chunk with the Build screen): it takes the screen with the
// simulation held paused, and hands it back to fly the draft as a local map.
/** the menu or the editor has the screen: the sim is paused and the controls belong to it */
const holdSim = (on: boolean) => { ctx.menuOpen = on; input.suspended = on; ctx.send({ type: 'settings', settings: { ...ctx.sim, paused: on } }); };
let editorFlew = false; // flying a map from the builder: the pause menu offers "Back to editor"
const editorHost: EditorHost = {
  ctx,
  enter: (v) => { ctx.replay?.close(); ctx.editor = v; editorFlew = false; gameMenu.close(); holdSim(true); },
  leave: () => { ctx.editor = null; gameMenu.open('build'); },
  fly: (o) => {
    ctx.editor = null; editorFlew = true;
    applySim({ ...ctx.sim, mapId: o.mapId, courseId: o.courseId, spawnId: o.spawnId });
    const mode: GameMode = o.race ? 'race' : 'free';
    gameMenu.activeMode = mode; gameMenu.inFlight = true;
    startFlight(mode);
    holdSim(false);
  },
  runScenario: async (doc) => {
    ctx.editor = null; editorFlew = true; gameMenu.inFlight = true; holdSim(false);
    try {
      const b = await apiHost.backend();
      const off = b.listen('episode', (e) => { ctx.log(`Scenario ended (${(e as { reason: string }).reason})`); off(); });
      await b.call('reset', { scenario: doc, pilot: true });
    } catch (e) { ctx.log(`This scenario can't run: ${(e as Error)?.message ?? e}`); gameMenu.open('pause'); }
  },
  // publish to the user-maps service (lazy: the dialog and the uploader load on first use)
  onPublish: async (files, meta) => { await (await import('./net/userMaps')).publishDialog(files, meta); },
};
const loadEditor = () => import('./editor/session');
const buildLazy = lazyTab(loadEditor, (m) => m.buildScreen(editorHost));

const gameMenu = new GameMenu({
  input, mp: ctx.mp,
  spec: () => ctx.spec, applySpec,
  sim: () => ctx.sim, applySim: (s) => applySim(s),
  build: () => ctx.build,
  fwStatus: () => ctx.fwStatus,
  fwName: () => fwName,
  settingsTabs: [
    { id: 'sim', label: 'Simulation', icon: 'sliders', render: simLazy.render },
    { id: 'controller', label: 'Controller', icon: 'gamepad', render: controllerTab },
    { id: 'bf', label: 'Betaflight', icon: 'cpu', render: bfTab },
    { id: 'builder', label: 'Drone builder', icon: 'wrench', render: builderTab },
    { id: 'garage', label: 'Garage', icon: 'drone', render: garageLazy.render },
    { id: 'mp', label: 'Multiplayer', icon: 'users', render: () => multiplayerPanel(ctx.mp, joinRoom) },
    { id: 'blackbox', label: 'Blackbox', icon: 'database', render: blackboxPanel },
    { id: 'training', label: 'Training', icon: 'target', render: trainingLazy.render },
    { id: 'research', label: 'Research', icon: 'activity', render: researchLazy.render },
  ],
  startFlight, joinRoom, startFlightLesson, startWeekly, loadTrials,
  mapForReadyCheck: () => ctx.mapReady ? ctx.map.id : '',
  switchingBuild: () => !!garage?.switching,
  freestyleResult: () => ctx.freestyle?.result ?? null,
  // menu buttons must not arm / switch modes / respawn; the editor keeps the sim paused when the menu closes into it
  onOpenChange: (open) => holdSim(open || !!ctx.editor),
  board: ctx.lb,
  track: () => ({ map: ctx.map.id, course: courseOf(ctx.map), cls: droneClass(ctx.spec) }),
  lastLap: () => { const l = ctx.replays.last; return l ? { lapMs: l.lap.meta.lapMs, replay: l.replay, comparison: l.lap.comparison } : null; },
  raceLap,
  ghostName: () => ctx.race.ghost?.source.name ?? null,
  clearGhost: () => selectRaceGhost(ctx, null),
  // the replay player (and its scene swap) load the first time a replay is opened
  watch: async (bytes, label, ui) => (await import('./ui/replay/player')).openPlayer(ctx, bytes, label, ui),
  shots,
  buildScreen: buildLazy.render,
  editorBack: () => (editorFlew && !ctx.editor ? () => void loadEditor().then((m) => m.resumeEditor(editorHost), (e) => ctx.log(`The map builder failed to load: ${e}`)) : null),
});
appEl.append(gameMenu.root);
const userMaps = installUserMaps({ ctx, applySim: (s) => applySim(s), applyRoomMap, selected: (id) => gameMenu.pickMap(id) });

// ---------------------------------------------------------------------------------------------
if (startupMap) onWorkerMap(startupMap);
ctx.mp.listen(syncRoomHeat);
startFrameLoop(ctx, {
  backdrop: () => gameMenu.backdrop,
  dimmed: () => gameMenu.dimmed,
  openRoomMenu: () => gameMenu.toggle(),
  afterFrame: () => {
    if (ctx.mp.heat || heatRules) syncRoomHeat();
    if (ctx.mapReady && pendingFreestyle?.start) { pendingFreestyle.start(); pendingFreestyle = null; }
    const freestyle = ctx.freestyle;
    if (!ctx.menuOpen && freestyle?.active) {
      freestyle.pump(sh);
      if (!freestyle.active) gameMenu.open('freestyleScore');
    }
    hudCtl.update();
    shots.afterFrame();
  },
});

// invite links: ?room=CODE joins that room on load
{
  const code = new URLSearchParams(location.search).get('room')?.toUpperCase();
  if (code && /^[A-Z0-9]{4,8}$/.test(code)) joinRoom(code);
}
gameMenu.open('title');
bootDone();
void userMaps.boot(savedUserMap); // ?map=u-… links, or the user map flown last session
apiHost.installWindowApi();
void apiHost.connectFromUrl().catch((e) => ctx.log(`Control API: ${(e as Error)?.message ?? e}`));
// The title backdrop's shaders, compiled in the background while the menu is up, so its first frame
// (once the simulation runs) doesn't stall on them. Only where the driver links in parallel
// (KHR_parallel_shader_compile): without it compileAsync blocks just like the first frame would.
if (renderer.extensions.has('KHR_parallel_shader_compile')) {
  const cam = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, 0.02, 3000);
  renderer.compileAsync(ctx.scene.scene, cam).catch(() => { /* the first frame compiles them */ });
}
// in the background once the menu is up: "Fly now"'s quad (the easiest one) gets its prop table,
// and the settings panels that load on first use get their code
setTimeout(() => {
  if (EASY_SPEC.prop !== spec0.prop) void preloadPropTable(EASY_SPEC.prop);
  controllerLazy.warm(); bfLazy.warm(); builderLazy.warm();
}, 3000);
// replay permalinks: ?replay=<entry id>[&t=<s>] plays that leaderboard lap over the title screen
{
  const rl = parseReplayLink(location.search);
  if (rl) void gameMenu.watchEntry(rl.id, rl.t);
}

// debugging handle (inspect from devtools), see `debug` above
if (debug) (window as any).__fpv = {
  ctx, mp: ctx.mp, menu: gameMenu, hud: hudCtl.hud, input, link: ctx.link, sh: ctx.sh, R, REC, sampleRing, newestTime, replays: ctx.replays, shots,
  teleport: (x: number, y: number, z: number, yawDeg = 0) => teleport({ x, y, z }, yawDeg),
  osdCells: () => hudCtl.osdCells(), frameRect: () => ctx.fpv.layout.frame,
  get scene() { return ctx.scene.scene; }, get tel() { return ctx.tel; }, get spectrum() { return spectrum.data; },
  cli: (lines: string[]) => bridge.cliBatch(lines),
};
