import { expect, test } from 'vitest';
import { Garage } from '../src/app/garage';
import { KEYS, save, type KV } from '../src/app/persist';
import { PRESETS } from '../src/builder/derive';

function storage() {
  const values = new Map<string, string>();
  const kv: KV = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } };
  return { values, kv };
}

test('the original custom build migrates while a preset is flown and cannot reappear after deletion', () => {
  const { kv, values } = storage();
  const custom = { ...PRESETS[0], name: 'Travel quad', unitSeed: 235, overrides: { escCurrentLimitA: 0 } };
  values.set(KEYS.specMine, JSON.stringify(custom)); // old bare save
  save(KEYS.spec, PRESETS[5], kv);
  const garage = new Garage(PRESETS[5], kv);
  expect(garage.slots).toEqual([{ id: 'migrated-1', name: custom.name, spec: custom, tune: null }]);
  expect(garage.activeId).toBeNull();
  garage.remove(garage.slots[0].id);
  expect(new Garage(PRESETS[5], kv).slots).toEqual([]);
});

test('the last legacy build is retained when it is the only save', () => {
  const { kv } = storage();
  save(KEYS.spec, PRESETS[0], kv);
  const garage = new Garage(PRESETS[0], kv);
  expect(garage.activeId).toBe(garage.slots[0].id);
  expect(garage.slots[0].spec).toEqual(PRESETS[0]);
});

test('migration recognizes the same build with reordered overrides and keeps distinct custom builds', () => {
  const { kv } = storage();
  const last = { ...PRESETS[0], name: 'Last flown', overrides: { massScale: 1.2, kv: 1510 } };
  const reordered = { ...last, overrides: { kv: 1510, massScale: 1.2 } };
  save(KEYS.spec, last, kv);
  save(KEYS.specMine, reordered, kv);
  const garage = new Garage(reordered, kv);
  expect(garage.slots.map((slot) => slot.spec)).toEqual([last]);
  expect(garage.activeId).toBe('migrated-1');

  const otherStore = storage().kv;
  const mine = { ...PRESETS[0], name: 'My custom quad' };
  save(KEYS.spec, last, otherStore);
  save(KEYS.specMine, mine, otherStore);
  expect(new Garage(last, otherStore).slots.map((slot) => slot.spec)).toEqual([last, mine]);
});

test('named slots keep validated parts and tunes, and a failed activation leaves the previous slot selected', async () => {
  const { kv } = storage();
  const garage = new Garage(PRESETS[0], kv);
  const a = garage.add('Race day', PRESETS[0]);
  const b = garage.add('  Practice  ', PRESETS[5], 'resource MOTOR 1 A01\nset p_roll = 60\nset yaw_motors_reversed = OFF\nsave');
  garage.rename(b.id, 'Indoor practice');
  await garage.select(a.id, async () => {});
  await expect(garage.select(b.id, async (spec, tune) => {
    expect(spec.propDirection).toBe('props-in');
    expect(tune).toBe('set p_roll = 60\nset yaw_motors_reversed = OFF');
    throw new Error('Disarm before switching garage builds.');
  })).rejects.toThrow('Disarm');
  expect(garage.activeId).toBe(a.id);
  const reloaded = new Garage(a.spec, kv);
  expect(reloaded.slots[1].name).toBe('Indoor practice');
  expect(reloaded.activeId).toBe(a.id);
  reloaded.leave();
  expect(new Garage(a.spec, kv).activeId).toBeNull();
});

test('a pending switch cannot be overlapped, and a failed slot save leaves the previous data intact', async () => {
  const { kv } = storage();
  const garage = new Garage(PRESETS[0], kv);
  const a = garage.add('Race', PRESETS[0]);
  const b = garage.add('Freestyle', PRESETS[5]);
  let finish!: () => void;
  const pending = garage.select(a.id, () => new Promise<void>((resolve) => { finish = resolve; }));
  await expect(garage.select(b.id, async () => {})).rejects.toThrow('Wait');
  expect(() => garage.remove(a.id)).toThrow('Wait');
  finish(); await pending;
  expect(garage.activeId).toBe(a.id);
  kv.setItem = () => { throw new Error('Quota exceeded'); };
  expect(() => garage.remove(a.id)).toThrow('Could not save');
  expect(garage.slots[0]).toEqual(a);
});

test('malformed tunes and planes cannot activate arbitrary CLI commands', () => {
  const { kv } = storage();
  const garage = new Garage(PRESETS[0], kv);
  expect(() => garage.add('Invalid', PRESETS[0], 'save')).toThrow('no Betaflight settings');
  expect(() => garage.add('Invalid', PRESETS[0], 'set name = x\x08\nset p_roll = 58')).toThrow('control characters');
  expect(() => garage.add('Invalid', PRESETS[0], 'set yaw_motors_reversed = unknown')).toThrow('ON or OFF');
  expect(() => garage.add('Plane', PRESETS.find((p) => p.autopilot === 'ardupilot')!, 'set p_roll = 58')).toThrow('ArduPilot');
  save(KEYS.garage, { slots: [{ id: 'good', name: 'Keep the build', spec: PRESETS[0], tune: { cli: ['save'] } }, { id: 'bad', spec: { frame: '__proto__' } }] }, kv);
  expect(new Garage(PRESETS[0], kv).slots).toEqual([{ id: 'good', name: 'Keep the build', spec: PRESETS[0], tune: null }]);
});

test('a malformed saved tune preserves the slot without identifying it as the live build', () => {
  const { kv } = storage();
  save(KEYS.garage, { slots: [{ id: 'slot', name: 'Airframe', spec: PRESETS[0], tune: 'save' }], activeId: 'slot' }, kv);
  const garage = new Garage(PRESETS[0], kv);
  expect(garage.slots[0].tune).toBeNull();
  expect(garage.activeId).toBeNull();
});

test('a superseded switch cannot publish its selection and storage failure is distinguishable from a failed switch', async () => {
  const { kv } = storage();
  const garage = new Garage(PRESETS[0], kv);
  const slot = garage.add('Race', PRESETS[0]);
  let finish!: () => void;
  const pending = garage.select(slot.id, () => new Promise<void>((resolve) => { finish = resolve; }));
  garage.leave();
  finish();
  await expect(pending).rejects.toThrow('Another build');
  expect(garage.activeId).toBeNull();

  kv.setItem = () => { throw new Error('Quota exceeded'); };
  await expect(garage.select(slot.id, async () => {})).resolves.toBe(false);
  expect(garage.activeId).toBe(slot.id);
  expect(new Garage(slot.spec, kv).activeId).toBeNull();
});
