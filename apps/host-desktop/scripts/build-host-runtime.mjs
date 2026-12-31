import { freezeRegularRuntime } from '../../../scripts/windows-host-regular-runtime.mjs';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(appRoot, '../..');
const outDir = join(appRoot, 'dist', 'host-runtime');
const stageDir = mkdtempSync(join(tmpdir(), 'agent-hub-host-runtime-stage-'));

try {
  // Ensure host-agent and its workspace deps are compiled cleanly before deploying
  const tscBin = join(repoRoot, 'node_modules/typescript/bin/tsc');
  for (const pkg of [
    'packages/protocol',
    'packages/service-runtime',
    'packages/notification-runtime',
    'packages/codex-adapter',
    'packages/dev-preview',
    'apps/host-agent',
  ]) {
    const tsconfig = join(repoRoot, pkg, 'tsconfig.json');
    if (existsSync(tsconfig)) {
      execFileSync(process.execPath, [tscBin, '-p', tsconfig], { cwd: repoRoot, stdio: 'inherit' });
    }
  }

  const platform =
    process.argv.find((a) => a.startsWith('--platform='))?.split('=')[1] ?? process.platform;
  const managerVersion = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')).version;
  let runtimeRoot = stageDir;
  let windowsRuntimeSha256;
  if (platform === 'win32') {
    const nodeExe =
      process.platform === 'win32' ? process.execPath : process.env.HOST_DESKTOP_WINDOWS_NODE;
    if (!nodeExe) {
      throw new Error(
        'Windows 发布需要原生 Windows Node 24 x64 或 HOST_DESKTOP_WINDOWS_NODE 指向同版本 node.exe',
      );
    }
    const nativeHelpersDir = join(appRoot, 'dist', 'windows-native');
    const frozen = freezeRegularRuntime(
      repoRoot,
      realpathSync(nodeExe),
      realpathSync(stageDir),
      managerVersion,
      existsSync(nativeHelpersDir) ? realpathSync(nativeHelpersDir) : undefined,
    );
    windowsRuntimeSha256 = frozen.sha256;
    runtimeRoot = frozen.target;
  } else {
    // Deploy hoisted production-only @codex-manage/host-agent bundle into temp dir
    const deployEnv = {
      ...process.env,
      pnpm_config_pm_on_fail: process.env.pnpm_config_pm_on_fail ?? 'ignore',
      NPM_CONFIG_PM_ON_FAIL: process.env.NPM_CONFIG_PM_ON_FAIL ?? 'ignore',
    };
    const deployArgs = [
      '--filter',
      '@codex-manage/host-agent',
      'deploy',
      '--prod',
      '--legacy',
      '--config.node-linker=hoisted',
      stageDir,
    ];
    const npmExecPath = process.env.npm_execpath;
    if (npmExecPath && /\.(?:[cm]?js)$/i.test(npmExecPath) && existsSync(npmExecPath)) {
      execFileSync(process.execPath, [npmExecPath, ...deployArgs], {
        cwd: repoRoot,
        stdio: 'inherit',
        env: deployEnv,
      });
    } else if (process.platform === 'win32') {
      execFileSync('pnpm.cmd', deployArgs, {
        cwd: repoRoot,
        stdio: 'inherit',
        shell: true,
        env: deployEnv,
      });
    } else {
      execFileSync('pnpm', deployArgs, { cwd: repoRoot, stdio: 'inherit', env: deployEnv });
    }

    // Copy compiled dist/ cleanly (replace hardlinked copies so we never mutate originals)
    const hostAgentDist = join(repoRoot, 'apps/host-agent/dist');
    if (!existsSync(join(hostAgentDist, 'runtime-entry.js'))) {
      throw new Error(`Expected compiled host-agent entry at ${hostAgentDist}/runtime-entry.js`);
    }
    rmSync(join(stageDir, 'dist'), { recursive: true, force: true });
    cpSync(hostAgentDist, join(stageDir, 'dist'), { recursive: true, force: true });

    // Ensure compiled dist/ and runtime asset dirs (windows/, resources/, schemas/) for all bundled workspace packages are fresh
    for (const [pkgName, relDir] of [
      ['protocol', 'packages/protocol'],
      ['service-runtime', 'packages/service-runtime'],
      ['codex-adapter', 'packages/codex-adapter'],
      ['notification-runtime', 'packages/notification-runtime'],
      ['dev-preview', 'packages/dev-preview'],
    ]) {
      const targetPkgDir = join(stageDir, 'node_modules', '@codex-manage', pkgName);
      if (!existsSync(targetPkgDir)) continue;
      for (const sub of ['dist', 'resources', 'windows', 'schemas']) {
        const srcSub = join(repoRoot, relDir, sub);
        if (existsSync(srcSub)) {
          const dstSub = join(targetPkgDir, sub);
          rmSync(dstSub, { recursive: true, force: true });
          cpSync(srcSub, dstSub, { recursive: true, force: true });
        }
      }
    }

    for (const helper of ['desktop-trace-retire.py', 'desktop-completion-notify-observer.py']) {
      cpSync(
        join(repoRoot, 'scripts', helper),
        join(stageDir, 'node_modules/@codex-manage/codex-adapter/resources', helper),
      );
    }

    // Strip TypeScript source and bin symlinks from deployed bundle
    rmSync(join(stageDir, 'src'), { recursive: true, force: true });
    rmSync(join(stageDir, 'node_modules', '.bin'), { recursive: true, force: true });

    // Use the same paths as the shared desktop launcher and suggestion producer.
    const hostDir = join(stageDir, 'apps/host-agent');
    mkdirSync(hostDir, { recursive: true });
    writeFileSync(
      join(hostDir, 'package.json'),
      JSON.stringify({ name: '@codex-manage/host-agent', version: managerVersion, type: 'module' }),
    );
    writeFileSync(join(stageDir, 'dist/manager-version.json'), JSON.stringify({ managerVersion }));
    renameSync(join(stageDir, 'dist'), join(hostDir, 'dist'));
    for (const name of ['codex-adapter', 'protocol', 'service-runtime']) {
      cpSync(join(stageDir, 'node_modules/@codex-manage', name), join(stageDir, 'packages', name), {
        recursive: true,
      });
    }
    mkdirSync(join(stageDir, 'scripts'), { recursive: true });
    for (const name of [
      'runtime-upgrade',
      'shared-environment',
      'native-suggestions-environment',
      'native-suggestions-runtime',
      'native-trace-policy',
      'suggestion-trace-environment',
      'manager-sync',
    ]) {
      const file = 'desktop-' + name + '.mjs';
      cpSync(join(repoRoot, 'scripts', file), join(stageDir, 'scripts', file));
    }
  }
  const entry = 'apps/host-agent/dist/runtime-entry.js';
  const files = ['apps/host-agent/dist/runtime-server.js', 'scripts/desktop-manager-sync.mjs'];
  for (const file of [
    entry,
    ...files,
    'apps/host-agent/dist/antigravity/sidecar-entry.js',
    'apps/host-agent/dist/antigravity/hook-entry.js',
  ]) {
    if (!existsSync(join(runtimeRoot, file))) throw new Error('Missing Host program: ' + file);
  }
  for (const file of files) {
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'await import(' + JSON.stringify(pathToFileURL(join(runtimeRoot, file)).href) + ')',
      ],
      { cwd: runtimeRoot, stdio: 'inherit' },
    );
  }

  // Package as a single clean tar.gz inside dist/host-runtime/ so macOS codesign / notarization
  // only seals one immutable data archive with zero nested node_modules symlinks or +x scripts.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const archivePath = join(outDir, 'host-runtime.tar.gz');
  execFileSync(
    process.platform === 'win32' ? 'tar.exe' : '/usr/bin/tar',
    ['-czf', archivePath, '-C', runtimeRoot, '.'],
    { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } },
  );

  const { managedProgramDigest } =
    await import('../../../packages/service-runtime/dist/managed-program.js');
  const programSha256 = await managedProgramDigest(runtimeRoot);
  const archiveBytes = readFileSync(archivePath);
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
  writeFileSync(
    join(outDir, 'manifest.json'),
    JSON.stringify(
      {
        schemaVersion: 2,
        programSha256,
        managerVersion,
        platform,
        windowsRuntimeSha256,
        archive: 'host-runtime.tar.gz',
        entry,
        sizeBytes: archiveBytes.length,
        sha256,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  console.log(
    JSON.stringify({
      hostRuntimeArchive: archivePath,
      sizeBytes: archiveBytes.length,
      sha256: sha256.slice(0, 16),
    }),
  );
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}
