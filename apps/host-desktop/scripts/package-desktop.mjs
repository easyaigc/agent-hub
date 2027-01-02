import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function readArgValue(prefix) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function runPnpm(args, options) {
  const env = {
    ...process.env,
    pnpm_config_pm_on_fail: process.env.pnpm_config_pm_on_fail ?? 'ignore',
    NPM_CONFIG_PM_ON_FAIL: process.env.NPM_CONFIG_PM_ON_FAIL ?? 'ignore',
    ...(options?.env ?? {}),
  };
  const mergedOptions = { ...options, env };
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && /\.(?:[cm]?js)$/i.test(npmExecPath) && existsSync(npmExecPath)) {
    return execFileSync(process.execPath, [npmExecPath, ...args], mergedOptions);
  }
  if (process.platform === 'win32') {
    return execFileSync('pnpm.cmd', args, { ...mergedOptions, shell: true });
  }
  return execFileSync('pnpm', args, mergedOptions);
}

function runElectronForge(appRootDir, args, options) {
  const forgeJs = join(appRootDir, 'node_modules/@electron-forge/cli/dist/electron-forge.js');
  if (existsSync(forgeJs)) {
    return execFileSync(process.execPath, [forgeJs, ...args], options);
  }
  if (process.platform === 'win32') {
    const forgeCmd = join(appRootDir, 'node_modules/.bin/electron-forge.cmd');
    return execFileSync(forgeCmd, args, { ...options, shell: true });
  }
  return execFileSync(join(appRootDir, 'node_modules/.bin/electron-forge'), args, options);
}

const appRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(appRoot, '../..');
const outDir = join(appRoot, 'out');
const stageDir = mkdtempSync(join(tmpdir(), 'agent-hub-host-desktop-stage-'));
const mode = process.argv.includes('--make') ? 'make' : 'package';
const targetPlatform = readArgValue('--platform=') || process.platform;
const targetArch = readArgValue('--arch=') || process.arch;
const produceZip = process.argv.includes('--zip');
const signingIdentity =
  targetPlatform === 'darwin' ? process.env.MACOS_CODESIGN_IDENTITY : undefined;
const bundleFolderName = `Agent Hub Host Manager-${targetPlatform}-${targetArch}`;

try {
  // 0. Build standalone zero-dependency agent-hub CLI + companion SKILL bundle
  execFileSync(process.execPath, [join(appRoot, 'scripts/build-companion-cli.mjs')], {
    cwd: appRoot,
    stdio: 'inherit',
  });

  // 0a. Build & pre-sign Rust Windows native helpers when targeting win32
  if (targetPlatform === 'win32') {
    execFileSync(process.execPath, [join(appRoot, 'scripts/stage-windows-native-helper.mjs')], {
      cwd: appRoot,
      stdio: 'inherit',
    });
  }

  // 0b. Build standalone @codex-manage/host-agent runtime bundle for blank-state desktop install
  execFileSync(
    process.execPath,
    [join(appRoot, 'scripts/build-host-runtime.mjs'), `--platform=${targetPlatform}`],
    {
      cwd: appRoot,
      stdio: 'inherit',
    },
  );

  // 1. Compile all macOS native helpers only when targeting darwin on macOS
  const macosNativeBinaries = [
    'nw-bonjour-browser',
    'vault-autofill-helper',
    'agent-hub-vault-nm-proxy',
  ];
  if (process.platform === 'darwin' && targetPlatform === 'darwin') {
    const nativeOutDir = join(appRoot, 'dist/native');
    mkdirSync(nativeOutDir, { recursive: true });
    const nwSwiftSrc = join(appRoot, 'native/macos/nw-bonjour-browser.swift');
    if (existsSync(nwSwiftSrc)) {
      execFileSync('swiftc', ['-O', nwSwiftSrc, '-o', join(nativeOutDir, 'nw-bonjour-browser')], {
        stdio: 'inherit',
      });
    }
    const vaultAutofillSrc = join(appRoot, 'native/macos/vault-autofill-helper.m');
    if (existsSync(vaultAutofillSrc)) {
      execFileSync(
        'clang',
        [
          '-O2',
          '-fobjc-arc',
          '-framework',
          'AppKit',
          '-framework',
          'ApplicationServices',
          '-framework',
          'Carbon',
          vaultAutofillSrc,
          '-o',
          join(nativeOutDir, 'vault-autofill-helper'),
        ],
        { stdio: 'inherit' },
      );
    }
    const nmProxySrc = join(appRoot, 'native/macos/agent-hub-vault-nm-proxy.c');
    if (existsSync(nmProxySrc)) {
      execFileSync(
        'clang',
        ['-O2', nmProxySrc, '-o', join(nativeOutDir, 'agent-hub-vault-nm-proxy')],
        { stdio: 'inherit' },
      );
    }
  }

  // 2. Stage clean production bundle in temp dir outside pnpm workspace
  mkdirSync(outDir, { recursive: true });
  runPnpm(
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
  const vaultExtSrc = join(repoRoot, 'apps/vault-browser-extension');
  if (existsSync(vaultExtSrc)) {
    cpSync(vaultExtSrc, join(stageDir, 'dist/vault-browser-extension'), { recursive: true });
  }
  // Never bundle macOS Mach-O native helper into non-darwin targets, nor Windows PE helpers into non-win32 targets
  if (targetPlatform !== 'darwin') {
    rmSync(join(stageDir, 'dist/native'), { recursive: true, force: true });
  }
  if (targetPlatform !== 'win32') {
    rmSync(join(stageDir, 'dist/windows-native'), { recursive: true, force: true });
  }
  cpSync(join(appRoot, 'dist-preload'), join(stageDir, 'dist-preload'), { recursive: true });
  if (existsSync(join(appRoot, 'build'))) {
    cpSync(join(appRoot, 'build'), join(stageDir, 'build'), { recursive: true });
  }
  cpSync(join(appRoot, 'forge.config.mjs'), join(stageDir, 'forge.config.mjs'));

  // Enforce that embedded companion CLI + SKILL and standalone Host runtime are staged completely.
  for (const requiredStagedRel of [
    'dist/companion/manifest.json',
    'dist/companion/cli/agent-hub.mjs',
    'dist/companion/skills/agent-hub/SKILL.md',
    'dist/companion/skills/agent-hub/agents/openai.yaml',
    'dist/companion/skills/agent-hub/references/cli-reference.md',
    'dist/companion/skills/agent-hub/references/setup-and-grants.md',
    'dist/companion/coordination/SKILL.md',
    'dist/host-runtime/manifest.json',
    'dist/host-runtime/host-runtime.tar.gz',
  ]) {
    const stagedAssetPath = join(stageDir, requiredStagedRel);
    if (!existsSync(stagedAssetPath)) {
      throw new Error(`Required embedded desktop asset missing from stage: ${requiredStagedRel}`);
    }
  }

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

  // Pre-sign all native macOS helpers before Forge bundles them into Resources
  if (process.platform === 'darwin' && targetPlatform === 'darwin' && signingIdentity) {
    for (const binName of macosNativeBinaries) {
      const stagedHelper = join(stageDir, 'dist/native', binName);
      if (!existsSync(stagedHelper)) continue;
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

  const forgeArgs = [mode, `--platform=${targetPlatform}`, `--arch=${targetArch}`];
  runElectronForge(appRoot, forgeArgs, {
    cwd: stageDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_PATH: join(appRoot, 'node_modules'),
      npm_config_node_linker: 'hoisted',
      pnpm_config_node_linker: 'hoisted',
      npm_config_user_agent:
        process.env.npm_config_user_agent || `pnpm/11.19.0 npm/? node/${process.version}`,
    },
  });

  // Move final artifacts from stage/out to app out/ and clean stage
  const stageOut = join(stageDir, 'out');
  if (existsSync(stageOut)) {
    for (const name of ['make', bundleFolderName]) {
      const src = join(stageOut, name);
      const dst = join(outDir, name);
      if (existsSync(src)) {
        rmSync(dst, { recursive: true, force: true });
        cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
      }
    }
  }

  // Verify the packaged app bundle actually embeds the freshly built companion CLI + SKILL manifest.
  const packagedBundleDir = join(outDir, bundleFolderName);
  if (existsSync(packagedBundleDir)) {
    const expectedManifest = JSON.parse(
      readFileSync(join(appRoot, 'dist/companion/manifest.json'), 'utf8'),
    );
    const packagedCompanionDir =
      targetPlatform === 'darwin'
        ? join(packagedBundleDir, 'Agent Hub Host Manager.app/Contents/Resources/companion')
        : join(packagedBundleDir, 'resources/companion');
    const packagedManifestPath = join(packagedCompanionDir, 'manifest.json');
    if (
      !existsSync(packagedManifestPath) ||
      !existsSync(join(packagedCompanionDir, 'cli/agent-hub.mjs')) ||
      !existsSync(join(packagedCompanionDir, 'skills/agent-hub/SKILL.md')) ||
      !existsSync(join(packagedCompanionDir, 'skills/agent-hub/references/cli-reference.md'))
    ) {
      throw new Error(
        `Packaged desktop bundle is missing embedded companion CLI/SKILL resources at ${packagedCompanionDir}`,
      );
    }
    const packagedManifest = JSON.parse(readFileSync(packagedManifestPath, 'utf8'));
    if (
      packagedManifest.cliSha256 !== expectedManifest.cliSha256 ||
      packagedManifest.skillDigest !== expectedManifest.skillDigest ||
      packagedManifest.cliVersion !== expectedManifest.cliVersion
    ) {
      throw new Error(
        `Packaged companion manifest mismatch: expected v${expectedManifest.cliVersion} (${expectedManifest.cliSha256}/${expectedManifest.skillDigest}), got v${packagedManifest.cliVersion} (${packagedManifest.cliSha256}/${packagedManifest.skillDigest})`,
      );
    }
  }

  if (produceZip && existsSync(join(outDir, bundleFolderName))) {
    const zipName = `Agent-Hub-Host-Manager-${rootPkg.version}-${targetPlatform}-${targetArch}.zip`;
    const zipPath = join(outDir, zipName);
    rmSync(zipPath, { force: true });
    if (process.platform === 'darwin' && targetPlatform === 'darwin') {
      execFileSync('/usr/bin/ditto', [
        '-c',
        '-k',
        '--sequesterRsrc',
        '--keepParent',
        join(outDir, bundleFolderName, 'Agent Hub Host Manager.app'),
        zipPath,
      ]);
    } else {
      execFileSync('/usr/bin/zip', ['-qr', zipPath, bundleFolderName], { cwd: outDir });
    }
    const buf = readFileSync(zipPath);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    console.log(
      JSON.stringify({
        zipPath,
        sizeBytes: statSync(zipPath).size,
        sha256,
        targetPlatform,
        targetArch,
      }),
    );
  }
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

if (process.platform === 'darwin' && targetPlatform === 'darwin' && signingIdentity) {
  const appPath = join(outDir, bundleFolderName, 'Agent Hub Host Manager.app');
  if (existsSync(appPath)) {
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
      stdio: 'inherit',
    });
  }
}

if (targetPlatform === 'win32' && mode === 'make') {
  const { readWindowsSigningConfig } = await import('./windows-token-signing.mjs');
  const { signWindowsSquirrelSetup } = await import('./sign-windows-squirrel-setup.mjs');
  const { verifyWindowsSetupInnerSignatures } =
    await import('../../../scripts/verify-windows-setup-signatures.mjs');
  const squirrelDir = join(outDir, 'make', 'squirrel.windows', targetArch);
  const rootPkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
  const setupExe = join(squirrelDir, `Agent Hub Host Manager-${rootPkg.version} Setup.exe`);
  if (existsSync(setupExe)) {
    const winSignConfig = readWindowsSigningConfig(process.env);
    if (winSignConfig) {
      const signResult = signWindowsSquirrelSetup({
        setupExePath: setupExe,
        makeDir: squirrelDir,
        cacheDir: join(appRoot, '.cache', 'windows-signed'),
      });
      console.log(JSON.stringify({ windowsSignedSetup: signResult }, null, 2));
      const verifyReport = verifyWindowsSetupInnerSignatures(setupExe);
      if (!verifyReport.ok) {
        throw new Error(
          `Windows Setup.exe inner signature verification failed: unsigned=${JSON.stringify(verifyReport.unsigned)}, invalidDigest=${JSON.stringify(verifyReport.invalidDigest)}, longPathAwareOk=${verifyReport.longPathAwareOk}`,
        );
      }
      console.log(
        JSON.stringify({
          windowsInnerSignaturesVerified: true,
          totalPeFiles: verifyReport.totalPeFiles,
          longPathAwareOk: verifyReport.longPathAwareOk,
        }),
      );
    } else if (process.argv.includes('--require-win-sign')) {
      throw new Error('Windows signing credentials are required when --require-win-sign is set');
    }
  }
}
