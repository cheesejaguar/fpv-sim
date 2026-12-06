import { cliErrors, DiffPlan, planDiffImport } from './diffImport';
import type { DroneBuild } from '../builder/derive';
import { defaultCli, simHardwareCli } from './defaults';

const BACKUP_KEY = 'fpv-bf-backup';
export const MAX_TUNE_LENGTH = 64 * 1024;

export interface TuneBackup { at: number; text: string; propsOut?: boolean }

/** CLI output includes prompts and echoes in addition to the diff. */
export function cleanDiff(out: string): string {
  return out.replace(/\r/g, '').split('\n').filter((line) => !/^# ?(diff all|exit|leaving CLI|Rebooting)/i.test(line) && !/^Entering CLI/.test(line)).join('\n');
}

/** Match the firmware's version header so an empty, interrupted, or rejected read is visible. */
export function readTuneDiff(output: string): string {
  const text = cleanDiff(output);
  if (!/^#\s*Betaflight\s*\//im.test(text) || cliErrors(output).length) throw new Error('Could not read the Betaflight tune. Wait for the flight controller and disarm before trying again.');
  return text;
}

export function garageTunePlan(text: string): DiffPlan {
  // The firmware CLI interprets control bytes such as backspace as editing commands.
  if (text.length > MAX_TUNE_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error('Use a Betaflight diff all under 64 KB without control characters.');
  const plan = planDiffImport(text);
  if (!plan.apply.length) throw new Error('This diff contains no Betaflight settings the simulator can apply.');
  return plan;
}

export async function captureTune(bf: { cliBatch(lines: string[]): Promise<string> }): Promise<string> {
  return readTuneDiff(await bf.cliBatch(['diff all']));
}

/** A saved diff is relative to firmware defaults. Simulator-owned settings follow the build. */
export function garageTuneCli(build: DroneBuild, plan: DiffPlan | null): string[] {
  if (!plan) return ['defaults nosave', ...defaultCli(build)];
  const keepOsdLayout = plan.apply.some((line) => /^set osd_\w+_pos\b/.test(line));
  return ['defaults nosave', ...plan.apply, ...simHardwareCli(build, { keepOsdLayout, propsOut: null }), 'save'];
}

export function checkTuneSave(output: string): void {
  const errors = cliErrors(output);
  if (errors.length) throw new Error(`Betaflight rejected the tune. ${errors.slice(0, 3).join(' · ')}`);
  if (!/^#?\s*saving\s*$/im.test(output) || !/^Rebooting\b/im.test(output)) throw new Error('Betaflight did not confirm the tune was saved.');
}

export function loadTuneBackup(): TuneBackup | null {
  try {
    const raw = JSON.parse(globalThis.localStorage.getItem(BACKUP_KEY) ?? 'null') as Partial<TuneBackup> | null;
    if (raw && typeof raw.at === 'number' && Number.isFinite(raw.at) && typeof raw.text === 'string') {
      return { at: raw.at, text: raw.text, ...(typeof raw.propsOut === 'boolean' ? { propsOut: raw.propsOut } : {}) };
    }
  } catch { /* unavailable or corrupt storage */ }
  return null;
}

export function saveTuneBackup(backup: TuneBackup): boolean {
  try { globalThis.localStorage.setItem(BACKUP_KEY, JSON.stringify(backup)); return true; } catch { return false; }
}
