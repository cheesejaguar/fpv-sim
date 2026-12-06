import { apVehicle } from '../ap/apConfig';
import { GARAGE_NAME_LENGTH, type ActivateGarageBuild, type Garage, type GarageSlot } from '../app/garage';
import { garageTunePlan } from '../bf/tunes';
import type { DroneSpec } from '../builder/derive';
import { confirmDialog, el, onUnmount, openModal, section, select } from './dom';

type CaptureTune = () => Promise<string>;

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const button = (label: string, action: () => void, attrs: Record<string, unknown> = {}) => el('button', { type: 'button', onclick: action, ...attrs }, label);

function nameDialog(title: string, initial: string, save: (name: string) => void) {
  const name = el('input', { type: 'text', value: initial, maxlength: GARAGE_NAME_LENGTH, 'data-autofocus': true });
  const status = el('p', { class: 'status', role: 'status' });
  const submit = () => {
    try { save(name.value); modal.close(); } catch (error) { status.textContent = message(error); }
  };
  name.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); submit(); } });
  const card = el('div', { class: 'gm-modal-card' }, el('h2', {}, title),
    el('label', { class: 'field' }, el('span', { class: 'lbl' }, 'Build name'), name), status,
    el('div', { class: 'gm-actions' }, button('Cancel', () => modal.close(), { class: 'gm-btn ghost' }), button('Save', submit, { class: 'gm-btn primary' })));
  const modal = openModal({ label: title, card, onCancel: () => modal.close() });
}

export function garageSaveButton(garage: Garage, getSpec: () => DroneSpec, onSave?: (slot: GarageSlot) => void, capture?: CaptureTune): HTMLButtonElement {
  return button('Save to garage…', () => {
    const spec = structuredClone(getSpec());
    const initial = spec.name.slice(0, GARAGE_NAME_LENGTH);
    const title = 'Save build to garage';
    const save = (name: string, tune: string | null = null) => {
      const slot = garage.add(name, spec, tune);
      onSave?.(slot);
    };
    if (apVehicle(spec)) nameDialog(title, initial, save);
    else tuneDialog({ title, initialName: initial, capture, save });
  });
}

interface TuneDialogOptions {
  title: string;
  initialName?: string;
  tune?: string | null;
  capture?: CaptureTune;
  save(name: string, tune: string | null): void;
}

function tuneDialog({ title, initialName, tune, capture, save }: TuneDialogOptions) {
  const name = initialName === undefined ? null : el('input', { type: 'text', value: initialName, maxlength: GARAGE_NAME_LENGTH, 'data-autofocus': true });
  const input = el('textarea', { class: 'diff-in', rows: 8, spellcheck: 'false', 'data-autofocus': !name, placeholder: 'Paste the output from Betaflight CLI diff all' }, tune ?? '');
  const status = el('p', { class: 'status', role: 'status' });
  let busy = false;
  const commit = (text: string | null) => {
    try { save(name?.value ?? '', text); modal.close(); } catch (error) { status.textContent = message(error); }
  };
  const saveTune = button(name ? 'Save build' : 'Save tune', () => commit(input.value.trim() ? input.value : null), { class: 'gm-btn primary' });
  const clearTune = tune ? button('Remove tune', () => commit(null), { class: 'gm-btn ghost' }) : null;
  const preview = button('Preview', () => {
    try {
      const plan = garageTunePlan(input.value);
      const props = plan.propsOut == null ? '' : ` · Props ${plan.propsOut ? 'out' : 'in'}`;
      status.replaceChildren(el('span', {}, `${plan.apply.length} settings · ${plan.skipped.length} lines skipped${props}`),
        ...plan.warnings.map((warning) => el('span', { style: { display: 'block' } }, warning)));
    } catch (error) { status.textContent = message(error); }
  });
  const copy = capture ? button('Copy current FC tune', () => void copyTune()) : null;
  const copyTune = async () => {
    if (!capture || !copy || busy) return;
    busy = true;
    saveTune.disabled = copy.disabled = input.disabled = preview.disabled = true;
    if (clearTune) clearTune.disabled = true;
    status.textContent = 'Reading Betaflight…';
    try { input.value = await capture(); status.textContent = 'Current tune copied.'; }
    catch (error) { status.textContent = message(error); }
    finally {
      busy = false;
      saveTune.disabled = copy.disabled = input.disabled = preview.disabled = false;
      if (clearTune) clearTune.disabled = false;
    }
  };
  const card = el('div', { class: 'gm-modal-card', style: { maxHeight: 'calc(100dvh - 32px)', overflow: 'auto', overflowWrap: 'anywhere' } }, el('h2', {}, title),
    name ? el('label', { class: 'field' }, el('span', { class: 'lbl' }, 'Build name'), name) : null,
    el('label', { class: 'diff-label' }, name ? 'Betaflight diff all (optional)' : 'Betaflight diff all', input),
    el('div', { class: 'actions' }, preview, copy), status,
    el('div', { class: 'gm-actions' }, button('Cancel', () => modal.close(), { class: 'gm-btn ghost' }), clearTune, saveTune));
  const modal = openModal({ label: title, card, onCancel: () => modal.close() });
  name?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    saveTune.click();
  });
}

export interface GaragePanelOptions {
  getSpec(): DroneSpec;
  activate: ActivateGarageBuild;
  captureTune?: CaptureTune;
}

export function garagePanel(garage: Garage, opts: GaragePanelOptions): HTMLElement {
  const root = el('div', { class: 'panel garage' });
  const status = el('p', { class: 'status', role: 'status' });
  let selected = garage.activeId ?? garage.slots[0]?.id;
  const render = () => {
    const slot = garage.slots.find((s) => s.id === selected) ?? garage.slots[0];
    const capture = apVehicle(opts.getSpec()) ? undefined : opts.captureTune;
    const save = garageSaveButton(garage, opts.getSpec, (s) => { selected = s.id; status.textContent = `Saved ${s.name}.`; render(); }, capture);
    save.disabled = garage.switching;
    if (!slot) { root.replaceChildren(section('Saved builds', el('p', { class: 'note' }, 'Your garage is empty. Save the current build or create one in Drone builder.'), save), status); return; }
    const isAp = apVehicle(slot.spec);
    const hadPickerFocus = document.activeElement === root.querySelector('select');
    const picker = select('Saved build', garage.slots.map((s) => ({ value: s.id, label: s.name })), slot.id, (id) => { selected = id; status.textContent = ''; render(); });
    picker.querySelector('select')!.disabled = garage.switching;
    root.replaceChildren(section('Saved builds',
      picker,
      el('p', { class: 'note' }, `${slot.spec.name} · ${isAp ? 'ArduPilot' : slot.tune ? 'Saved Betaflight tune' : 'Default Betaflight tune'}${garage.activeId === slot.id ? ' · Current build' : ''}`),
      el('div', { class: 'actions' },
        button('Load build', () => void load(slot), { class: 'primary', disabled: garage.switching, 'data-key': 'garage-load' }),
        save,
        button('Rename…', () => nameDialog('Rename saved build', slot.name, (name) => { garage.rename(slot.id, name); status.textContent = 'Build renamed.'; render(); }), { disabled: garage.switching }),
        isAp ? null : button('Betaflight tune…', () => tuneDialog({ title: `Betaflight tune for ${slot.name}`, tune: slot.tune, capture, save: (_, tune) => {
          garage.setTune(slot.id, tune); status.textContent = 'Saved tune updated. Load this build to use it.'; render();
        } }), { disabled: garage.switching }),
        button('Delete…', () => void remove(slot), { disabled: garage.switching }),
      )), status);
    if (hadPickerFocus) picker.querySelector('select')?.focus({ preventScroll: true });
  };
  const load = async (slot: GarageSlot) => {
    const focused = document.activeElement === root.querySelector('[data-key="garage-load"]');
    status.textContent = `Loading ${slot.name}…`;
    try { status.textContent = await garage.select(slot.id, opts.activate) ? `Loaded ${slot.name}.` : `Loaded ${slot.name}. This device could not remember the selection.`; }
    catch (error) { status.textContent = message(error); }
    if (focused && root.isConnected && document.activeElement === document.body) root.querySelector<HTMLElement>('[data-key="garage-load"]')?.focus({ preventScroll: true });
  };
  const remove = async (slot: GarageSlot) => {
    if (!(await confirmDialog({ title: `Delete ${slot.name}?`, body: 'This removes the saved build and its tune from the garage.', ok: 'Delete build', danger: true }))) return;
    try { garage.remove(slot.id); status.textContent = 'Saved build deleted.'; }
    catch (error) { status.textContent = message(error); }
    render();
  };
  onUnmount(root, garage.onSwitch(render));
  render();
  return root;
}
