import { cliErrors, DiffPlan, planDiffImport } from './diffImport';
import type { DroneBuild } from '../builder/derive';
import { defaultCli, simHardwareCli } from './defaults';

const BACKUP_KEY = 'fpv-bf-backup';
export const MAX_TUNE_LENGTH = 64 * 1024;

export interface TuneBackup { at: number; text: string; propsOut?: boolean }

/** CLI output includes prompts and echoes in addition to the diff. */
export function cleanDiff(out: string): string {
  return out.replace(/\r/g, '').split('\n')
    .filter((line) => !/^#\s*$/.test(line) && !/^(?:#\s*)?(?:diff all|exit|leaving CLI|rebooting|entering CLI)\b/i.test(line))
    .join('\n');
}

/** Match the firmware's version header so an empty, interrupted, or rejected read is visible. */
export function readTuneDiff(output: string): string {
  const text = cleanDiff(output);
  if (!/^#\s*Betaflight\s*\//im.test(text) || !/^save\s*$/im.test(text) || cliErrors(output).length) {
    throw new Error('Could not read the Betaflight tune. Wait for the flight controller and disarm before trying again.');
  }
  return text;
}

export function tuneBackup(output: string): TuneBackup {
  const text = readTuneDiff(output);
  return { at: Date.now(), text, propsOut: planDiffImport(text).propsOut ?? false };
}

export function garageTunePlan(text: string): DiffPlan {
  // The firmware CLI interprets control bytes such as backspace as editing commands.
  if (text.length > MAX_TUNE_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error('Use a Betaflight diff all under 64 KB without control characters.');
  // Treat tabs as whitespace in the pasted diff. The firmware CLI uses Tab for completion.
  const plan = planDiffImport(text.replace(/\t/g, ' '));
  if (!plan.apply.length) throw new Error('This diff contains no Betaflight settings the simulator can apply.');
  if (plan.apply.some((line) => /^set yaw_motors_reversed = /.test(line) && !/^set yaw_motors_reversed = (?:ON|OFF)$/i.test(line))) {
    throw new Error('Set yaw_motors_reversed to ON or OFF in the Betaflight diff.');
  }
  if (plan.version && !plan.version.startsWith('4.5')) {
    const versionWarning = plan.warnings.findIndex((warning) => warning.startsWith('Your flight controller runs Betaflight'));
    if (versionWarning >= 0) plan.warnings[versionWarning] = `Your flight controller runs Betaflight ${plan.version}. The simulator runs 4.5.5, and the build will only load if the firmware accepts the tune.`;
  }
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
