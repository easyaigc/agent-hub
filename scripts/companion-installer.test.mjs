import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  inspectCompanionStatus,
  installCompanionAssets,
} from '../packages/service-runtime/dist/index.js';

const bundledCompanionDir = resolve(import.meta.dirname, '../apps/host-desktop/dist/companion');

test('companion installer replaces dev-worktree symlink with standalone CLI, atomically syncs Codex/Antigravity/Claude skills while preserving sibling skills, and runs from /tmp', () => {
  assert.equal(
    existsSync(join(bundledCompanionDir, 'cli', 'agent-hub.mjs')),
    true,
    'apps/host-desktop/dist/companion/cli/agent-hub.mjs must be built first',
  );

  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-hub-companion-home-'));
  const fakeWorktreeTarget = join(fakeHome, 'dev-worktree-script.mjs');
  writeFileSync(fakeWorktreeTarget, '#!/usr/bin/env node\nconsole.log("old");\n', { mode: 0o755 });

  try {
    // Seed an old dev-worktree symlink at ~/.local/bin/agent-hub AND unrelated sibling skills
    mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true });
    symlinkSync(fakeWorktreeTarget, join(fakeHome, '.local', 'bin', 'agent-hub'));

    const siblingCodexSkill = join(fakeHome, '.codex', 'skills', 'custom-user-skill', 'SKILL.md');
    mkdirSync(join(fakeHome, '.codex', 'skills', 'custom-user-skill'), { recursive: true });
    writeFileSync(siblingCodexSkill, '# Custom Skill\nkeep me untouched\n');

    const claudeRoot = join(fakeHome, '.claude');
    mkdirSync(claudeRoot, { recursive: true });

    const before = inspectCompanionStatus({
      sourceDir: bundledCompanionDir,
      homeDir: fakeHome,
      platform: 'darwin',
      pathEnv: `${join(fakeHome, '.local', 'bin')}:/usr/bin:/bin`,
    });
    assert.equal(before.sourceAvailable, true);
    assert.equal(before.cli.pointsToDevWorktree, true);
    assert.equal(before.cli.upToDate, false);
    assert.equal(before.needsSync, true);

    // First install: replaces symlink, copies standalone CLI, syncs Codex + Antigravity + Claude
    const first = installCompanionAssets({
      sourceDir: bundledCompanionDir,
      homeDir: fakeHome,
      platform: 'darwin',
      pathEnv: `${join(fakeHome, '.local', 'bin')}:/usr/bin:/bin`,
    });
    assert.equal(first.changedCli, true);
    assert.deepEqual(first.updatedSkills.sort(), ['antigravity', 'claude', 'codex']);
    assert.equal(first.status.needsSync, false);
    assert.equal(first.status.cli.upToDate, true);
    assert.equal(first.status.cli.pointsToDevWorktree, false);
    assert.equal(first.status.cli.onPath, true);
    assert.equal(lstatSync(first.status.cli.shimPath).isSymbolicLink(), false);
    assert.equal(lstatSync(first.status.cli.shimPath).isFile(), true);

    // Unrelated user skill MUST remain untouched!
    assert.equal(readFileSync(siblingCodexSkill, 'utf8'), '# Custom Skill\nkeep me untouched\n');
    // Installed skill files exist
    assert.equal(existsSync(join(fakeHome, '.codex', 'skills', 'agent-hub', 'SKILL.md')), true);
    assert.equal(
      existsSync(join(fakeHome, '.gemini', 'antigravity', 'skills', 'agent-hub', 'SKILL.md')),
      true,
    );
    assert.equal(existsSync(join(fakeHome, '.claude', 'skills', 'agent-hub', 'SKILL.md')), true);

    // Second install MUST be a pure idempotent no-op!
    const second = installCompanionAssets({
      sourceDir: bundledCompanionDir,
      homeDir: fakeHome,
      platform: 'darwin',
      pathEnv: `${join(fakeHome, '.local', 'bin')}:/usr/bin:/bin`,
    });
    assert.equal(second.changedCli, false);
    assert.deepEqual(second.updatedSkills, []);
    assert.equal(second.status.needsSync, false);

    // Execute the installed shim directly from /tmp with isolated HOME and confirm zero worktree dependency!
    const rawOut = execFileSync(first.status.cli.shimPath, ['version'], {
      cwd: tmpdir(),
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        PATH: `${join(fakeHome, '.local', 'bin')}:${process.env.PATH ?? ''}`,
      },
    });
    const parsed = JSON.parse(rawOut);
    assert.equal(parsed.cliVersion, first.status.bundledVersion);
    assert.equal(parsed.peerCount, 0);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('companion installer supports Windows .cmd shim layout cleanly', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-hub-companion-win-'));
  const fakeLocalAppData = join(fakeHome, 'AppData', 'Local');
  try {
    const res = installCompanionAssets({
      sourceDir: bundledCompanionDir,
      homeDir: fakeHome,
      localAppData: fakeLocalAppData,
      platform: 'win32',
      pathEnv: `${join(fakeLocalAppData, 'agent-hub', 'bin')};C:\\Windows\\System32`,
    });
    assert.equal(res.changedCli, true);
    assert.equal(res.status.cli.shimPath.endsWith('agent-hub.cmd'), true);
    assert.equal(res.status.cli.upToDate, true);
    assert.equal(res.status.cli.onPath, true);
    // Claude was NOT created because .claude did not exist
    assert.deepEqual(res.updatedSkills.sort(), ['antigravity', 'codex']);
    assert.equal(existsSync(join(fakeHome, '.claude')), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
