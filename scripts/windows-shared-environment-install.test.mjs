import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  makePrivateDirectorySync,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
} from '../packages/codex-adapter/dist/desktop-platform.js';
import { closeSync } from 'node:fs';
import { windowsSharedDesktopEnvironment } from './windows-shared-desktop-environment.mjs';

test(
  'native environment helper preserves Unicode without changing user registry values',
  {
    skip: process.platform !== 'win32',
  },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-hub-env-unicode-'));
    const value = join(root, '测试目录', '启动器.exe');
    const helper = fileURLToPath(
      new URL('./windows-shared-desktop-user-environment.ps1', import.meta.url),
    );
    const shell = join(
      process.env.SystemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const input = join(root, 'value.json');
    const harness = join(root, 'check.ps1');
    writeFileSync(input, JSON.stringify({ value }), 'utf8');
    writeFileSync(
      harness,
      [
        'param([string]$Helper, [string]$ValueFile)',
        "$ErrorActionPreference = 'Stop'",
        '& $Helper -Action Set -Name CODEX_CLI_PATH -Scope Process -ValueFile $ValueFile',
        '$expected = (Get-Content -LiteralPath $ValueFile -Raw -Encoding UTF8 | ConvertFrom-Json).value',
        "if ([Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'Process') -cne $expected) { throw 'UNICODE_MISMATCH' }",
        "Write-Output 'OK'",
      ].join('\n'),
      'utf8',
    );
    const common = { encoding: 'utf8', windowsHide: true, timeout: 15000 };
    try {
      const output = execFileSync(
        shell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          helper,
          '-Action',
          'Get',
          '-Name',
          'CODEX_CLI_PATH',
          '-Scope',
          'Process',
        ],
        { ...common, env: { ...process.env, CODEX_CLI_PATH: value } },
      );
      assert.equal(output, value);
      assert.equal(
        execFileSync(
          shell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            harness,
            '-Helper',
            helper,
            '-ValueFile',
            input,
          ],
          common,
        ).trim(),
        'OK',
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

// Real private NTFS files and package discovery; only the registry is replaced
// by an in-memory store. Never register a task or alter the actual user's env.
test(
  'Windows installer journals owned legacy migration, is repeatable, and rolls back failed writes',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-hub-shared-install-'));
    const state = join(root, 'state');
    makePrivateDirectorySync(state);
    protectWindowsStateDirectory(state);
    const privateFile = (name, text) => {
      const path = join(state, name);
      const fd = openPrivateFileSync(path, 'wx', 0o600);
      try {
        writeFileSync(fd, text, 'utf8');
      } finally {
        closeSync(fd);
      }
      protectWindowsStateFile(path);
    };
    const launcher = join(state, 'launcher.exe');
    const beforeConfig = JSON.stringify({
      format: 'agent-hub-windows-shared-v1',
      url: 'ws://127.0.0.1:8798',
    });
    const values = { CODEX_CLI_PATH: launcher };
    let failWs = true;
    const environment = {
      get: (key) => values[key] ?? null,
      set(key, value) {
        if (failWs && key === 'CODEX_APP_SERVER_WS_URL' && value)
          throw new Error('injected-write-failure');
        values[key] = value;
      },
    };
    privateFile('launcher.exe', 'synthetic launcher (not executable)');
    privateFile(
      'installation.json',
      JSON.stringify({
        format: 'agent-hub-windows-shared-installation-v1',
        launcher,
        launcherSha256: createHash('sha256').update(readFileSync(launcher)).digest('hex'),
        previousOverride: null,
      }),
    );
    privateFile('config.json', beforeConfig);
    const installOptions = { registerScheduledTask: false };
    try {
      const manager = await windowsSharedDesktopEnvironment({
        state,
        environment,
        taskName: 'AgentHub-Isolated-' + root.split(/[\\/]/).at(-1),
      });
      assert.throws(
        () => manager.install({ ...installOptions, setUserEnv: false }),
        /LEGACY_REQUIRES_MIGRATION/,
      );
      assert.equal(readFileSync(join(state, 'config.json'), 'utf8'), beforeConfig);
      assert.throws(() => manager.install(installOptions), /injected-write-failure/);
      assert.equal(values.CODEX_CLI_PATH, launcher);
      assert.equal(values.CODEX_APP_SERVER_WS_URL ?? null, null);
      assert.equal(readFileSync(join(state, 'config.json'), 'utf8'), beforeConfig);
      failWs = false;
      const installed = manager.install(installOptions);
      assert.equal(installed.legacyCliMigrated, true);
      assert.equal(values.CODEX_CLI_PATH, null);
      assert.equal(values.CODEX_APP_SERVER_WS_URL, installed.proxyUrl);
      manager.install(installOptions);
      const journal = JSON.parse(readFileSync(join(state, 'environment-migration.json'), 'utf8'));
      assert.equal(journal.plan.previous.CODEX_CLI_PATH, launcher);
      assert.equal(journal.configurationBefore, beforeConfig);
      assert.equal(journal.phase, 'applied');
      // Validation must run before rewriting a working configuration.
      const workingConfig = readFileSync(join(state, 'config.json'), 'utf8');
      values.CODEX_APP_SERVER_FORCE_CLI = '1';
      assert.throws(() => manager.install(installOptions), /PRESERVE_FORCE_CLI/);
      assert.equal(readFileSync(join(state, 'config.json'), 'utf8'), workingConfig);
      values.CODEX_APP_SERVER_FORCE_CLI = null;
      values.CODEX_APP_SERVER_WS_URL = 'ws://127.0.0.1:19999';
      assert.throws(() => manager.install(installOptions), /CHANGED_SINCE_PREPARE/);
      assert.equal(readFileSync(join(state, 'config.json'), 'utf8'), workingConfig);
      values.CODEX_APP_SERVER_WS_URL = installed.proxyUrl;
      const disabled = manager.disable();
      assert.equal(disabled.task.installed, false);
      assert.equal(disabled.migrationRestored, true);
      assert.equal(values.CODEX_CLI_PATH, launcher);
      assert.equal(values.CODEX_APP_SERVER_WS_URL, null);
      assert.equal(readFileSync(join(state, 'config.json'), 'utf8'), beforeConfig);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
