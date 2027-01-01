import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import {
  ensurePeAsInvokerManifest,
  ensurePeLongPathAwareManifest,
  hasPeAuthenticodeSignature,
  peHasAsInvokerManifest,
  readWindowsSigningConfig,
  signWindowsPeFile,
  verifyPeDigestWithOsslSigncode,
} from './windows-token-signing.mjs';

const PE_EXTENSIONS = /\.(?:exe|dll|node|sys|ocx|msi)$/i;

function walkFiles(dir, result = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, result);
    else if (entry.isFile()) result.push(full);
  }
  return result.sort();
}

function unzipArchive(zipPath, destDir) {
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-xf', zipPath, '-C', destDir], { stdio: 'inherit' });
  } else {
    execFileSync('/usr/bin/unzip', ['-q', '-o', zipPath, '-d', destDir], { stdio: 'inherit' });
  }
}

function zipDirectory(sourceDir, outZipPath) {
  rmSync(outZipPath, { force: true });
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-a', '-cf', outZipPath, '-C', sourceDir, '.'], { stdio: 'inherit' });
  } else {
    execFileSync('/usr/bin/zip', ['-qr', outZipPath, '.'], { cwd: sourceDir, stdio: 'inherit' });
  }
}

function resolveSigningLabel(relPath) {
  const lower = basename(relPath).toLowerCase();
  if (lower === 'update.exe' || lower === 'squirrel.exe') return 'Agent Hub Host Manager Updater';
  if (lower === 'agent-hub-win-helper.exe') return 'Agent Hub Windows Native Helper';
  if (lower === 'agent-hub-win-launcher.exe') return 'Agent Hub Windows Host Launcher';
  return 'Agent Hub Host Manager';
}

/**
 * Signs every unsigned PE binary inside a Squirrel Windows Setup.exe (including Update.exe,
 * AgentHubHostManager.exe, AgentHubHostManager_ExecutionStub.exe, squirrel.exe, Electron DLLs,
 * and bundled helpers), updates Squirrel RELEASES SHA-1 + size, rebuilds PE resource DATA/131,
 * and signs the outer Setup.exe.
 */
export function signWindowsSquirrelSetup({ setupExePath, makeDir, cacheDir, env = process.env }) {
  const config = readWindowsSigningConfig(env);
  if (!config) {
    throw new Error(
      'Windows signing credentials not configured (set AGENT_HUB_WIN_* or EASYWORK_WIN_* env vars)',
    );
  }
  const require = createRequire(import.meta.url);
  const { NtExecutable, NtExecutableResource } = require('resedit');

  const workDir = mkdtempSync(join(tmpdir(), 'agent-hub-squirrel-sign-'));
  try {
    const setupBytes = readFileSync(setupExePath);
    const exe = NtExecutable.from(setupBytes, { ignoreCert: true });
    const res = NtExecutableResource.from(exe);
    const dataEntry = res.entries.find((e) => e.type === 'DATA' && e.id === 131);
    if (!dataEntry) {
      throw new Error(`Squirrel Setup.exe missing PE resource DATA/131: ${setupExePath}`);
    }

    const outerZipPath = join(workDir, 'data-131.zip');
    const outerDir = join(workDir, 'data-131');
    writeFileSync(outerZipPath, Buffer.from(dataEntry.bin));
    unzipArchive(outerZipPath, outerDir);

    const signedFiles = [];

    // 1. Ensure asInvoker manifest & sign top-level Update.exe inside DATA/131
    const updateExe = join(outerDir, 'Update.exe');
    if (!existsSync(updateExe)) {
      throw new Error('Squirrel DATA/131 archive missing Update.exe');
    }
    const updateManifest = ensurePeAsInvokerManifest(updateExe);
    if (!peHasAsInvokerManifest(updateExe)) {
      throw new Error('Squirrel DATA/131 Update.exe missing asInvoker execution level manifest');
    }
    if (updateManifest.patched || !hasPeAuthenticodeSignature(updateExe)) {
      signWindowsPeFile(updateExe, {
        config,
        label: resolveSigningLabel('Update.exe'),
        cacheDir,
      });
      signedFiles.push('Update.exe');
    }

    // 2. Unpack full .nupkg, patch longPathAware + asInvoker, sign all unsigned PE binaries, and repack
    const nupkgName = readdirSync(outerDir).find((f) => f.endsWith('-full.nupkg'));
    if (!nupkgName) {
      throw new Error('Squirrel DATA/131 archive missing *-full.nupkg');
    }
    const nupkgPath = join(outerDir, nupkgName);
    const nupkgDir = join(workDir, 'nupkg');
    unzipArchive(nupkgPath, nupkgDir);

    for (const file of walkFiles(nupkgDir)) {
      if (!PE_EXTENSIONS.test(file)) continue;
      const rel = relative(nupkgDir, file).replaceAll('\\', '/');
      const lower = basename(file).toLowerCase();
      let manifestPatched = false;
      if (
        lower === 'agenthubhostmanager.exe' ||
        lower === 'squirrel.exe' ||
        lower === 'update.exe'
      ) {
        manifestPatched = ensurePeAsInvokerManifest(file).patched || manifestPatched;
        if (!peHasAsInvokerManifest(file)) {
          throw new Error(`Packaged PE missing asInvoker manifest: ${rel}`);
        }
      }
      if (lower === 'agenthubhostmanager.exe') {
        manifestPatched = ensurePeLongPathAwareManifest(file).patched || manifestPatched;
      }
      if (manifestPatched || !hasPeAuthenticodeSignature(file)) {
        signWindowsPeFile(file, {
          config,
          label: resolveSigningLabel(rel),
          cacheDir,
        });
        signedFiles.push(`${nupkgName}!${rel}`);
      }
    }

    zipDirectory(nupkgDir, nupkgPath);

    // 3. Recompute Squirrel RELEASES SHA-1 + byte size for the repacked .nupkg
    const nupkgBytes = readFileSync(nupkgPath);
    const nupkgSha1 = createHash('sha1').update(nupkgBytes).digest('hex').toUpperCase();
    const releasesLine = `${nupkgSha1} ${nupkgName} ${nupkgBytes.length}\n`;
    const releasesPath = join(outerDir, 'RELEASES');
    writeFileSync(releasesPath, releasesLine, 'utf8');

    // Keep sibling makeDir artifacts consistent with the signed Setup.exe payload.
    if (makeDir && existsSync(makeDir)) {
      copyFileSync(nupkgPath, join(makeDir, nupkgName));
      writeFileSync(join(makeDir, 'RELEASES'), releasesLine, 'utf8');
    }

    // 4. Repack DATA/131 into Setup.exe and sign outer Setup.exe
    const repackedOuterZip = join(workDir, 'data-131-signed.zip');
    zipDirectory(outerDir, repackedOuterZip);
    const newDataBytes = readFileSync(repackedOuterZip);
    dataEntry.bin = newDataBytes.buffer.slice(
      newDataBytes.byteOffset,
      newDataBytes.byteOffset + newDataBytes.byteLength,
    );
    res.outputResource(exe);
    const rebuiltSetup = Buffer.from(exe.generate());
    writeFileSync(setupExePath, rebuiltSetup);

    ensurePeAsInvokerManifest(setupExePath);
    if (!peHasAsInvokerManifest(setupExePath)) {
      throw new Error(
        `Outer Setup.exe missing asInvoker execution level manifest: ${setupExePath}`,
      );
    }

    signWindowsPeFile(setupExePath, {
      config,
      label: 'Agent Hub Host Manager',
      cacheDir: undefined, // Always freshly sign the final Setup.exe
    });
    signedFiles.push(basename(setupExePath));

    const outerVerify = verifyPeDigestWithOsslSigncode(setupExePath, {
      osslsigncode: config.osslsigncode,
      caFile: config.caFile,
      tsaCaFile: config.tsaCaFile,
    });
    if (!outerVerify.signed || (outerVerify.available && !outerVerify.hashOk)) {
      throw new Error(`Final signed Setup.exe digest verification failed: ${setupExePath}`);
    }

    return {
      setupExePath,
      sizeBytes: statSync(setupExePath).size,
      nupkgName,
      nupkgSha1,
      signedCount: signedFiles.length,
      signedFiles,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [setupExePath, makeDir] = process.argv.slice(2);
  if (!setupExePath) {
    console.error('Usage: node sign-windows-squirrel-setup.mjs <Setup.exe> [makeDir]');
    process.exit(2);
  }
  const cacheDir = resolve(import.meta.dirname, '../.cache/windows-signed');
  console.log(
    JSON.stringify(
      signWindowsSquirrelSetup({
        setupExePath: resolve(setupExePath),
        makeDir: makeDir ? resolve(makeDir) : undefined,
        cacheDir,
      }),
      null,
      2,
    ),
  );
}
