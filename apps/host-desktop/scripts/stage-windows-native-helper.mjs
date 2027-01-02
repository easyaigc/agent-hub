import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ensurePeLongPathAwareManifest,
  readWindowsSigningConfig,
  sha256File,
  signWindowsPeFile,
} from './windows-token-signing.mjs';

const appRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(appRoot, '../..');
const crateDir = join(repoRoot, 'packages/windows-native-helper');
const outDir = join(appRoot, 'dist/windows-native');
const signCacheDir = join(appRoot, '.cache/windows-signed');

const BINARIES = [
  ['agent-hub-win-helper.exe', 'Agent Hub Windows Native Helper'],
  ['agent-hub-win-launcher.exe', 'Agent Hub Windows Host Launcher'],
  ['agent-hub-vault-nm-proxy.exe', 'Agent Hub Vault Native Messaging Proxy'],
];

function resolveRustupTool(name) {
  const res = spawnSync('rustup', ['which', name], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return name;
}

export function stageWindowsNativeHelpers({ signIfConfigured = true } = {}) {
  const cargoBin = resolveRustupTool('cargo');
  const rustcBin = resolveRustupTool('rustc');
  const cargoBinDir = join(homedir(), '.cargo', 'bin');
  const env = {
    ...process.env,
    CARGO: cargoBin,
    RUSTC: rustcBin,
    XWIN_ACCEPT_LICENSE: process.env.XWIN_ACCEPT_LICENSE ?? '1',
    PATH: [cargoBinDir, '/opt/homebrew/bin', process.env.PATH ?? ''].filter(Boolean).join(':'),
  };

  let targetBinaryDir;
  if (process.platform === 'win32') {
    execFileSync(cargoBin, ['build', '--offline', '--release'], {
      cwd: crateDir,
      env,
      stdio: 'inherit',
    });
    targetBinaryDir = join(crateDir, 'target', 'release');
  } else {
    execFileSync(
      cargoBin,
      [
        'xwin',
        'build',
        '--offline',
        '--release',
        '--target',
        'x86_64-pc-windows-msvc',
        '--xwin-version',
        process.env.AGENT_HUB_XWIN_VERSION || '16',
      ],
      {
        cwd: crateDir,
        env,
        stdio: 'inherit',
      },
    );
    targetBinaryDir = join(crateDir, 'target', 'x86_64-pc-windows-msvc', 'release');
  }

  mkdirSync(outDir, { recursive: true });
  const signingConfig = signIfConfigured ? readWindowsSigningConfig(process.env) : null;
  const staged = [];
  for (const [name, label] of BINARIES) {
    const src = join(targetBinaryDir, name);
    if (!existsSync(src) || !statSync(src).isFile()) {
      throw new Error(`Missing compiled Windows native helper: ${src}`);
    }
    const dst = join(outDir, name);
    copyFileSync(src, dst);
    ensurePeLongPathAwareManifest(dst);
    let signed = false;
    if (signingConfig) {
      signWindowsPeFile(dst, {
        config: signingConfig,
        label,
        cacheDir: signCacheDir,
      });
      signed = true;
    }
    staged.push({
      name,
      path: dst,
      sizeBytes: statSync(dst).size,
      sha256: sha256File(dst),
      signed,
    });
  }
  return { outDir, staged };
}

if (import.meta.main) {
  const result = stageWindowsNativeHelpers();
  console.log(JSON.stringify(result, null, 2));
}
