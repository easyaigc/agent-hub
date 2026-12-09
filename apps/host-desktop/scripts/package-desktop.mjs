import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(appRoot, '../..');
const outDir = join(appRoot, 'out');
const stageDir = mkdtempSync(join(tmpdir(), 'agent-hub-host-desktop-stage-'));
const mode = process.argv.includes('--make') ? 'make' : 'package';
const signingIdentity = process.env.MACOS_CODESIGN_IDENTITY;

try {
  // 0. Build standalone zero-dependency agent-hub CLI + companion SKILL bundle
  execFileSync(process.execPath, [join(appRoot, 'scripts/build-companion-cli.mjs')], {
    cwd: appRoot,
    stdio: 'inherit',
  });

  // 0b. Build standalone @codex-manage/host-agent runtime bundle for blank-state desktop install
  execFileSync(process.execPath, [join(appRoot, 'scripts/build-host-runtime.mjs')], {
    cwd: appRoot,
    stdio: 'inherit',
  });

  // 1. Compile macOS native NWBrowser helper if on darwin
  if (process.platform === 'darwin') {
    const nativeOutDir = join(appRoot, 'dist/native');
    const swiftSrc = join(appRoot, 'native/macos/nw-bonjour-browser.swift');
    const swiftBin = join(nativeOutDir, 'nw-bonjour-browser');
    mkdirSync(nativeOutDir, { recursive: true });
    execFileSync('swiftc', ['-O', swiftSrc, '-o', swiftBin], { stdio: 'inherit' });
  }

  // 2. Stage clean production bundle in temp dir outside pnpm workspace
  mkdirSync(outDir, { recursive: true });
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@codex-manage/host-desktop',
      'deploy',
      '--prod',
      '--legacy',
      '--config.node-linker=hoisted',
      stageDir,
    ],
    { cwd: repoRoot, stdio: 'inherit' },
  );

  // Copy built assets, entitlements, and Forge config into clean stage
  cpSync(join(appRoot, 'dist'), join(stageDir, 'dist'), { recursive: true });
  cpSync(join(appRoot, 'dist-preload'), join(stageDir, 'dist-preload'), { recursive: true });
  if (existsSync(join(appRoot, 'build'))) {
    cpSync(join(appRoot, 'build'), join(stageDir, 'build'), { recursive: true });
  }
  cpSync(join(appRoot, 'forge.config.mjs'), join(stageDir, 'forge.config.mjs'));

  // Keep stage isolated from workspace root pnpm config so Forge sees a clean hoisted prod package
  writeFileSync(join(stageDir, '.npmrc'), 'node-linker=hoisted\n');

  // Patch staged package.json so Forge finds exact Electron version in devDependencies
  const rootPkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
  const electronPkg = JSON.parse(
    readFileSync(join(appRoot, 'node_modules/electron/package.json'), 'utf8'),
  );
  const stagedPkg = JSON.parse(readFileSync(join(stageDir, 'package.json'), 'utf8'));
  stagedPkg.devDependencies = {
    ...(stagedPkg.devDependencies ?? {}),
    electron: electronPkg.version,
  };
  stagedPkg.productName = rootPkg.productName;
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(stagedPkg, null, 2) + '\n');

  // Link Forge & Electron binary paths from workspace node_modules
  const forgeBin = join(appRoot, 'node_modules/.bin/electron-forge');

  // Pre-sign native Swift helper before Forge bundles it into Resources
  if (process.platform === 'darwin' && signingIdentity) {
    const stagedHelper = join(stageDir, 'dist/native/nw-bonjour-browser');
    if (existsSync(stagedHelper)) {
      execFileSync(
        'codesign',
        [
          '--force',
          '--options',
          'runtime',
          '--timestamp',
          ...(process.env.CSC_KEYCHAIN ? ['--keychain', process.env.CSC_KEYCHAIN] : []),
          '--sign',
          signingIdentity,
          stagedHelper,
        ],
        { stdio: 'inherit' },
      );
    }
  }

  execFileSync(forgeBin, [mode], {
    cwd: stageDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_PATH: join(appRoot, 'node_modules'),
      npm_config_node_linker: 'hoisted',
      pnpm_config_node_linker: 'hoisted',
    },
  });

  // Move final artifacts from stage/out to app out/ and clean stage
  const stageOut = join(stageDir, 'out');
  if (existsSync(stageOut)) {
    for (const name of ['make', `Agent Hub Host Manager-${process.platform}-${process.arch}`]) {
      const src = join(stageOut, name);
      const dst = join(outDir, name);
      if (existsSync(src)) {
        rmSync(dst, { recursive: true, force: true });
        cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
      }
    }
  }
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

if (process.platform === 'darwin' && signingIdentity) {
  const appPath = join(
    outDir,
    `Agent Hub Host Manager-darwin-${process.arch}`,
    'Agent Hub Host Manager.app',
  );
  if (existsSync(appPath)) {
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
      stdio: 'inherit',
    });
  }
}
