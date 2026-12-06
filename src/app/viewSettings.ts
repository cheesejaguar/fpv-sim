import type { TimeOfDay } from '../render/sky';

export interface ViewSettings {
  osdFont: string;
  renderScale: number;
  cubeSize: number; // px per cube face; 0 = automatic from the video system
  displayCompMs: number;
  displayCompAuto: boolean;
  latencyOverrideMs: number;
  audio: boolean;
  volume: number;
  telemetry: boolean;
  osd: boolean;
  view: 'fpv' | 'chase' | 'los';
  linkEffects: boolean;
  highlightGate: boolean;
  timeOfDay: TimeOfDay;
  goggleOverlay: boolean;
  beeperVolume: number;
}

export const DEFAULT_VIEW: ViewSettings = {
  osdFont: 'betaflight', renderScale: 1, cubeSize: 0, displayCompMs: 18, displayCompAuto: true, latencyOverrideMs: 0,
  audio: true, volume: 0.4, telemetry: false, osd: true, view: 'fpv', linkEffects: true, highlightGate: true,
  timeOfDay: 'map', goggleOverlay: true, beeperVolume: 0.6,
};
