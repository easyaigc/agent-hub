import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { ProcessMetric } from 'electron';

export type ProcessMetricIntegrityView = Pick<ProcessMetric, 'pid' | 'integrityLevel'>;
export type WindowsElevationKind = 'standard' | 'uac-elevated' | 'uac-disabled' | 'unknown';
export interface WindowsElevationState {
  readonly elevated: boolean | undefined;
  readonly uacEnabled: boolean | undefined;
  readonly kind: WindowsElevationKind;
  readonly canRelaunchStandard: boolean;
}
export interface DetectWindowsElevationOptions {
  readonly platform?: string;
  readonly pid?: number;
  readonly getAppMetrics?: () => readonly ProcessMetricIntegrityView[];
  readonly readUacEnabled?: () => boolean | undefined;
}

const STANDARD_STATE: WindowsElevationState = {
  elevated: false,
  uacEnabled: undefined,
  kind: 'standard',
  canRelaunchStandard: false,
};
const UNKNOWN_STATE: WindowsElevationState = {
  elevated: undefined,
  uacEnabled: undefined,
  kind: 'unknown',
  canRelaunchStandard: false,
};
const UAC_REG_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System';
let cachedChecked = false;
let cachedState: WindowsElevationState | undefined;

export function parseWindowsEnableLuaRegOutput(output: string): boolean | undefined {
  const match = /\bEnableLUA\s+REG_DWORD\s+0x([0-9a-f]+)\b/i.exec(output);
  if (!match?.[1]) return undefined;
  const value = Number.parseInt(match[1], 16);
  return Number.isFinite(value) ? value !== 0 : undefined;
}

function defaultReadWindowsUacEnabled(): boolean | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    return parseWindowsEnableLuaRegOutput(
      execFileSync(reg, ['query', UAC_REG_KEY, '/v', 'EnableLUA'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return undefined;
  }
}

/** Distinguishes UAC split-token elevation (`EnableLUA!=0`) from UAC disabled (`EnableLUA=0`). */
export function probeWindowsElevationState(
  options: DetectWindowsElevationOptions = {},
): WindowsElevationState {
  if ((options.platform ?? process.platform) !== 'win32') return STANDARD_STATE;
  if (!options.getAppMetrics) return UNKNOWN_STATE;
  const pid = options.pid ?? process.pid;
  let metrics: readonly ProcessMetricIntegrityView[];
  try {
    metrics = options.getAppMetrics();
  } catch {
    return UNKNOWN_STATE;
  }
  switch (metrics.find((metric) => metric.pid === pid)?.integrityLevel) {
    case 'high': {
      let uacEnabled: boolean | undefined;
      try {
        uacEnabled = (options.readUacEnabled ?? defaultReadWindowsUacEnabled)();
      } catch {
        uacEnabled = undefined;
      }
      return uacEnabled === false
        ? { elevated: true, uacEnabled: false, kind: 'uac-disabled', canRelaunchStandard: false }
        : {
            elevated: true,
            uacEnabled,
            kind: 'uac-elevated',
            canRelaunchStandard: uacEnabled === true,
          };
    }
    case 'medium':
    case 'low':
    case 'untrusted':
      return STANDARD_STATE;
    default:
      return UNKNOWN_STATE;
  }
}

export function probeWindowsProcessElevated(
  options: DetectWindowsElevationOptions = {},
): boolean | undefined {
  return probeWindowsElevationState(options).elevated;
}

export function detectWindowsElevationState(
  getAppMetrics: () => readonly ProcessMetricIntegrityView[],
): WindowsElevationState {
  if (process.platform !== 'win32') return STANDARD_STATE;
  if (!cachedChecked) {
    cachedChecked = true;
    cachedState = probeWindowsElevationState({
      platform: process.platform,
      pid: process.pid,
      getAppMetrics,
    });
  }
  return cachedState!;
}

/** Returns `true` only for confirmed UAC split-token elevation (`EnableLUA != 0`). */
export function detectWindowsProcessElevated(
  getAppMetrics: () => readonly ProcessMetricIntegrityView[],
): boolean | undefined {
  const state = detectWindowsElevationState(getAppMetrics);
  return state.elevated === true ? state.canRelaunchStandard : state.elevated;
}

export function resetWindowsElevationCacheForTests(): void {
  cachedChecked = false;
  cachedState = undefined;
}
