import { apVehicle } from '../ap/apConfig';
import { garageTunePlan, MAX_TUNE_LENGTH } from '../bf/tunes';
import { DroneSpec, PRESETS } from '../builder/derive';
import { KEYS, KV, parseSpec, readStored, save } from './persist';

export const GARAGE_NAME_LENGTH = 60;
const MAX_SLOTS = 24;

export interface GarageSlot {
  readonly id: string;
  readonly name: string;
  readonly spec: DroneSpec;
  readonly tune: string | null;
}

interface GarageData { slots: GarageSlot[]; activeId: string | null }
export type ActivateGarageBuild = (spec: DroneSpec, tune: string | null) => Promise<void>;

const object = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === 'object' && !Array.isArray(raw);
const specKey = (spec: DroneSpec) => JSON.stringify(spec, (_, value) =>
  object(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
const sameSpec = (a: DroneSpec, b: DroneSpec) => specKey(a) === specKey(b);
const nameOf = (raw: unknown) => typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, GARAGE_NAME_LENGTH) : '';

function savedBuild(spec: DroneSpec, tune: string | null): Pick<GarageSlot, 'spec' | 'tune'> {
  const validated = parseSpec(spec);
  if (!validated) throw new Error('This build includes a part the simulator does not recognize.');
  if (!tune) return { spec: validated, tune: null };
  if (apVehicle(validated)) throw new Error('This build flies ArduPilot. Betaflight tunes are available for Betaflight builds.');
  const plan = garageTunePlan(tune);
  if (plan.propsOut !== null) validated.propDirection = plan.propsOut ? 'props-out' : 'props-in';
  const header = plan.version ? [`# Betaflight / ${plan.board} ${plan.version}`] : [];
  const normalized = [...header, ...plan.apply].join('\n');
  if (normalized.length > MAX_TUNE_LENGTH) throw new Error('The cleaned Betaflight tune exceeds 64 KB.');
  return { spec: validated, tune: normalized };
}

function readGarage(raw: unknown): GarageData | null {
  if (!object(raw) || !Array.isArray(raw.slots)) return null;
  const slots: GarageSlot[] = [];
  let activeId: string | null = null;
  for (const entry of raw.slots) {
    if (slots.length >= MAX_SLOTS) break;
    if (!object(entry) || typeof entry.id !== 'string' || !/^[a-zA-Z0-9-]{1,48}$/.test(entry.id) || slots.some((s) => s.id === entry.id)) continue;
    const spec = parseSpec(entry.spec);
    if (!spec) continue;
    let build = { spec, tune: null as string | null };
    if (typeof entry.tune === 'string') {
      try { build = savedBuild(spec, entry.tune); } catch { /* keep the airframe if the tune is corrupt */ }
    }
    slots.push({ id: entry.id, name: nameOf(entry.name) || nameOf(spec.name) || 'Saved build', ...build });
    if (entry.id === raw.activeId && (entry.tune == null || build.tune !== null)) activeId = entry.id;
  }
  return { slots, activeId };
}

export class Garage {
  private data: GarageData;
  private pending: string | null = null;
  private selectionRevision = 0;
  private switchListeners = new Set<() => void>();

  constructor(current: DroneSpec, private storage?: KV | null) {
    this.data = readGarage(readStored(KEYS.garage, storage)?.data) ?? this.migrate();
    const active = this.data.slots.find((s) => s.id === this.data.activeId);
    const live = parseSpec(current);
    if (!active || !live || !sameSpec(active.spec, live)) this.data.activeId = null;
  }

  get slots(): readonly GarageSlot[] { return this.data.slots; }
  get activeId(): string | null { return this.data.activeId; }
  get switching(): boolean { return this.pending !== null; }

  onSwitch(listener: () => void): () => void {
    this.switchListeners.add(listener);
    return () => { this.switchListeners.delete(listener); };
  }

  private migrate(): GarageData {
    const last = parseSpec(readStored(KEYS.spec, this.storage)?.data);
    const custom = parseSpec(readStored(KEYS.specMine, this.storage)?.data);
    // Back when the garage held one custom build, a selected preset lived in fpv-spec and the
    // pilot's own craft lived in fpv-spec-mine. Preserve both when the pilot last edited another craft.
    const isPreset = last && PRESETS.some((p) => sameSpec(p, { ...last, cameraUptiltDeg: p.cameraUptiltDeg }));
    const specs = last && (!custom || !isPreset) ? [last] : [];
    if (custom && !specs.some((s) => sameSpec(s, custom))) specs.push(custom);
    const slots = specs.map((spec, i) => ({ id: `migrated-${i + 1}`, name: nameOf(spec.name) || 'Saved build', spec, tune: null }));
    const data = { slots, activeId: slots.find((s) => last && sameSpec(last, s.spec))?.id ?? null };
    save(KEYS.garage, data, this.storage);
    return data;
  }

  private commit(data: GarageData) {
    if (this.switching) throw new Error('Wait for the current build switch to finish.');
    if (!save(KEYS.garage, data, this.storage)) throw new Error('Could not save the garage on this device.');
    this.data = data;
  }

  private requireSlot(id: string): GarageSlot {
    const slot = this.slots.find((s) => s.id === id);
    if (!slot) throw new Error('This build is no longer in the garage.');
    return slot;
  }

  private requireName(raw: string): string {
    const name = nameOf(raw);
    if (!name) throw new Error('Enter a name for this build.');
    return name;
  }

  add(name: string, spec: DroneSpec, tune: string | null = null): GarageSlot {
    if (this.slots.length >= MAX_SLOTS) throw new Error(`The garage holds up to ${MAX_SLOTS} builds. Delete a build to make room.`);
    const id = Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(16).padStart(8, '0')).join('');
    const slot = { id, name: this.requireName(name), ...savedBuild(spec, tune) };
    this.commit({ ...this.data, slots: [...this.slots, slot] });
    return slot;
  }

  rename(id: string, name: string) {
    const slot = { ...this.requireSlot(id), name: this.requireName(name) };
    this.commit({ ...this.data, slots: this.slots.map((s) => s.id === id ? slot : s) });
  }

  setTune(id: string, tune: string | null) {
    const old = this.requireSlot(id);
    const slot = { ...old, ...savedBuild(old.spec, tune) };
    const changed = old.tune !== slot.tune || !sameSpec(old.spec, slot.spec);
    this.commit({ activeId: changed && this.activeId === id ? null : this.activeId, slots: this.slots.map((s) => s.id === id ? slot : s) });
  }

  remove(id: string) {
    this.requireSlot(id);
    this.commit({ activeId: this.activeId === id ? null : this.activeId, slots: this.slots.filter((s) => s.id !== id) });
  }

  /** An unsaved build or preset took over the live quad. */
  leave() {
    this.selectionRevision++;
    if (this.activeId === null) return;
    this.data = { ...this.data, activeId: null };
    save(KEYS.garage, this.data, this.storage);
  }

  /** Returns whether the live selection could also be remembered for the next launch. */
  async select(id: string, activate: ActivateGarageBuild): Promise<boolean> {
    if (this.switching) throw new Error('Wait for the current build switch to finish.');
    const slot = this.requireSlot(id);
    const revision = this.selectionRevision;
    this.pending = id;
    try {
      for (const listener of this.switchListeners) listener();
      await activate(structuredClone(slot.spec), slot.tune);
      if (revision !== this.selectionRevision) throw new Error('Another build was selected during the switch.');
      this.data = { ...this.data, activeId: id };
      return save(KEYS.garage, this.data, this.storage);
    } finally {
      this.pending = null;
      for (const listener of this.switchListeners) listener();
    }
  }
}
