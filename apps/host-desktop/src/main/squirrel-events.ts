import { spawnSync } from 'node:child_process';
import { win32 as winPath } from 'node:path';

export type SquirrelEventFlag =
  '--squirrel-install' | '--squirrel-updated' | '--squirrel-uninstall' | '--squirrel-obsolete';

const SQUIRREL_FLAGS = new Set<string>([
  '--squirrel-install',
  '--squirrel-updated',
  '--squirrel-uninstall',
  '--squirrel-obsolete',
]);

export function detectSquirrelEventFlag(argv: readonly string[]): SquirrelEventFlag | null {
  const flag = argv[1];
  if (flag && SQUIRREL_FLAGS.has(flag)) return flag as SquirrelEventFlag;
  return null;
}

export interface SquirrelEventResult {
  handled: boolean;
  flag: SquirrelEventFlag | null;
  exitCode: number;
  errorMessage?: string;
}

/**
 * Handles Windows Squirrel.Windows install/update/uninstall shell events cleanly
 * BEFORE initializing any Host controller or GUI window.
 * Strictly manages only desktop-shell shortcuts and NEVER stops or alters
 * the independent Host Agent service or Task Scheduler definitions (§6.3, §6.4).
 */
export function handleWindowsSquirrelEvents(
  options: {
    platform?: NodeJS.Platform;
    argv?: readonly string[];
    execPath?: string;
    spawnUpdateExe?: (
      updateExePath: string,
      args: readonly string[],
    ) => { status: number | null; error?: Error };
    onInstallOrUpdate?: () => void;
  } = {},
): SquirrelEventResult {
  const platform = options.platform ?? process.platform;
  const argv = options.argv ?? process.argv;
  const flag = detectSquirrelEventFlag(argv);
  if (platform !== 'win32' || !flag) {
    return { handled: false, flag: null, exitCode: 0 };
  }

  const execPath = options.execPath ?? process.execPath;
  const exeName = winPath.basename(execPath);
  const updateExePath = winPath.resolve(winPath.dirname(execPath), '..', 'Update.exe');
  const runUpdateExe =
    options.spawnUpdateExe ??
    ((exe, args) => {
      const res = spawnSync(exe, [...args], { windowsHide: true, timeout: 15_000 });
      return {
        status: res.status,
        ...(res.error ? { error: res.error } : {}),
      };
    });

  if (flag === '--squirrel-install' || flag === '--squirrel-updated') {
    const res = runUpdateExe(updateExePath, ['--createShortcut', exeName]);
    if (res.error || (res.status !== null && res.status !== 0)) {
      return {
        handled: true,
        flag,
        exitCode: res.status ?? 1,
        errorMessage: res.error?.message ?? `Update.exe --createShortcut exited with ${res.status}`,
      };
    }
    try {
      options.onInstallOrUpdate?.();
    } catch {
      /* Companion CLI/SKILL sync during Squirrel hook is best-effort and never blocks install. */
    }
  } else if (flag === '--squirrel-uninstall') {
    // Only remove desktop manager shell shortcuts; keep independent Host service intact!
    const res = runUpdateExe(updateExePath, ['--removeShortcut', exeName]);
    if (res.error || (res.status !== null && res.status !== 0)) {
      return {
        handled: true,
        flag,
        exitCode: res.status ?? 1,
        errorMessage: res.error?.message ?? `Update.exe --removeShortcut exited with ${res.status}`,
      };
    }
  }
  // --squirrel-obsolete requires immediate clean exit so Squirrel finishes replacing old version.
  return { handled: true, flag, exitCode: 0 };
}
