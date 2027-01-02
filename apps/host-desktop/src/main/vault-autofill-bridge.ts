import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FrontmostAppContext, VaultItemRecord } from './vault-core/index.js';
import { DEFAULT_AUTO_TYPE_SEQUENCE, generateTotpCode } from './vault-core/index.js';

export interface TypeStep {
  kind: 'text' | 'key';
  value?: string;
  key?: 'tab' | 'enter';
  /** Marks password/secret steps so native helper verifies secure text field before typing */
  isSecret?: boolean;
}

export interface TypeSequenceResult {
  ok: boolean;
  completedSteps: number;
  errorCode?: string;
  message?: string;
}

export interface ConcealedCopyResult {
  ok: boolean;
  token?: number | undefined; // macOS pasteboard changeCount or Windows clipboard sequenceNumber
  errorCode?: string | undefined;
}

export function resolveAutofillHelperPath(): string | null {
  const resourcesDir =
    typeof process.resourcesPath === 'string' && process.resourcesPath
      ? process.resourcesPath
      : null;

  if (process.platform === 'darwin') {
    const candidates = [
      resourcesDir ? join(resourcesDir, 'vault-autofill-helper') : null,
      join(import.meta.dirname, '..', 'native', 'vault-autofill-helper'),
      join(import.meta.dirname, '..', '..', 'dist', 'native', 'vault-autofill-helper'),
    ];
    for (const p of candidates) {
      if (p && existsSync(p)) return p;
    }
    return null;
  }

  if (process.platform === 'win32') {
    const candidates = [
      resourcesDir ? join(resourcesDir, 'windows-native', 'agent-hub-win-helper.exe') : null,
      join(import.meta.dirname, '..', 'windows-native', 'agent-hub-win-helper.exe'),
      join(import.meta.dirname, '..', '..', 'dist', 'windows-native', 'agent-hub-win-helper.exe'),
      join(
        import.meta.dirname,
        '..',
        '..',
        '..',
        '..',
        'packages',
        'windows-native-helper',
        'target',
        'release',
        'agent-hub-win-helper.exe',
      ),
    ];
    for (const p of candidates) {
      if (p && existsSync(p)) return p;
    }
    return null;
  }

  return null;
}

export function resolveNativeMessagingProxyBinaryPath(): string | null {
  const resourcesDir =
    typeof process.resourcesPath === 'string' && process.resourcesPath
      ? process.resourcesPath
      : null;

  if (process.platform === 'darwin') {
    const candidates = [
      resourcesDir ? join(resourcesDir, 'agent-hub-vault-nm-proxy') : null,
      join(import.meta.dirname, '..', 'native', 'agent-hub-vault-nm-proxy'),
      join(import.meta.dirname, '..', '..', 'dist', 'native', 'agent-hub-vault-nm-proxy'),
    ];
    for (const p of candidates) {
      if (p && existsSync(p)) return p;
    }
    return null;
  }

  if (process.platform === 'win32') {
    const candidates = [
      resourcesDir ? join(resourcesDir, 'windows-native', 'agent-hub-vault-nm-proxy.exe') : null,
      join(import.meta.dirname, '..', 'windows-native', 'agent-hub-vault-nm-proxy.exe'),
      join(
        import.meta.dirname,
        '..',
        '..',
        'dist',
        'windows-native',
        'agent-hub-vault-nm-proxy.exe',
      ),
      join(
        import.meta.dirname,
        '..',
        '..',
        '..',
        '..',
        'packages',
        'windows-native-helper',
        'target',
        'release',
        'agent-hub-vault-nm-proxy.exe',
      ),
    ];
    for (const p of candidates) {
      if (p && existsSync(p)) return p;
    }
    return null;
  }

  return null;
}

function runHelperJson<T>(
  helperPath: string,
  args: string[],
  stdinObj?: unknown,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      helperPath,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      },
      (err, stdout) => {
        if (err && !stdout.trim()) {
          rejectPromise(err);
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout.trim()) as T);
        } catch (parseErr) {
          rejectPromise(parseErr);
        }
      },
    );
    if (stdinObj !== undefined && child.stdin) {
      child.stdin.write(JSON.stringify(stdinObj));
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
}

export function buildAutoTypeSteps(
  item: VaultItemRecord,
  mode: 'sequence' | 'username-only' | 'password-only' | 'totp-only',
): TypeStep[] {
  if (mode === 'username-only') {
    return item.username ? [{ kind: 'text', value: item.username, isSecret: false }] : [];
  }
  if (mode === 'password-only') {
    return item.password ? [{ kind: 'text', value: item.password, isSecret: true }] : [];
  }
  if (mode === 'totp-only') {
    if (!item.totpSecret) return [];
    const code = generateTotpCode(item.totpSecret).code;
    return [{ kind: 'text', value: code, isSecret: false }];
  }

  const sequence = (item.autoTypeSequence || DEFAULT_AUTO_TYPE_SEQUENCE).trim();
  const tokens = sequence.match(/\{[A-Z]+\}|[^{}]+/g) ?? [];
  const steps: TypeStep[] = [];
  for (const tok of tokens) {
    if (tok === '{USERNAME}') {
      if (item.username) steps.push({ kind: 'text', value: item.username, isSecret: false });
    } else if (tok === '{PASSWORD}') {
      if (item.password) steps.push({ kind: 'text', value: item.password, isSecret: true });
    } else if (tok === '{TOTP}') {
      if (item.totpSecret) {
        steps.push({
          kind: 'text',
          value: generateTotpCode(item.totpSecret).code,
          isSecret: false,
        });
      }
    } else if (tok === '{TAB}') {
      steps.push({ kind: 'key', key: 'tab' });
    } else if (tok === '{ENTER}') {
      steps.push({ kind: 'key', key: 'enter' });
    } else if (tok.length > 0) {
      steps.push({ kind: 'text', value: tok, isSecret: false });
    }
  }
  return steps;
}

export class VaultAutofillBridge {
  async inspectFrontmostApp(): Promise<FrontmostAppContext | null> {
    const helper = resolveAutofillHelperPath();
    if (!helper) return null;
    try {
      const cmd = process.platform === 'win32' ? 'vault-inspect-frontmost' : 'inspect-frontmost';
      const raw = await runHelperJson<Record<string, unknown>>(helper, [cmd], undefined, 2_500);
      if (!raw || raw.ok !== true) {
        if (typeof raw?.accessibilityTrusted === 'boolean') {
          return {
            platform: process.platform === 'win32' ? 'win32' : 'darwin',
            pid: 0,
            appIdentifier: '',
            appName: '',
            windowTitle: '',
            accessibilityTrusted: raw.accessibilityTrusted,
            secureEventInput: Boolean(raw.secureEventInput),
          };
        }
        return null;
      }
      return {
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        pid: Number(raw.pid) || 0,
        appIdentifier: String(raw.appIdentifier ?? ''),
        appName: String(raw.appName ?? ''),
        windowTitle: String(raw.windowTitle ?? ''),
        hwnd: typeof raw.hwnd === 'string' ? raw.hwnd : undefined,
        focusedRole: typeof raw.focusedRole === 'string' ? raw.focusedRole : undefined,
        isSecureField: typeof raw.isSecureField === 'boolean' ? raw.isSecureField : undefined,
        accessibilityTrusted:
          typeof raw.accessibilityTrusted === 'boolean' ? raw.accessibilityTrusted : undefined,
        secureEventInput:
          typeof raw.secureEventInput === 'boolean' ? raw.secureEventInput : undefined,
        elevatedBlocked: typeof raw.elevatedBlocked === 'boolean' ? raw.elevatedBlocked : undefined,
      };
    } catch {
      return null;
    }
  }

  async executeTypeSequence(
    target: FrontmostAppContext,
    steps: readonly TypeStep[],
  ): Promise<TypeSequenceResult> {
    const helper = resolveAutofillHelperPath();
    if (!helper) {
      return {
        ok: false,
        completedSteps: 0,
        errorCode: 'HELPER_NOT_FOUND',
        message: '未找到本机自动回填辅助程序，已建议改用安全复制',
      };
    }
    if (steps.length === 0) {
      return {
        ok: false,
        completedSteps: 0,
        errorCode: 'EMPTY_STEPS',
        message: '所选条目没有可回填的字段内容',
      };
    }

    try {
      if (process.platform === 'darwin') {
        const res = await runHelperJson<TypeSequenceResult>(
          helper,
          ['type-sequence'],
          {
            expectedPid: target.pid,
            expectedBundleId: target.appIdentifier || undefined,
            steps,
            verifySecureAfterTab: true,
          },
          10_000,
        );
        return res;
      }
      if (process.platform === 'win32') {
        const res = await runHelperJson<TypeSequenceResult>(
          helper,
          ['vault-type-sequence'],
          {
            expectedHwnd: target.hwnd ?? '0',
            expectedPid: target.pid,
            steps,
          },
          10_000,
        );
        return res;
      }
      return {
        ok: false,
        completedSteps: 0,
        errorCode: 'UNSUPPORTED_PLATFORM',
        message: '当前平台暂不支持自动键入回填',
      };
    } catch {
      return {
        ok: false,
        completedSteps: 0,
        errorCode: 'HELPER_EXECUTION_FAILED',
        message: '自动键入执行失败，已安全中止',
      };
    }
  }

  async copyConcealed(text: string): Promise<ConcealedCopyResult> {
    const helper = resolveAutofillHelperPath();
    if (!helper) {
      return { ok: false, errorCode: 'HELPER_NOT_FOUND' };
    }
    try {
      if (process.platform === 'darwin') {
        const res = await runHelperJson<{ ok?: boolean; changeCount?: number }>(
          helper,
          ['copy-concealed'],
          { text },
          3_000,
        );
        return {
          ok: Boolean(res.ok),
          token: typeof res.changeCount === 'number' ? res.changeCount : undefined,
        };
      }
      if (process.platform === 'win32') {
        const res = await runHelperJson<{ ok?: boolean; sequenceNumber?: number }>(
          helper,
          ['vault-copy-concealed'],
          { text },
          3_000,
        );
        return {
          ok: Boolean(res.ok),
          token: typeof res.sequenceNumber === 'number' ? res.sequenceNumber : undefined,
        };
      }
      return { ok: false, errorCode: 'UNSUPPORTED_PLATFORM' };
    } catch {
      return { ok: false, errorCode: 'COPY_FAILED' };
    }
  }

  async clearClipboardIfMatch(token: number): Promise<boolean> {
    const helper = resolveAutofillHelperPath();
    if (!helper) return false;
    try {
      if (process.platform === 'darwin') {
        const res = await runHelperJson<{ cleared?: boolean }>(
          helper,
          ['clear-clipboard-if-match'],
          { expectedChangeCount: token },
          3_000,
        );
        return Boolean(res.cleared);
      }
      if (process.platform === 'win32') {
        const res = await runHelperJson<{ cleared?: boolean }>(
          helper,
          ['vault-clear-clipboard-if-match'],
          { expectedSequenceNumber: token },
          3_000,
        );
        return Boolean(res.cleared);
      }
      return false;
    } catch {
      return false;
    }
  }
}
