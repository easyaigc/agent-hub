import type { ProcessMetric } from 'electron';

export type ProcessMetricIntegrityView = Pick<ProcessMetric, 'pid' | 'integrityLevel'>;

let cachedChecked = false;
let cachedElevated: boolean | undefined;

export interface DetectWindowsElevationOptions {
  readonly platform?: string;
  readonly pid?: number;
  readonly getAppMetrics?: () => readonly ProcessMetricIntegrityView[];
}

/**
 * Zero-subprocess Windows elevation detection via Electron's `app.getAppMetrics()` integrityLevel.
 * Mirrors EasyWork (`windows-elevation.ts`): never spawns `fltmc.exe`, `net.exe`, or `powershell.exe`.
 * - `"high"` => `true` (elevated)
 * - `"medium" | "low" | "untrusted"` => `false`
 * - missing / `"unknown"` => `undefined`
 */
export function probeWindowsProcessElevated(
  options: DetectWindowsElevationOptions = {},
): boolean | undefined {
  if ((options.platform ?? process.platform) !== 'win32') {
    return false;
  }
  if (!options.getAppMetrics) {
    return undefined;
  }
  const pid = options.pid ?? process.pid;
  let metrics: readonly ProcessMetricIntegrityView[];
  try {
    metrics = options.getAppMetrics();
  } catch {
    return undefined;
  }
  const mainMetric = metrics.find((metric) => metric.pid === pid);
  switch (mainMetric?.integrityLevel) {
    case 'high':
      return true;
    case 'medium':
    case 'low':
    case 'untrusted':
      return false;
    default:
      return undefined;
  }
}

export function detectWindowsProcessElevated(
  getAppMetrics: () => readonly ProcessMetricIntegrityView[],
): boolean | undefined {
  if (process.platform !== 'win32') {
    return false;
  }
  if (!cachedChecked) {
    cachedChecked = true;
    cachedElevated = probeWindowsProcessElevated({
      platform: process.platform,
      pid: process.pid,
      getAppMetrics,
    });
  }
  return cachedElevated;
}

export function resetWindowsElevationCacheForTests(): void {
  cachedChecked = false;
  cachedElevated = undefined;
}
