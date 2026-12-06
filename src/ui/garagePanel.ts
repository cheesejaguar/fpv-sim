import { apVehicle } from '../ap/apConfig';
import { GARAGE_NAME_LENGTH, type ActivateGarageBuild, type Garage, type GarageSlot } from '../app/garage';
import { garageTunePlan, MAX_TUNE_LENGTH } from '../bf/tunes';
import type { DroneSpec } from '../builder/derive';
import { confirmDialog, el, openModal, section, select } from './dom';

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

export function garageSaveButton(garage: Garage, getSpec: () => DroneSpec, onSave?: (slot: GarageSlot) => void): HTMLButtonElement {
  return button('Save to garage…', () => {
    const spec = structuredClone(getSpec());
    nameDialog('Save build to garage', spec.name.slice(0, GARAGE_NAME_LENGTH), (name) => {
      const slot = garage.add(name, spec);
      onSave?.(slot);
    });
  });
}

function tuneDialog(garage: Garage, slot: GarageSlot, capture: CaptureTune | undefined, onSave: () => void) {
  const title = `Betaflight tune for ${slot.name}`;
  const input = el('textarea', { class: 'diff-in', maxlength: MAX_TUNE_LENGTH, rows: 8, spellcheck: 'false', placeholder: 'Paste the output from Betaflight CLI diff all' }, slot.tune ?? '');
  const status = el('p', { class: 'status', role: 'status' });
  let busy = false;
  const commit = (text: string | null) => {
    try { garage.setTune(slot.id, text); modal.close(); onSave(); } catch (error) { status.textContent = message(error); }
  };
  const saveTune = button('Save tune', () => commit(input.value.trim() || null), { class: 'gm-btn primary' });
  const clearTune = slot.tune === null ? null : button('Remove tune', () => commit(null), { class: 'gm-btn ghost' });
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
    try { input.value = await capture(); status.textContent = 'Current tune copied. Choose Save tune to attach it to this build.'; }
    catch (error) { status.textContent = message(error); }
    finally {
      busy = false;
      saveTune.disabled = copy.disabled = input.disabled = preview.disabled = false;
      if (clearTune) clearTune.disabled = false;
    }
  };
  const card = el('div', { class: 'gm-modal-card', style: { maxHeight: 'calc(100dvh - 32px)', overflow: 'auto', overflowWrap: 'anywhere' } }, el('h2', {}, title),
    el('label', { class: 'diff-label' }, 'Betaflight diff all', input),
    el('div', { class: 'actions' }, preview, copy), status,
    el('div', { class: 'gm-actions' }, button('Cancel', () => modal.close(), { class: 'gm-btn ghost' }), clearTune, saveTune));
  const modal = openModal({ label: title, card, onCancel: () => modal.close() });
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
    const save = garageSaveButton(garage, opts.getSpec, (s) => { selected = s.id; status.textContent = `Saved ${s.name}.`; render(); });
    save.disabled = garage.switching;
    if (!slot) { root.replaceChildren(section('Saved builds', el('p', { class: 'note' }, 'Your garage is empty. Save the current build or create one in Drone builder.'), save), status); return; }
    const isAp = apVehicle(slot.spec);
    const hadPickerFocus = document.activeElement === root.querySelector('select');
    const picker = select('Saved build', garage.slots.map((s) => ({ value: s.id, label: s.name })), slot.id, (id) => { selected = id; status.textContent = ''; render(); });
    root.replaceChildren(section('Saved builds',
      picker,
      el('p', { class: 'note' }, `${slot.spec.name} · ${isAp ? 'ArduPilot' : slot.tune ? 'Saved Betaflight tune' : 'Default Betaflight tune'}${garage.activeId === slot.id ? ' · Current build' : ''}`),
      el('div', { class: 'actions' },
        button('Load build', () => void load(slot), { class: 'primary', disabled: garage.switching, 'data-key': 'garage-load' }),
        save,
        button('Rename…', () => nameDialog('Rename saved build', slot.name, (name) => { garage.rename(slot.id, name); status.textContent = 'Build renamed.'; render(); }), { disabled: garage.switching }),
        isAp ? null : button('Betaflight tune…', () => tuneDialog(garage, slot, apVehicle(opts.getSpec()) ? undefined : opts.captureTune, () => { status.textContent = 'Saved tune updated. Load this build to use it.'; render(); }), { disabled: garage.switching }),
        button('Delete…', () => void remove(slot), { disabled: garage.switching }),
      )), status);
    if (hadPickerFocus) picker.querySelector('select')?.focus({ preventScroll: true });
  };
  const load = async (slot: GarageSlot) => {
    status.textContent = `Loading ${slot.name}…`;
    const pending = garage.select(slot.id, opts.activate);
    render();
    try { await pending; status.textContent = `Loaded ${slot.name}.`; }
    catch (error) { status.textContent = message(error); }
    render();
  };
  const remove = async (slot: GarageSlot) => {
    if (!(await confirmDialog({ title: `Delete ${slot.name}?`, body: 'This removes the saved build and its tune from the garage.', ok: 'Delete build', danger: true }))) return;
    try { garage.remove(slot.id); status.textContent = 'Saved build deleted.'; }
    catch (error) { status.textContent = message(error); }
    render();
  };
  render();
  return root;
}
