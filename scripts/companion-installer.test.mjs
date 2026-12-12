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
    assert.deepEqual(first.updatedSkills.sort(), ['agents', 'antigravity', 'claude', 'codex']);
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
    assert.deepEqual(res.updatedSkills.sort(), ['agents', 'antigravity', 'codex']);
    assert.equal(existsSync(join(fakeHome, '.claude')), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

for (const platform of ['darwin', 'win32']) {
  test(
    'migrate existing collaboration rules, versioned skill alias and nested entries on ' + platform,
    (t) => {
      const homeDir = mkdtempSync(join(tmpdir(), 'hub-upgrade-'));
      t.after(() => rmSync(homeDir, { recursive: true, force: true }));
      const config = {
        sourceDir: bundledCompanionDir,
        homeDir,
        platform,
        localAppData: join(homeDir, 'AppData', 'Local'),
      };
      const put = (rel, text) => {
        const path = join(homeDir, rel);
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, text);
        return path;
      };
      const previous = '---\nname: codex-host-connect\n---\nAgent Hub contact-host.mjs\n';
      const source = put(
        '.local/share/codex-host-connect-versions/v1/codex-host-connect/SKILL.md',
        previous,
      );
      const alias = join(homeDir, '.agents/skills/codex-host-connect');
      mkdirSync(join(alias, '..'), { recursive: true });
      symlinkSync(join(source, '..'), alias, process.platform === 'win32' ? 'junction' : 'dir');
      const regular = put('.codex/skills/codex-host-connect/SKILL.md', previous);
      const nested = put(
        '.codex/skills/codex-host-connect/assets/codex-manage/skills/codex-host-connect/SKILL.md',
        previous,
      );
      const runtime = put(
        '.codex/skills/codex-host-connect/assets/codex-manage/program.txt',
        'keep',
      );
      const heading =
        '<!-- agent-hub-cross-host:v1:start -->\r\n- 人类授权：旧\r\n<!-- agent-hub-cross-host:v1:end -->';
      const global = put(
        '.codex/AGENTS.md',
        '\ufeffpersonal\r\n' + heading + '\r\nkeep my rules\r\n',
      );
      const other = put('.gemini/GEMINI.md', 'unrelated rules');
      const guide = put(
        '.config/agent-hub/coordination-guide.txt',
        '# Agent Hub 跨电脑 Codex 协调\n- 人类授权：old',
      );
      const helper = put('.config/agent-hub/contact-host.mjs', '// EXPLICIT_HOST_ID_REQUIRED');
      const operations = put('.config/agent-hub/operations/test.json', '{"state":"unknown"}');
      const initial = installCompanionAssets(config);
      assert.equal(initial.status.needsSync, false, initial.status.summary);
      assert.equal(existsSync(alias), false);
      assert.equal(existsSync(regular), false);
      assert.equal(existsSync(nested), false);
      assert.equal(readFileSync(runtime, 'utf8'), 'keep');
      assert.equal(readFileSync(source, 'utf8'), previous);
      assert.equal(readFileSync(other, 'utf8'), 'unrelated rules');
      assert.equal(readFileSync(operations, 'utf8'), '{"state":"unknown"}');
      const payload = (file) =>
        readFileSync(join(bundledCompanionDir, 'coordination', file), 'utf8');
      const policy = payload('references/cross-host-policy.md').trim().replaceAll('\n', '\r\n');
      assert.equal(
        readFileSync(global, 'utf8'),
        '\ufeffpersonal\r\n' + policy + '\r\nkeep my rules\r\n',
      );
      assert.equal(readFileSync(guide, 'utf8'), payload('references/coordination-guide.md'));
      assert.equal(readFileSync(helper, 'utf8'), payload('scripts/contact-host.mjs'));
      const scan = join(homeDir, '.agents/skills');
      assert.match(
        readFileSync(join(scan, 'agent-hub/agents/openai.yaml'), 'utf8'),
        /Agent Hub 跨机协作/,
      );
      assert.equal(
        readFileSync(join(scan, 'cross-host-agent-coordination/SKILL.md'), 'utf8'),
        payload('SKILL.md'),
      );
      assert.equal(
        readFileSync(
          join(homeDir, '.config/agent-hub/backups/skill-migration/.codex/AGENTS.md.previous'),
          'utf8',
        ),
        heading,
      );
      const stamp = lstatSync(global).ino;
      assert.deepEqual(installCompanionAssets(config).updatedSkills, []);
      assert.equal(lstatSync(global).ino, stamp);
      writeFileSync(guide, '# Agent Hub 旧协调指南');
      assert.equal(inspectCompanionStatus(config).needsSync, true);
      assert.equal(installCompanionAssets(config).status.needsSync, false);
      writeFileSync(global, heading + heading);
      const conflicted = installCompanionAssets(config);
      assert.equal(conflicted.status.needsSync, true);
      assert.equal(readFileSync(global, 'utf8'), heading + heading);
      assert.match(conflicted.status.summary, /AGENTS.md/);
    },
  );
}

test('unknown links and personal files are not overwritten or reported as synchronized', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'hub-conflict-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, '.agents', 'skills');
  const personal = join(homeDir, 'personal');
  mkdirSync(dir, { recursive: true });
  mkdirSync(personal);
  writeFileSync(join(personal, 'SKILL.md'), '---\nname: codex-host-connect\n---\nAgent Hub');
  symlinkSync(
    personal,
    join(dir, 'codex-host-connect'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const config = { homeDir, sourceDir: bundledCompanionDir };
  const result = installCompanionAssets(config);
  assert.equal(result.status.needsSync, true);
  assert.equal(lstatSync(join(dir, 'codex-host-connect')).isSymbolicLink(), true);
  assert.equal(existsSync(join(homeDir, '.codex/AGENTS.md')), false);
  const custom = join(dir, 'agent-hub/custom.md');
  writeFileSync(custom, 'personal');
  assert.equal(installCompanionAssets(config).status.needsSync, true);
  assert.equal(readFileSync(custom, 'utf8'), 'personal');
});
