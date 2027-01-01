import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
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
    assert.equal(first.status.cli.installedVersion, first.status.bundledVersion);
    assert.equal(before.cli.installedVersion, null);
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

    // A different installed CLI must never be labelled with the manager's bundled version.
    const options = { sourceDir: bundledCompanionDir, homeDir: fakeHome, platform: 'darwin' };
    writeFileSync(
      first.status.cli.runtimePath,
      'const AGENT_HUB_CLI_VERSION = "0.0.9"; throw Error()',
    );
    const old = inspectCompanionStatus(options);
    assert.equal(old.cli.upToDate, false);
    assert.equal(old.cli.installedVersion, '0.0.9');
    writeFileSync(first.status.cli.runtimePath, '// unknown legacy package');
    assert.equal(inspectCompanionStatus(options).cli.installedVersion, null);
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
  const afterConflict = installCompanionAssets(config);
  assert.equal(afterConflict.status.needsSync, true);
  assert.equal(afterConflict.status.canAutoSync, false);
  assert.equal(readFileSync(custom, 'utf8'), 'personal');
});

for (const platform of ['darwin', 'win32']) {
  test(`companion installer cleanly upgrades older CLI + SKILL bundle across file additions/retirements and shim updates on ${platform}`, (t) => {
    const workRoot = mkdtempSync(join(tmpdir(), `hub-ver-upgrade-${platform}-`));
    t.after(() => rmSync(workRoot, { recursive: true, force: true }));

    const homeDir = join(workRoot, 'home');
    const localAppData = join(homeDir, 'AppData', 'Local');
    mkdirSync(join(homeDir, '.claude'), { recursive: true });

    // Build a synthetic v0.4.4 previous release bundle that also contained an old retired doc
    const oldSource = join(workRoot, 'companion-old');
    cpSync(bundledCompanionDir, oldSource, { recursive: true });
    writeFileSync(
      join(oldSource, 'cli', 'agent-hub.mjs'),
      '#!/usr/bin/env node\nconst AGENT_HUB_CLI_VERSION = "0.4.4";\nconsole.log(JSON.stringify({ cliVersion: AGENT_HUB_CLI_VERSION }));\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(oldSource, 'skills', 'agent-hub', 'SKILL.md'),
      '---\nname: agent-hub\ndescription: legacy v0.4.4 skill\n---\n# Old Skill\n',
    );
    writeFileSync(
      join(oldSource, 'skills', 'agent-hub', 'references', 'legacy-retired-doc.md'),
      '# Retired reference from older Desktop Manager\n',
    );
    const oldManifest = JSON.parse(readFileSync(join(oldSource, 'manifest.json'), 'utf8'));
    oldManifest.cliVersion = '0.4.4';
    writeFileSync(join(oldSource, 'manifest.json'), JSON.stringify(oldManifest, null, 2) + '\n');

    const first = installCompanionAssets({
      sourceDir: oldSource,
      homeDir,
      localAppData,
      platform,
    });
    assert.equal(first.changedCli, true);
    assert.deepEqual(first.updatedSkills.sort(), ['agents', 'antigravity', 'claude', 'codex']);
    assert.equal(first.status.needsSync, false);
    assert.equal(
      existsSync(
        join(homeDir, '.agents', 'skills', 'agent-hub', 'references', 'legacy-retired-doc.md'),
      ),
      true,
    );

    // Simulate an older one-line shim script from an earlier Desktop Manager build
    writeFileSync(
      first.status.cli.shimPath,
      platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n',
    );

    // Now upgrade to the current packaged companion bundle (v0.4.5+):
    const statusBeforeUpgrade = inspectCompanionStatus({
      sourceDir: bundledCompanionDir,
      homeDir,
      localAppData,
      platform,
    });
    assert.equal(statusBeforeUpgrade.needsSync, true);
    assert.equal(statusBeforeUpgrade.canAutoSync, true);
    assert.equal(statusBeforeUpgrade.cli.upToDate, false);
    for (const s of statusBeforeUpgrade.skills) {
      assert.equal(s.upToDate, false);
      assert.equal(Boolean(s.conflict), false);
    }

    const upgraded = installCompanionAssets({
      sourceDir: bundledCompanionDir,
      homeDir,
      localAppData,
      platform,
    });
    assert.equal(upgraded.changedCli, true);
    assert.deepEqual(upgraded.updatedSkills.sort(), ['agents', 'antigravity', 'claude', 'codex']);
    assert.equal(upgraded.status.needsSync, false);
    assert.equal(upgraded.status.canAutoSync, false);

    // Retired file from v0.4.4 MUST be removed, and new SKILL + references + meta MUST match bundled digest!
    for (const target of upgraded.status.skills) {
      assert.equal(target.upToDate, true);
      assert.equal(target.installedDigest, upgraded.status.bundledSkillDigest);
      assert.equal(
        existsSync(join(target.targetDir, 'references', 'legacy-retired-doc.md')),
        false,
      );
      assert.equal(existsSync(join(target.targetDir, 'references', 'cli-reference.md')), true);
      const meta = JSON.parse(
        readFileSync(join(target.targetDir, '.agent-hub-skill-meta.json'), 'utf8'),
      );
      assert.equal(meta.skillDigest, upgraded.status.bundledSkillDigest);
      assert.equal(meta.cliVersion, upgraded.status.bundledVersion);
      assert.ok(Array.isArray(meta.managedFiles) && meta.managedFiles.includes('SKILL.md'));
    }

    if (platform === 'win32') {
      const winShim = readFileSync(upgraded.status.cli.shimPath, 'utf8');
      assert.match(winShim, /AGENT_HUB_NODE_BIN/);
      assert.match(winShim, /windows-host-v1\\programs/);
    } else {
      // Verify POSIX shim discovers node from ~/.nvm/versions/node/*/bin/node even with stripped PATH!
      const nvmNodeDir = join(homeDir, '.nvm', 'versions', 'node', 'v24.99.0', 'bin');
      mkdirSync(nvmNodeDir, { recursive: true });
      symlinkSync(process.execPath, join(nvmNodeDir, 'node'));
      const out = execFileSync('/bin/sh', [upgraded.status.cli.shimPath, 'version'], {
        cwd: tmpdir(),
        encoding: 'utf8',
        env: {
          HOME: homeDir,
          PATH: '/usr/bin:/bin',
        },
      });
      assert.equal(JSON.parse(out).cliVersion, upgraded.status.bundledVersion);
    }
  });
}
