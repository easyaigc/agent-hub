import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(appRoot, '../..');
const outDir = join(appRoot, 'dist', 'host-runtime');
const stageDir = mkdtempSync(join(tmpdir(), 'agent-hub-host-runtime-stage-'));

try {
  // Ensure host-agent and its workspace deps are compiled cleanly before deploying
  const tscBin = join(repoRoot, 'node_modules/.bin/tsc');
  for (const pkg of [
    'packages/protocol',
    'packages/service-runtime',
    'packages/codex-adapter',
    'packages/notification-runtime',
    'packages/dev-preview',
    'apps/host-agent',
  ]) {
    const tsconfig = join(repoRoot, pkg, 'tsconfig.json');
    if (existsSync(tsconfig)) {
      execFileSync(tscBin, ['-p', tsconfig], { cwd: repoRoot, stdio: 'inherit' });
    }
  }

  // Deploy hoisted production-only @codex-manage/host-agent bundle into temp dir
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@codex-manage/host-agent',
      'deploy',
      '--prod',
      '--legacy',
      '--config.node-linker=hoisted',
      stageDir,
    ],
    { cwd: repoRoot, stdio: 'inherit' },
  );

  // Copy compiled dist/ cleanly (replace hardlinked copies so we never mutate originals)
  const hostAgentDist = join(repoRoot, 'apps/host-agent/dist');
  if (!existsSync(join(hostAgentDist, 'runtime-entry.js'))) {
    throw new Error(`Expected compiled host-agent entry at ${hostAgentDist}/runtime-entry.js`);
  }
  rmSync(join(stageDir, 'dist'), { recursive: true, force: true });
  cpSync(hostAgentDist, join(stageDir, 'dist'), { recursive: true, force: true });

  // Also ensure compiled dist/ for all bundled @codex-manage/* workspace packages are fresh
  for (const [pkgName, relDir] of [
    ['protocol', 'packages/protocol'],
    ['service-runtime', 'packages/service-runtime'],
    ['codex-adapter', 'packages/codex-adapter'],
    ['notification-runtime', 'packages/notification-runtime'],
    ['dev-preview', 'packages/dev-preview'],
  ]) {
    const targetPkgDir = join(stageDir, 'node_modules', '@codex-manage', pkgName);
    const srcDist = join(repoRoot, relDir, 'dist');
    if (existsSync(targetPkgDir) && existsSync(srcDist)) {
      rmSync(join(targetPkgDir, 'dist'), { recursive: true, force: true });
      cpSync(srcDist, join(targetPkgDir, 'dist'), { recursive: true, force: true });
    }
  }

  // Strip TypeScript source directories from deployed bundle to keep .app lean
  rmSync(join(stageDir, 'src'), { recursive: true, force: true });

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(stageDir, outDir, { recursive: true });
  console.log(JSON.stringify({ hostRuntimeBundleDir: outDir, entry: 'dist/runtime-entry.js' }));
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}
