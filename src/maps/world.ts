// Map description shared by the physics worker (collision) and the renderer (geometry).
// Everything is analytic primitives (incl. convex brushes from Quake maps) + a heightfield, so
// collision is exact and needs no meshes.
// Coordinates: ENU metres (x east, y north, z up).
import { CollisionWorld, ContactHit, MATERIALS, SurfaceMaterial } from '../sim/contact';
import { V3 } from '../sim/math';
import type { WakeZone, WindVolume } from '../sim/wind';
import type { QuakeLevel } from './quakeMap';

export type Material = keyof typeof MATERIALS;

export interface BoxPrim { kind: 'box'; c: V3; half: V3; yaw: number; pitch?: number; mat: Material; color?: number; tag?: string; visual?: 'concrete' | 'brick' | 'metal' | 'wood' | 'gate' | 'pad' | 'glass' | 'plain' | BoxDecor; text?: string; texture?: string } // texture: image URL (map packages), overrides visual
/** Render looks for boxes: self-lit LED panel, printed banner / video screen (showing `text`), see-through safety net. */
export type BoxDecor = 'led' | 'banner' | 'screen' | 'net';
export interface CylPrim { kind: 'cyl'; c: V3; r: number; h: number; mat: Material; color?: number; tag?: string } // c = base centre, vertical
export interface SpherePrim { kind: 'sphere'; c: V3; r: number; mat: Material; color?: number; tag?: string }
/** Convex polyhedron: planes = (nx, ny, nz, d) per face, outward normals, inside where n·p <= d. edges = (a, b) xyz pairs. */
export interface BrushPrim { kind: 'brush'; c: V3; planes: Float64Array; edges: Float64Array; min: V3; max: V3; mat: Material; tag?: string }
export type Prim = BoxPrim | CylPrim | SpherePrim | BrushPrim;

/**
 * A timed obstacle. c = bottom centre of the counted opening (dive: frame centre; flag: pole foot),
 * yaw = direction of travel (CCW from +y), width x height = clear opening.
 * hurdle: wide low opening under a banner; ladder: `stack` openings on top of each other, only the
 * top one counts; onTop: the gate sits on the gate below it (no legs / bottom bar, e.g. a split-S stack).
 */
export interface GateDef {
  id: number; c: V3; yaw: number; width: number; height: number;
  kind: 'square' | 'arch' | 'flag' | 'dive' | 'hurdle' | 'ladder';
  stack?: number; onTop?: boolean;
  /** Frame tube half thickness (m), default GATE_T (12 cm tube); tiny-whoop gates use a thin one. */
  tube?: number;
}

/**
 * A light source in the map (interior fixtures, floodlights), drawn as a point light. At most
 * MAX_MAP_LIGHTS per map. intensity: three.js PointLight intensity with physical decay 2, in the
 * renderer's light units (the sun is ~4.5), so the illuminance at distance d is ~intensity / d².
 * range: cut-off distance (m), PointLight.distance.
 */
export interface MapLight { pos: V3; color: number; intensity: number; range: number }
export const MAX_MAP_LIGHTS = 8;

/**
 * A separately timed gate sequence on the same map (a drill area: slalom, figure-8 ...), flown
 * instead of `gates` when selected (withCourse). Gate ids are unique across the whole map, so the
 * renderer draws every course's gates and lights up the selected course's next gate.
 */
export interface CourseDef { id: string; name: string; gates: GateDef[]; spawn?: MapDef['spawn']; pilot?: V3 }

export interface MapDef {
  id: string; name: string;
  size: number;                       // half-extent of playable area (m)
  terrain: (x: number, y: number) => number;
  groundMat: Material;
  prims: Prim[];
  gates: GateDef[];
  spawn: { pos: V3; yaw: number; groundZ?: number }; // groundZ: floor height at spawn (default: terrain)
  sun: { azimuthDeg: number; elevationDeg: number }; // sky 'night': the moon
  sky: 'clear' | 'overcast' | 'dusk' | 'night';
  wakeZones: WakeZone[];               // obstacle footprints (building / tree line): wake laid out downwind
  elevationM: number;
  trees: { x: number; y: number; h: number; r: number; type: 'pine' | 'oak' }[];
  ground?: boolean;                   // render the terrain mesh (default true)
  pilot?: V3;                         // pilot / video receiver position (default: beside the spawn)
  windScale?: number;                 // indoor maps: scale the configured wind
  indoor?: WindVolume[];              // enclosed spaces in an outdoor map: wind × scale inside
  quake?: QuakeLevel;                 // render data for maps loaded from Quake .map sources
  decor?: Prim[];                     // render-only scenery (crowds, screens, LED strips): no collision
  fog?: { color: number; density: number }; // FogExp2 override (default: from sky)
  groundTexture?: string;             // image URL for the terrain (default: from groundMat)
  meshes?: MeshInstance[];            // glTF meshes to draw (their collision, if any, is in prims)
  lights?: MapLight[];                // point lights (<= MAX_MAP_LIGHTS): interior fixtures, floodlights
  courses?: CourseDef[];              // drill areas timed on their own (gates = the default course)
  spawns?: SpawnDef[];                // named start variants (withSpawn); spawn = the default
  wind?: { speed: number; direction: number; turbulence: number; gusts: number }; // the map's suggested wind (FROM, deg)
  paths?: PathDef[];                  // polylines actors move along
  actors?: ActorDef[];                // RF components, detectors, targets (src/sim/actors.ts)
  mission?: MissionDef;               // the autopilot's mission (ArduPilot builds; src/ap/apMission.ts)
  scenarios?: { path: string; url: string }[]; // bundled fpvsim-scenario files
  collisionCell?: number;             // collision grid cell size (m), default 8; dense interiors use a finer grid
  /** An image over the terrain (aerial photo): ENU rectangle x0..x0 + w, y0..y0 + h; detail: ground texture shown through up close (0..1). */
  drape?: { url: string; x0: number; y0: number; w: number; h: number; detail: number };
  terrainRes?: number;                // terrain sample spacing (m): the ground mesh is drawn this fine (within limits)
  /** Open water at z = level wherever the terrain is below it: collision surface + rendered sea. */
  water?: { level: number; color?: number };
  geo?: { lat: number; lon: number }; // real-world position of x = y = 0 (WGS84 degrees), for GPS
}

/** A named start: the quad's pose, and optionally where the pilot / video receiver stands for it. */
export interface SpawnDef { id: string; name: string; pos: V3; yaw: number; groundZ?: number; pilot?: V3 }

/** PrimitiveWorld.losLoss: total obstruction (dB, = obstructionDb), and its solid and foliage parts. */
export interface LosLoss { db: number; hardDb: number; foliageDb: number }

/** An actor path: points in order, travelled at speed (m/s) from sim time delay (s). */
export interface PathDef { id: string; points: V3[]; speed: number; mode: 'loop' | 'pingpong' | 'once'; delay: number }

/** An ArduPilot mission: waypoints (world, m), what follows the last, takeoff altitude and speed. */
export interface MissionDef { points: V3[]; end: 'rtl' | 'land' | 'loop'; takeoffAltM: number; speedMs?: number }

/**
 * Something in the world besides the quad: an RF emitter (jammer, other traffic), a ground station
 * (relay / diversity site), a detector (camera, radar, RF) or a target. pos is where it stands (for
 * an actor on a path: the path's first point; see posAt in src/sim/actors.ts). Angles are radians.
 */
export type ActorDef = { id: string; name: string; pos: V3; path?: string } & (
  | { type: 'rf-emitter'; freqMHz: number; eirpDbm: number; bwMHz: number; duty: number; antenna?: { yaw: number; pitch: number; beam: number } }
  | { type: 'ground-station'; link: 'rc' | 'video' | 'both'; txPowerMw?: number; gainDbi: number }
  | { type: 'detector'; sensor: 'camera' | 'radar' | 'rf'; yaw: number; pitch: number; fovH: number; fovV: number; rangeM: number; r50M: number; sensitivityDbm: number; rateHz: number; confirmM: number; confirmN: number }
  | { type: 'target'; shape: 'box' | 'sphere' | 'cylinder' | 'quad' | 'vehicle' | 'person'; size: V3; radius: number; solid: boolean; color?: number }
);

/** A .glb drawn by the renderer: placed at pos (ENU), rotated by yaw about +z, uniformly scaled. */
export interface MeshInstance { url: string; pos: V3; yaw: number; scale: number }

/** The map flying course `courseId` (its gates and start), or the map itself for the default course / an unknown id. */
export function withCourse(m: MapDef, courseId?: string): MapDef {
  const c = courseId ? m.courses?.find((x) => x.id === courseId) : undefined;
  return c ? { ...m, gates: c.gates, spawn: c.spawn ?? m.spawn, ...(c.pilot && { pilot: c.pilot }) } : m;
}

/** The map starting from spawn variant `spawnId` (its pose and pilot position), or the map itself for '' / an unknown id. */
export function withSpawn(m: MapDef, spawnId?: string): MapDef {
  const s = spawnId ? m.spawns?.find((x) => x.id === spawnId) : undefined;
  if (!s) return m;
  const out: MapDef = { ...m, spawn: { pos: { ...s.pos }, yaw: s.yaw, ...(s.groundZ !== undefined && { groundZ: s.groundZ }) } };
  if (s.pilot) out.pilot = { ...s.pilot };
  return out;
}

/** Floor height under the spawn point. */
export const spawnGroundZ = (m: MapDef) => m.spawn.groundZ ?? m.terrain(m.spawn.pos.x, m.spawn.pos.y);
/** Where the pilot stands (eye height): the video link is modelled from here. */
export function pilotPos(m: MapDef, o: V3): V3 {
  if (m.pilot) { o.x = m.pilot.x; o.y = m.pilot.y; o.z = m.pilot.z; return o; }
  o.x = m.spawn.pos.x - 2; o.y = m.spawn.pos.y - 2; o.z = m.terrain(o.x, o.y) + 1.6;
  return o;
}

// ---------------------------------------------------------------------------------------------

// Sphere queries (8 kHz x ~75 collider spheres) read packed per-cell records instead of the Prim
// objects: one Float64Array per grid cell, REC numbers per prim (kind, centre, size, rotation,
// material index, bounding radius), so the hot loop has no Map lookups, no megamorphic property
// loads and rejects far prims with one squared-distance test.
const REC = 13;
const K_BOX = 0, K_CYL = 1, K_SPHERE = 2;
/**
 * Grid key of the prims too big to list cell by cell (a footprint over BIG_CELLS cells: a floor the
 * size of the map). Every query tests them as well, instead of the constructor filling a quarter of a
 * million cells with them.
 */
const BIG = -1e15, BIG_CELLS = 4096;
/** Terrain under the sphere queries: tangent planes (height + normal from 5 terrain samples), each
 *  used within PLANE_REUSE m (per axis) of where it was taken; a few kept so that all of a quad's
 *  collider spheres find one. */
const PLANE_REUSE = 0.15, PLANES = 8, PL = 9; // per plane: x, y, h, gx, gy, nx, ny, nz, water (1 / 0)

export class PrimitiveWorld implements CollisionWorld {
  private cell: number;
  private grid = new Map<number, Prim[]>();
  private boxRot = new Map<BoxPrim, { c: number; s: number; cp: number; sp: number }>();
  /** grid cells as packed records for sphere() (REC numbers per prim) */
  private packed = new Map<number, Float64Array>();
  private mats: SurfaceMaterial[] = [];
  private groundMat: SurfaceMaterial;
  /** The surface: the terrain, or the water over it (map.water) */
  private surf: (x: number, y: number) => number;
  /**
   * Contacts read the surface's own height, not the tangent plane's: sampled heightfields crease at
   * every cell edge and a shoreline creases at the water line, so a plane taken up to 15 cm away is
   * off there by centimetres to metres. Smooth procedural ground keeps the plane (exact to second
   * order, and the noise it would evaluate costs a third of a resting step).
   */
  private exactSurf: boolean;
  private planes = new Float64Array(PLANES * PL).fill(Infinity); // (no plane anywhere yet)
  private nPlanes = 0; private lastPlane = 0; private nextPlane = 0;
  private cand = new Float64Array(64 * REC); private nCand = 0; // near(): records within reach
  readonly brushes = new BrushGrid();
  // porous drag volumes (tree canopies, foliage spheres, hedges): not solid, see foliage()
  private canopies = new Map<number, (SpherePrim | BoxPrim)[]>();
  private hasCanopy = false;
  constructor(public map: MapDef) {
    this.cell = map.collisionCell ?? 8;
    this.groundMat = MATERIALS[map.groundMat];
    const t = map.terrain, wl = map.water?.level;
    this.surf = wl === undefined ? t : (x, y) => Math.max(t(x, y), wl);
    this.exactSurf = map.terrainRes !== undefined || wl !== undefined;
    for (const p of map.prims) {
      // foliage spheres and thick foliage boxes are volumes; thin ones (safety nets, flags) stay solid
      if (p.mat === 'foliage' && (p.kind === 'sphere' || (p.kind === 'box' && Math.min(p.half.x, p.half.y, p.half.z) > 0.25))) this.insertCanopy(p);
      else this.insert(p);
    }
    for (const t of map.trees) {
      const g = map.terrain(t.x, t.y), rt = t.r * 0.12;
      // the trunk's foot reaches below the lowest ground under it (a trunk on a slope must not float)
      let low = g;
      for (let k = 0; k < 8; k++) low = Math.min(low, map.terrain(t.x + rt * Math.cos(k * 0.785), t.y + rt * Math.sin(k * 0.785)));
      this.insert({ kind: 'cyl', c: { x: t.x, y: t.y, z: low - 0.2 }, r: rt, h: t.h * 0.5 + g - low, mat: 'wood' });
      const c = { x: t.x, y: t.y, z: g + t.h * 0.62 };
      this.insertCanopy({ kind: 'sphere', c, r: t.r, mat: 'foliage' });
      this.insert({ kind: 'sphere', c, r: t.r * 0.3, mat: 'wood' }); // trunk top + main limbs: solid core
    }
    this.pack();
  }
  private pack() {
    const matIx = new Map<string, number>();
    for (const [k, l] of this.grid) {
      const a = new Float64Array(l.length * REC);
      l.forEach((pr, i) => {
        if (pr.kind === 'brush') { a[i * REC] = K_SPHERE; a[i * REC + 4] = -Infinity; return; } // (never: brushes live in this.brushes)
        let m = matIx.get(pr.mat);
        if (m === undefined) { m = this.mats.length; matIx.set(pr.mat, m); this.mats.push(MATERIALS[pr.mat]); }
        const o = i * REC;
        a[o + 1] = pr.c.x; a[o + 2] = pr.c.y; a[o + 3] = pr.c.z; a[o + 11] = m;
        if (pr.kind === 'box') {
          const r = this.boxRot.get(pr)!, h = pr.half;
          a[o] = K_BOX; a[o + 4] = h.x; a[o + 5] = h.y; a[o + 6] = h.z;
          a[o + 7] = r.c; a[o + 8] = r.s; a[o + 9] = r.cp; a[o + 10] = r.sp;
          // bounding radius, a hair generous so that rounding can never reject a touching box
          a[o + 12] = Math.sqrt(h.x * h.x + h.y * h.y + h.z * h.z) * (1 + 1e-9) + 1e-9;
        } else if (pr.kind === 'cyl') { a[o] = K_CYL; a[o + 4] = pr.r; a[o + 5] = pr.h; }
        else { a[o] = K_SPHERE; a[o + 4] = pr.r; }
      });
      this.packed.set(k, a);
    }
  }
  private insertCanopy(p: SpherePrim | BoxPrim) {
    const r = p.kind === 'sphere' ? p.r : Math.hypot(p.half.x, p.half.y, p.half.z);
    if (p.kind === 'box') this.boxRot.set(p, { c: Math.cos(p.yaw), s: Math.sin(p.yaw), cp: Math.cos(p.pitch ?? 0), sp: Math.sin(p.pitch ?? 0) });
    this.hasCanopy = true;
    const n = (Math.floor((p.c.x + r) / this.cell) - Math.floor((p.c.x - r) / this.cell) + 1) * (Math.floor((p.c.y + r) / this.cell) - Math.floor((p.c.y - r) / this.cell) + 1);
    if (!(n <= BIG_CELLS)) { let l = this.canopies.get(BIG); if (!l) { l = []; this.canopies.set(BIG, l); } l.push(p); return; }
    for (let ix = Math.floor((p.c.x - r) / this.cell); ix <= Math.floor((p.c.x + r) / this.cell); ix++) for (let iy = Math.floor((p.c.y - r) / this.cell); iy <= Math.floor((p.c.y + r) / this.cell); iy++) {
      const k = this.key(ix, iy);
      let l = this.canopies.get(k); if (!l) { l = []; this.canopies.set(k, l); }
      l.push(p);
    }
  }

  /** Depth of p inside the deepest canopy / foliage volume (m), 0 outside. */
  foliage(p: V3): number {
    if (!this.hasCanopy) return 0;
    const l = this.canopies.get(this.key(Math.floor(p.x / this.cell), Math.floor(p.y / this.cell))), big = this.canopies.get(BIG);
    let best = l ? this.foliageIn(l, p, 0) : 0;
    if (big) best = this.foliageIn(big, p, best);
    return best;
  }
  private foliageIn(l: (SpherePrim | BoxPrim)[], p: V3, best: number): number {
    for (const pr of l) {
      let d: number;
      if (pr.kind === 'sphere') { const dx = p.x - pr.c.x, dy = p.y - pr.c.y, dz = p.z - pr.c.z; d = pr.r - Math.sqrt(dx * dx + dy * dy + dz * dz); }
      else {
        const rot = this.boxRot.get(pr)!;
        const dx = p.x - pr.c.x, dy = p.y - pr.c.y, dz = p.z - pr.c.z;
        let lx = rot.c * dx + rot.s * dy; const ly = -rot.s * dx + rot.c * dy; let lz = dz;
        const tx = rot.cp * lx - rot.sp * lz; lz = rot.sp * lx + rot.cp * lz; lx = tx;
        d = Math.min(pr.half.x - Math.abs(lx), pr.half.y - Math.abs(ly), pr.half.z - Math.abs(lz));
      }
      if (d > best) best = d;
    }
    return best;
  }
  private key(ix: number, iy: number) { return (ix + 4096) * 8192 + (iy + 4096); }
  private insert(p: Prim) {
    if (p.kind === 'brush') { this.brushes.insert(p); return; }
    let r: number;
    if (p.kind === 'box') { r = Math.hypot(p.half.x, p.half.y, p.half.z); this.boxRot.set(p, { c: Math.cos(p.yaw), s: Math.sin(p.yaw), cp: Math.cos(p.pitch ?? 0), sp: Math.sin(p.pitch ?? 0) }); }
    else if (p.kind === 'cyl') r = p.r; // (the grid is 2D: a vertical cylinder covers its footprint)
    else r = p.r;
    const x0 = Math.floor((p.c.x - r) / this.cell), x1 = Math.floor((p.c.x + r) / this.cell);
    const y0 = Math.floor((p.c.y - r) / this.cell), y1 = Math.floor((p.c.y + r) / this.cell);
    if (!((x1 - x0 + 1) * (y1 - y0 + 1) <= BIG_CELLS)) {
      let l = this.grid.get(BIG); if (!l) { l = []; this.grid.set(BIG, l); }
      l.push(p);
      return;
    }
    for (let ix = x0; ix <= x1; ix++) for (let iy = y0; iy <= y1; iy++) {
      const k = this.key(ix, iy);
      let l = this.grid.get(k); if (!l) { l = []; this.grid.set(k, l); }
      l.push(p);
    }
  }

  groundHeight(x: number, y: number): number { return this.surf(x, y); }

  /** Index (into this.planes) of a terrain tangent plane usable at (x, y); takes a new one if none is. */
  private plane(x: number, y: number): number {
    const P = this.planes;
    let o = this.lastPlane;
    if (Math.abs(x - P[o]) <= PLANE_REUSE && Math.abs(y - P[o + 1]) <= PLANE_REUSE) return o;
    for (let i = 0; i < this.nPlanes; i++) {
      o = i * PL;
      if (Math.abs(x - P[o]) <= PLANE_REUSE && Math.abs(y - P[o + 1]) <= PLANE_REUSE) return (this.lastPlane = o);
    }
    // central differences around (x, y); the slot is reused round-robin
    o = this.nextPlane * PL;
    this.nextPlane = (this.nextPlane + 1) % PLANES;
    if (this.nPlanes < PLANES) this.nPlanes++;
    const t = this.surf, e = 0.05;
    P[o + 8] = +(this.map.terrain(x, y) < t(x, y));
    const gx = (t(x + e, y) - t(x - e, y)) / (2 * e), gy = (t(x, y + e) - t(x, y - e)) / (2 * e);
    const nl = Math.sqrt(gx * gx + gy * gy + 1);
    P[o] = x; P[o + 1] = y; P[o + 2] = t(x, y); P[o + 3] = gx; P[o + 4] = gy; P[o + 5] = -gx / nl; P[o + 6] = -gy / nl; P[o + 7] = 1 / nl;
    return (this.lastPlane = o);
  }

  /** Terrain part of sphere(): the deepest-so-far result written to out (0 = none). */
  private terrainHit(px: number, py: number, pz: number, radius: number, out: ContactHit): number {
    // the tangent plane under the sphere (all of a quad's spheres share a few)
    const P = this.planes, o = this.plane(px, py);
    let h = P[o + 2] + P[o + 3] * (px - P[o]) + P[o + 4] * (py - P[o + 1]);
    if (pz - radius >= h + 0.5) return 0;
    // close to a creased surface: its own height here (exactSurf); the plane keeps the normal
    if (this.exactSurf) h = this.surf(px, py);
    const nz = P[o + 7], d = radius - (pz - h) * nz;
    if (d <= 0) return 0;
    out.depth = d; out.nx = P[o + 5]; out.ny = P[o + 6]; out.nz = nz; out.material = P[o + 8] ? MATERIALS.water : this.groundMat;
    return d;
  }

  /** Packed records a[0 .. end) against the sphere: returns the new best depth (hit written to out). */
  private records(a: Float64Array, end: number, px: number, py: number, pz: number, radius: number, best: number, out: ContactHit): number {
    const mats = this.mats, r2 = radius * radius;
    for (let i = 0; i < end; i += REC) {
      const kind = a[i], dx = px - a[i + 1], dy = py - a[i + 2], dz = pz - a[i + 3];
      if (kind === K_BOX) {
        const rb = a[i + 12] + radius;
        if (dx * dx + dy * dy + dz * dz > rb * rb) continue; // out of reach
        const hx = a[i + 4], hy = a[i + 5], hz = a[i + 6], c = a[i + 7], s = a[i + 8], cp = a[i + 9], sp = a[i + 10];
        // into box frame: yaw about z then pitch about local y
        let lx = c * dx + s * dy, lz = dz;
        const ly = -s * dx + c * dy;
        const tx = cp * lx - sp * lz; lz = sp * lx + cp * lz; lx = tx;
        const qx = lx < -hx ? -hx : lx > hx ? hx : lx, qy = ly < -hy ? -hy : ly > hy ? hy : ly, qz = lz < -hz ? -hz : lz > hz ? hz : lz;
        let nx = lx - qx, ny = ly - qy, nz = lz - qz;
        const n2 = nx * nx + ny * ny + nz * nz;
        let depth: number;
        if (n2 > 1e-18) {
          if (n2 >= r2) continue;
          const dist = Math.sqrt(n2);
          depth = radius - dist; nx /= dist; ny /= dist; nz /= dist;
        } else {
          // centre inside: push out along the axis of least penetration
          const ex = hx - Math.abs(lx), ey = hy - Math.abs(ly), ez = hz - Math.abs(lz);
          if (ex < ey && ex < ez) { nx = Math.sign(lx) || 1; ny = 0; nz = 0; depth = ex + radius; }
          else if (ey < ez) { nx = 0; ny = Math.sign(ly) || 1; nz = 0; depth = ey + radius; }
          else { nx = 0; ny = 0; nz = Math.sign(lz) || 1; depth = ez + radius; }
        }
        if (depth > best) {
          // back to world: inverse pitch then inverse yaw
          const wx0 = cp * nx + sp * nz;
          best = depth; out.depth = depth; out.nx = c * wx0 - s * ny; out.ny = s * wx0 + c * ny; out.nz = -sp * nx + cp * nz; out.material = mats[a[i + 11]];
        }
      } else if (kind === K_CYL) {
        // a closed vertical cylinder (base z0, top z1): the sphere against its nearest point
        const r = a[i + 4], z0 = a[i + 3], z1 = z0 + a[i + 5];
        if (pz < z0 - radius || pz > z1 + radius) continue;
        const rr2 = dx * dx + dy * dy, lim = r + radius;
        if (rr2 >= lim * lim) continue;
        const rr = Math.sqrt(rr2);
        let depth: number, nx: number, ny: number, nz: number;
        if (rr <= r && pz >= z0 && pz <= z1) {
          // centre inside: out through the nearest of the side, the top and the bottom
          const eS = r - rr, eT = z1 - pz, eB = pz - z0;
          if (eS <= eT && eS <= eB) { depth = eS + radius; nx = rr > 1e-9 ? dx / rr : 1; ny = rr > 1e-9 ? dy / rr : 0; nz = 0; }
          else if (eT <= eB) { depth = eT + radius; nx = 0; ny = 0; nz = 1; }
          else { depth = eB + radius; nx = 0; ny = 0; nz = -1; }
        } else {
          const k = rr > r ? 1 - r / rr : 0, ux = dx * k, uy = dy * k, uz = pz < z0 ? pz - z0 : pz > z1 ? pz - z1 : 0;
          const d2 = ux * ux + uy * uy + uz * uz;
          if (d2 >= r2) continue;
          const d = Math.sqrt(d2);
          depth = radius - d;
          if (d > 1e-9) { nx = ux / d; ny = uy / d; nz = uz / d; } else { nx = rr > 1e-9 ? dx / rr : 1; ny = rr > 1e-9 ? dy / rr : 0; nz = 0; }
        }
        if (depth > best) { best = depth; out.depth = depth; out.nx = nx; out.ny = ny; out.nz = nz; out.material = mats[a[i + 11]]; }
      } else {
        const rs = a[i + 4] + radius, d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= rs * rs) continue;
        const d = Math.sqrt(d2), depth = rs - d;
        if (depth > best && d > 1e-6) { best = depth; out.depth = depth; out.nx = dx / d; out.ny = dy / d; out.nz = dz / d; out.material = mats[a[i + 11]]; }
      }
    }
    return best;
  }

  sphere(p: V3, radius: number, out: ContactHit): boolean {
    const px = p.x, py = p.y, pz = p.z;
    let best = this.terrainHit(px, py, pz, radius, out);
    // every grid cell the sphere overlaps (a prim just across a cell border is not listed in this one)
    const C = this.cell, cells = this.packed;
    const cx0 = Math.floor((px - radius) / C), cx1 = Math.floor((px + radius) / C);
    const cy0 = Math.floor((py - radius) / C), cy1 = Math.floor((py + radius) / C);
    for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
      const a = cells.get(this.key(cx, cy));
      if (a !== undefined) best = this.records(a, a.length, px, py, pz, radius, best, out);
    }
    const big = cells.get(BIG);
    if (big !== undefined) best = this.records(big, big.length, px, py, pz, radius, best, out);
    if (this.brushes.count) best = this.brushes.sphere(p, radius, out, best);
    return best > 0;
  }

  /**
   * Collect the prims within reach of the sphere (p, r), e.g. an airframe's bound sphere, for the
   * sphereNear() queries of spheres inside it that follow: those then skip the grid and every prim
   * out of reach. (Same results as sphere(): a prim missing from the list can't touch them.)
   */
  near(p: V3, r: number): void {
    const R = r * (1 + 1e-9) + 1e-9, px = p.x, py = p.y, pz = p.z, C = this.cell;
    let n = 0;
    for (let cx = Math.floor((px - R) / C), cx1 = Math.floor((px + R) / C); cx <= cx1; cx++) for (let cy = Math.floor((py - R) / C), cy1 = Math.floor((py + R) / C); cy <= cy1; cy++) {
      const a = this.packed.get(this.key(cx, cy));
      if (a !== undefined) n = this.gather(a, px, py, pz, R, n);
    }
    const big = this.packed.get(BIG);
    if (big !== undefined) n = this.gather(big, px, py, pz, R, n);
    this.nCand = n;
  }
  /** Append the records of `a` within reach R of (px, py, pz) to the candidates (n so far); returns the new count. */
  private gather(a: Float64Array, px: number, py: number, pz: number, R: number, n: number): number {
    let c = this.cand;
    for (let i = 0; i < a.length; i += REC) {
      const dx = px - a[i + 1], dy = py - a[i + 2], dz = pz - a[i + 3], kind = a[i];
      const reach = (kind === K_BOX ? a[i + 12] : a[i + 4]) + R;
      if (kind === K_CYL ? pz < a[i + 3] - R || pz > a[i + 3] + a[i + 5] + R || dx * dx + dy * dy > reach * reach : dx * dx + dy * dy + dz * dz > reach * reach) continue;
      if ((n + 1) * REC > c.length) { const g = new Float64Array(c.length * 2); g.set(c); this.cand = c = g; }
      for (let j = 0, o = n * REC; j < REC; j++) c[o + j] = a[i + j];
      n++;
    }
    return n;
  }

  /** sphere() for a sphere inside the one last passed to near(). */
  sphereNear(p: V3, radius: number, out: ContactHit): boolean {
    const px = p.x, py = p.y, pz = p.z;
    let best = this.terrainHit(px, py, pz, radius, out);
    if (this.nCand) best = this.records(this.cand, this.nCand * REC, px, py, pz, radius, best, out);
    if (this.brushes.count) best = this.brushes.sphere(p, radius, out, best);
    return best > 0;
  }

  /** Visit the grid cell keys under the segment (ax, ay) → (bx, by), in order (2D DDA). */
  private walkCells(ax: number, ay: number, bx: number, by: number, f: (key: number) => void) {
    const c = this.cell, dx = bx - ax, dy = by - ay;
    let ix = Math.floor(ax / c), iy = Math.floor(ay / c);
    const ex = Math.floor(bx / c), ey = Math.floor(by / c), sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
    const tdx = dx ? Math.abs(c / dx) : Infinity, tdy = dy ? Math.abs(c / dy) : Infinity;
    let tmx = dx ? (dx > 0 ? (ix + 1) * c - ax : ax - ix * c) / Math.abs(dx) : Infinity;
    let tmy = dy ? (dy > 0 ? (iy + 1) * c - ay : ay - iy * c) / Math.abs(dy) : Infinity;
    for (let n = Math.abs(ex - ix) + Math.abs(ey - iy) + 1; n > 0; n--) {
      f(this.key(ix, iy));
      if (tmx < tmy) { tmx += tdx; ix += sx; } else { tmy += tdy; iy += sy; }
    }
  }

  /** Where the ray p + t·dir (dir a unit vector) is inside the prim, clipped to [0, tMax]: [spanIn, spanOut], or false. */
  private spanIn = 0; private spanOut = 0;
  private span(pr: Prim, p: V3, dir: V3, tMax: number): boolean {
    let t0 = 0, t1 = tMax;
    const dx = p.x - pr.c.x, dy = p.y - pr.c.y, dz = p.z - pr.c.z;
    if (pr.kind === 'box') {
      const rot = this.boxRot.get(pr)!;
      let ox = rot.c * dx + rot.s * dy, oz = dz, vx = rot.c * dir.x + rot.s * dir.y, vz = dir.z;
      const oy = -rot.s * dx + rot.c * dy, vy = -rot.s * dir.x + rot.c * dir.y;
      const a = rot.cp * ox - rot.sp * oz; oz = rot.sp * ox + rot.cp * oz; ox = a;
      const b = rot.cp * vx - rot.sp * vz; vz = rot.sp * vx + rot.cp * vz; vx = b;
      const o = [ox, oy, oz], v = [vx, vy, vz], h = [pr.half.x, pr.half.y, pr.half.z];
      for (let k = 0; k < 3; k++) {
        if (Math.abs(v[k]) < 1e-12) { if (Math.abs(o[k]) > h[k]) return false; continue; }
        let ta = (-h[k] - o[k]) / v[k], tb = (h[k] - o[k]) / v[k];
        if (ta > tb) { const t = ta; ta = tb; tb = t; }
        if (ta > t0) t0 = ta; if (tb < t1) t1 = tb;
        if (t0 > t1) return false;
      }
    } else if (pr.kind === 'cyl') {
      // vertical, capped: the circle in xy, then the z slab
      const a = dir.x * dir.x + dir.y * dir.y, b = 2 * (dx * dir.x + dy * dir.y), cc = dx * dx + dy * dy - pr.r * pr.r;
      if (a < 1e-12) { if (cc > 0) return false; }
      else {
        const disc = b * b - 4 * a * cc;
        if (disc < 0) return false;
        const sq = Math.sqrt(disc);
        t0 = Math.max(t0, (-b - sq) / (2 * a)); t1 = Math.min(t1, (-b + sq) / (2 * a));
      }
      if (Math.abs(dir.z) < 1e-12) { if (p.z < pr.c.z || p.z > pr.c.z + pr.h) return false; }
      else {
        let za = (pr.c.z - p.z) / dir.z, zb = (pr.c.z + pr.h - p.z) / dir.z;
        if (za > zb) { const t = za; za = zb; zb = t; }
        t0 = Math.max(t0, za); t1 = Math.min(t1, zb);
      }
      if (t0 > t1) return false;
    } else if (pr.kind === 'sphere') {
      const b = dx * dir.x + dy * dir.y + dz * dir.z, cc = dx * dx + dy * dy + dz * dz - pr.r * pr.r, disc = b * b - cc;
      if (disc < 0) return false;
      const sq = Math.sqrt(disc);
      t0 = Math.max(t0, -b - sq); t1 = Math.min(t1, -b + sq);
      if (t0 > t1) return false;
    } else return false;
    this.spanIn = t0; this.spanOut = t1;
    return true;
  }

  private visited = new Set<Prim>();
  /** Distance along a unit ray to the first surface (terrain / water, any solid prim, brushes), or Infinity. */
  raycast(p: V3, dir: V3, maxDist: number): number {
    let best = this.terrainRay(p, dir, maxDist);
    // every grid cell under the ray (each prim once): boxes, cylinders (tree trunks, poles), spheres
    const seen = this.visited; seen.clear();
    const visit = (k: number) => {
      const l = this.grid.get(k);
      if (l) for (const pr of l) {
        if (seen.has(pr)) continue;
        seen.add(pr);
        if (this.span(pr, p, dir, Math.min(maxDist, best))) best = Math.min(best, this.spanIn);
      }
    };
    this.walkCells(p.x, p.y, p.x + dir.x * maxDist, p.y + dir.y * maxDist, visit);
    visit(BIG);
    if (this.brushes.count) best = Math.min(best, this.brushes.raycast(p, dir, Math.min(maxDist, best)));
    return best;
  }

  /** The terrain / water surface along a unit ray: marched in steps that shrink near the ground, then bisected. */
  private terrainRay(p: V3, dir: V3, maxDist: number): number {
    const S = this.surf;
    // a vertical ray (the height above ground) sees one terrain height
    if (dir.x === 0 && dir.y === 0) {
      const g = p.z - S(p.x, p.y);
      if (g <= 0) return 0;
      return dir.z < 0 && g <= -dir.z * maxDist ? g / -dir.z : Infinity;
    }
    let t = 0, prev = 0;
    for (let it = 0; it < 4000 && t <= maxDist; it++) {
      const gap = p.z + dir.z * t - S(p.x + dir.x * t, p.y + dir.y * t);
      if (gap <= 0) {
        if (t === 0) return 0;
        let lo = prev, hi = t;
        for (let k = 0; k < 12; k++) { const m = (lo + hi) / 2; if (p.z + dir.z * m - S(p.x + dir.x * m, p.y + dir.y * m) <= 0) hi = m; else lo = m; }
        return hi;
      }
      prev = t;
      // terrain can rise up to ~2:1 towards the ray: a third of the gap cannot step over it
      t = Math.min(t + Math.max(0.05, gap / 3), t < maxDist ? maxDist : t + 1);
    }
    return Infinity;
  }

  /**
   * Line-of-sight obstruction loss (dB) between two points at 5.8 GHz (the video link; other bands
   * scale it), used by the video, RC and EW link models.
   */
  obstructionDb(a: V3, b: V3): number { return this.sampleLos(a, b, null); }

  /**
   * Line of sight between two points, split by what is in the way: `db` is obstructionDb (the
   * same number), `hardDb` the part from terrain that cuts the line, walls and other solids, and
   * `foliageDb` the part from tree canopies and foliage (which a sensor sees through, weakened).
   * Detectors (src/sim/actors.ts) treat hardDb > 0 as blocked.
   */
  losLoss(a: V3, b: V3, out: LosLoss = { db: 0, hardDb: 0, foliageDb: 0 }): LosLoss {
    out.hardDb = 0; out.foliageDb = 0;
    out.db = this.sampleLos(a, b, out);
    return out;
  }

  private losDir = { x: 0, y: 0, z: 0 };
  /**
   * The obstruction model:
   * - terrain (and the water surface): single knife-edge diffraction (ITU-R P.526) at the worst
   *   Fresnel parameter v along the path, at 5.8 GHz. It costs ~6 dB at grazing and ~20-40 dB behind
   *   a ridge, whatever the link's length. Only a line that the ground actually cuts (v > 0) counts
   *   as hard blockage; a merely grazing path (Fresnel zone partly obstructed) only costs signal;
   * - walls and other solids: the path length through each (every grid cell along the path), scaled
   *   to the material's loss through a ~0.3 m wall (concrete 14, metal 18, wood 6 dB);
   * - canopies and foliage: 0.8 dB per metre of path through them (ITU-R P.833 order of magnitude
   *   at 5.8 GHz), at most 40 dB in all.
   */
  private sampleLos(a: V3, b: V3, split: LosLoss | null): number {
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const L = Math.hypot(dx, dy, dz);
    if (L < 0.5) return 0;
    let hard = 0, foliage = 0, soft = 0;
    // terrain: the worst Fresnel parameter along the path (samples ~2 m apart, at most 256)
    const LAMBDA = 299.792458 / 5800, n = Math.min(256, Math.max(8, Math.ceil(L / 2)));
    let vMax = -Infinity;
    for (let i = 1; i < n; i++) {
      const t = i / n, d1 = t * L, d2 = L - d1;
      const above = this.surf(a.x + dx * t, a.y + dy * t) - (a.z + dz * t);
      const v = above * Math.sqrt((2 * L) / (LAMBDA * d1 * d2));
      if (v > vMax) vMax = v;
    }
    if (vMax > -0.78) {
      const j = 6.9 + 20 * Math.log10(Math.sqrt((vMax - 0.1) ** 2 + 1) + vMax - 0.1);
      if (vMax > 0) hard += j; else soft += j;
    }
    // prims along the path, by the length of path inside each
    const dir = this.losDir; dir.x = dx / L; dir.y = dy / L; dir.z = dz / L;
    const seen = this.visited; seen.clear();
    const visit = (k: number) => {
      const cl = this.canopies.get(k);
      if (cl) for (const pr of cl) {
        if (seen.has(pr)) continue;
        seen.add(pr);
        if (this.span(pr, a, dir, L)) foliage += 0.8 * (this.spanOut - this.spanIn);
      }
      const l = this.grid.get(k);
      if (l) for (const pr of l) {
        if (seen.has(pr)) continue;
        seen.add(pr);
        if (pr.mat === 'wood' && pr.kind === 'sphere') continue; // canopy core: inside the canopy, already counted
        if (!this.span(pr, a, dir, L)) continue;
        const thick = this.spanOut - this.spanIn;
        if (pr.mat === 'foliage') { foliage += 0.8 * thick; continue; }
        const db = pr.mat === 'concrete' ? 14 : pr.mat === 'metal' ? 18 : 6;
        hard += db * Math.min(3, Math.max(0.5, thick / 0.3));
      }
    };
    this.walkCells(a.x, a.y, b.x, b.y, visit);
    visit(BIG);
    if (this.brushes.count) hard += this.brushes.obstructionDb(a, b);
    foliage = Math.min(foliage, 40);
    if (split) { split.hardDb = hard; split.foliageDb = foliage; }
    return Math.min(hard + foliage + soft, 60);
  }

  material(name: Material): SurfaceMaterial { return MATERIALS[name]; }
}

// ---------------------------------------------------------------------------------------------
// Convex brushes (Quake maps): uniform 3D grid with exact sphere / segment queries

export function brushContains(b: BrushPrim, x: number, y: number, z: number): boolean {
  const P = b.planes;
  for (let i = 0; i < P.length; i += 4) if (P[i] * x + P[i + 1] * y + P[i + 2] * z > P[i + 3]) return false;
  return true;
}

/** Clip the segment p + d·t, t in [0, len] against a brush; out.t0/t1 = entry/exit. False if it misses. */
export function clipSegment(b: BrushPrim, p: V3, d: V3, len: number, out: { t0: number; t1: number }): boolean {
  let t0 = 0, t1 = len;
  const P = b.planes;
  for (let i = 0; i < P.length; i += 4) {
    const dist = P[i] * p.x + P[i + 1] * p.y + P[i + 2] * p.z - P[i + 3];
    const den = P[i] * d.x + P[i + 1] * d.y + P[i + 2] * d.z;
    if (Math.abs(den) < 1e-12) { if (dist > 0) return false; continue; }
    const t = -dist / den;
    if (den < 0) { if (t > t0) t0 = t; } else if (t < t1) t1 = t;
    if (t0 > t1) return false;
  }
  out.t0 = t0; out.t1 = t1;
  return true;
}

export class BrushGrid {
  readonly list: BrushPrim[] = [];
  private cells = new Map<number, number[]>();
  private mark = new Uint32Array(64);
  private stamp = 0;
  private seg = { t0: 0, t1: 0 };
  private nx = 0; private ny = 0; private nz = 0;
  constructor(readonly cell = 4) {}
  get count() { return this.list.length; }
  /** 10 bits per axis: a small-integer key (no boxed number per lookup); cells 4 km apart share a
   *  list, which only costs a bounding-box test (every query checks the brush itself) */
  private key(ix: number, iy: number, iz: number) { return ((ix & 1023) << 20) | ((iy & 1023) << 10) | (iz & 1023); }
  private next() { if (++this.stamp === 0xffffffff) { this.mark.fill(0); this.stamp = 1; } return this.stamp; }

  insert(b: BrushPrim) {
    const idx = this.list.push(b) - 1;
    if (this.mark.length < this.list.length) { const m = new Uint32Array(this.list.length * 2); m.set(this.mark); this.mark = m; }
    const C = this.cell;
    for (let ix = Math.floor(b.min.x / C); ix <= Math.floor(b.max.x / C); ix++)
      for (let iy = Math.floor(b.min.y / C); iy <= Math.floor(b.max.y / C); iy++)
        for (let iz = Math.floor(b.min.z / C); iz <= Math.floor(b.max.z / C); iz++) {
          const k = this.key(ix, iy, iz);
          let l = this.cells.get(k); if (!l) { l = []; this.cells.set(k, l); }
          l.push(idx);
        }
  }

  /** Deepest sphere penetration over all brushes, if deeper than `best` (written to out). */
  sphere(p: V3, r: number, out: ContactHit, best: number): number {
    const C = this.cell, st = this.next();
    const x1 = Math.floor((p.x + r) / C), y1 = Math.floor((p.y + r) / C), z1 = Math.floor((p.z + r) / C);
    for (let ix = Math.floor((p.x - r) / C); ix <= x1; ix++) for (let iy = Math.floor((p.y - r) / C); iy <= y1; iy++) for (let iz = Math.floor((p.z - r) / C); iz <= z1; iz++) {
      const l = this.cells.get(this.key(ix, iy, iz));
      if (!l) continue;
      for (let n = 0; n < l.length; n++) {
        const idx = l[n];
        if (this.mark[idx] === st) continue;
        this.mark[idx] = st;
        const b = this.list[idx];
        if (p.x + r < b.min.x || p.x - r > b.max.x || p.y + r < b.min.y || p.y - r > b.max.y || p.z + r < b.min.z || p.z - r > b.max.z) continue;
        const depth = this.sphereBrush(b, p, r);
        if (depth > best) { best = depth; out.depth = depth; out.nx = this.nx; out.ny = this.ny; out.nz = this.nz; out.material = MATERIALS[b.mat]; }
      }
    }
    return best;
  }

  /** Exact sphere vs convex polyhedron: penetration depth (0 if apart), normal in this.n*. */
  private sphereBrush(b: BrushPrim, p: V3, r: number): number {
    const P = b.planes, k = P.length;
    let maxd = -Infinity, im = 0;
    for (let i = 0; i < k; i += 4) {
      const d = P[i] * p.x + P[i + 1] * p.y + P[i + 2] * p.z - P[i + 3];
      if (d >= r) return 0; // separating plane
      if (d > maxd) { maxd = d; im = i; }
    }
    if (maxd <= 0) { this.nx = P[im]; this.ny = P[im + 1]; this.nz = P[im + 2]; return r - maxd; } // centre inside: least-penetration face
    // centre outside: the closest point lies on a face whose projection stays inside the brush, else on an edge / vertex
    for (let i = 0; i < k; i += 4) {
      const d = P[i] * p.x + P[i + 1] * p.y + P[i + 2] * p.z - P[i + 3];
      if (d <= 0) continue;
      const qx = p.x - d * P[i], qy = p.y - d * P[i + 1], qz = p.z - d * P[i + 2];
      let ok = true;
      for (let j = 0; j < k && ok; j += 4) if (j !== i && P[j] * qx + P[j + 1] * qy + P[j + 2] * qz - P[j + 3] > 1e-7) ok = false;
      if (ok) { this.nx = P[i]; this.ny = P[i + 1]; this.nz = P[i + 2]; return r - d; }
    }
    const E = b.edges;
    let bd = Infinity, bx = 0, by = 0, bz = 0;
    for (let e = 0; e < E.length; e += 6) {
      const ax = E[e], ay = E[e + 1], az = E[e + 2], ex = E[e + 3] - ax, ey = E[e + 4] - ay, ez = E[e + 5] - az;
      const ll = ex * ex + ey * ey + ez * ez;
      let t = ll > 0 ? ((p.x - ax) * ex + (p.y - ay) * ey + (p.z - az) * ez) / ll : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = p.x - ax - t * ex, dy = p.y - ay - t * ey, dz = p.z - az - t * ez;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bd) { bd = d2; bx = dx; by = dy; bz = dz; }
    }
    const dist = Math.sqrt(bd);
    if (dist >= r || dist < 1e-9) return 0;
    this.nx = bx / dist; this.ny = by / dist; this.nz = bz / dist;
    return r - dist;
  }

  /** Visit each brush whose cells the segment passes through (3D DDA), in order; stop when visit returns true. */
  walk(p: V3, d: V3, len: number, visit: (b: BrushPrim, tCell: number) => boolean | void) {
    const C = this.cell, st = this.next();
    let ix = Math.floor(p.x / C), iy = Math.floor(p.y / C), iz = Math.floor(p.z / C);
    const sx = d.x > 0 ? 1 : -1, sy = d.y > 0 ? 1 : -1, sz = d.z > 0 ? 1 : -1;
    const dx = Math.abs(d.x) > 1e-12 ? C / Math.abs(d.x) : Infinity, dy = Math.abs(d.y) > 1e-12 ? C / Math.abs(d.y) : Infinity, dz = Math.abs(d.z) > 1e-12 ? C / Math.abs(d.z) : Infinity;
    let tx = dx === Infinity ? Infinity : ((ix + (sx > 0 ? 1 : 0)) * C - p.x) / d.x;
    let ty = dy === Infinity ? Infinity : ((iy + (sy > 0 ? 1 : 0)) * C - p.y) / d.y;
    let tz = dz === Infinity ? Infinity : ((iz + (sz > 0 ? 1 : 0)) * C - p.z) / d.z;
    let t = 0;
    for (let guard = 0; guard < 4096 && t <= len; guard++) {
      const l = this.cells.get(this.key(ix, iy, iz));
      if (l) for (let n = 0; n < l.length; n++) {
        const idx = l[n];
        if (this.mark[idx] === st) continue;
        this.mark[idx] = st;
        if (visit(this.list[idx], t)) return;
      }
      if (tx <= ty && tx <= tz) { t = tx; tx += dx; ix += sx; } else if (ty <= tz) { t = ty; ty += dy; iy += sy; } else { t = tz; tz += dz; iz += sz; }
    }
  }

  /** Distance along unit dir to the first brush surface, or Infinity. */
  raycast(p: V3, dir: V3, maxDist: number): number {
    let best = Infinity;
    const seg = this.seg;
    this.walk(p, dir, maxDist, (b, tCell) => {
      if (tCell > best) return true;
      if (clipSegment(b, p, dir, Math.min(maxDist, best), seg) && seg.t0 < best) best = seg.t0;
    });
    return best;
  }

  /** True if any brush blocks the segment a -> b (used for light occlusion). */
  blocked(a: V3, b: V3): boolean {
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, L = Math.hypot(dx, dy, dz);
    if (L < 1e-6) return false;
    const d = { x: dx / L, y: dy / L, z: dz / L }, seg = this.seg;
    let hit = false;
    this.walk(a, d, L, (br) => { if (clipSegment(br, a, d, L, seg) && seg.t1 - seg.t0 > 1e-4) return (hit = true); });
    return hit;
  }

  /** Video-link loss through walls: each brush crossed costs more the thicker it is. */
  obstructionDb(a: V3, b: V3): number {
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, L = Math.hypot(dx, dy, dz);
    if (L < 1e-6) return 0;
    const d = { x: dx / L, y: dy / L, z: dz / L }, seg = this.seg;
    let loss = 0;
    this.walk(a, d, L, (br) => {
      if (!clipSegment(br, a, d, L, seg)) return;
      const thick = seg.t1 - seg.t0;
      if (thick > 1e-3) loss += Math.min(25, 8 + 12 * thick) + (br.mat === 'metal' ? 4 : 0);
      return loss >= 60;
    });
    return loss;
  }
}

// ---------------------------------------------------------------------------------------------
// Deterministic value noise for terrain (shared by worker and renderer so both agree exactly)

function hash2(ix: number, iy: number, seed: number): number {
  let h = (ix * 374761393 + iy * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
export function valueNoise(x: number, y: number, seed = 1): number {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed), b = hash2(ix + 1, iy, seed), c = hash2(ix, iy + 1, seed), d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
export function fbm(x: number, y: number, oct = 4, seed = 1): number {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { s += a * (valueNoise(x * f, y * f, seed + i) * 2 - 1); a *= 0.5; f *= 2.03; }
  return s;
}
export function seededRandom(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), s | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
