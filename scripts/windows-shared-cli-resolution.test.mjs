import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverWindowsDesktopCli } from '../packages/codex-adapter/dist/desktop-platform.js';

// Synthetic payloads are hashed, never executed. The integration suite separately
// starts the installed official CLI and verifies its actual listener identity.
test(
  'Windows package discovery prefers only an exact-byte staged CLI',
  {
    skip: process.platform !== 'win32',
  },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-hub-cli-resolution-'));
    const app = join(root, 'package', 'app');
    const localData = join(root, 'local');
    const resources = join(app, 'resources');
    const stale = join(localData, 'OpenAI', 'Codex', 'bin', 'aaaaaaaa');
    const current = join(localData, 'OpenAI', 'Codex', 'bin', 'bbbbbbbb');
    mkdirSync(resources, { recursive: true });
    mkdirSync(stale, { recursive: true });
    mkdirSync(current, { recursive: true });
    const bundled = join(resources, 'codex.exe');
    const staged = join(current, 'codex.exe');
    const old = join(stale, 'codex.exe');
    const identity = { executable: join(app, 'ChatGPT.exe') };
    try {
      writeFileSync(bundled, 'current package bytes', 'utf8');
      writeFileSync(old, 'old package bytes', 'utf8');
      assert.equal(discoverWindowsDesktopCli(identity, old, localData), bundled);
      writeFileSync(staged, 'current package bytes', 'utf8');
      assert.equal(discoverWindowsDesktopCli(identity, undefined, localData), staged);
      // A package upgrade must not keep using the old staged executable.
      writeFileSync(bundled, 'next package bytes', 'utf8');
      assert.equal(discoverWindowsDesktopCli(identity, staged, localData), bundled);
      writeFileSync(old, 'next package bytes', 'utf8');
      assert.equal(discoverWindowsDesktopCli(identity, undefined, localData), old);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
