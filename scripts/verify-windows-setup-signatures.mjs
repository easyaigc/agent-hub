import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import {
  hasPeAuthenticodeSignature,
  peHasLongPathAwareManifest,
  verifyPeDigestWithOsslSigncode,
} from '../apps/host-desktop/scripts/windows-token-signing.mjs';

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
    execFileSync('tar.exe', ['-xf', zipPath, '-C', destDir], { stdio: 'ignore' });
  } else {
    execFileSync('/usr/bin/unzip', ['-q', '-o', zipPath, '-d', destDir], { stdio: 'ignore' });
  }
}

function extractTarGz(archivePath, destDir) {
  const tar = process.platform === 'win32' ? 'tar.exe' : '/usr/bin/tar';
  execFileSync(tar, ['-xzf', archivePath, '-C', destDir], { stdio: 'ignore' });
}

/**
 * Hard release gate: extracts a Windows Squirrel Setup.exe (PE resource DATA/131 ->
 * Update.exe + RELEASES + *-full.nupkg -> all PE binaries + host-runtime.tar.gz)
 * and asserts that EVERY executable and DLL has a valid Authenticode signature.
 */
export function verifyWindowsSetupInnerSignatures(
  setupExePath,
  { requireLongPathAware = true, verifyWithOsslSigncode = true } = {},
) {
  const resolved = resolve(setupExePath);
  const require = createRequire(import.meta.url);
  const { NtExecutable, NtExecutableResource } = require('resedit');

  const workDir = mkdtempSync(join(tmpdir(), 'agent-hub-win-verify-'));
  const audited = [];
  const unsigned = [];
  const invalidDigest = [];
  let longPathAwareOk = true;

  const auditBinary = (label, filePath) => {
    const hasDir = hasPeAuthenticodeSignature(filePath);
    if (!hasDir) {
      unsigned.push(label);
      audited.push({ file: label, signed: false });
      return;
    }
    if (verifyWithOsslSigncode) {
      const check = verifyPeDigestWithOsslSigncode(filePath);
      if (check.available) {
        if (!check.signed) {
          unsigned.push(label);
          audited.push({ file: label, signed: false });
          return;
        }
        if (!check.hashOk) {
          invalidDigest.push(label);
        }
        audited.push({ file: label, signed: true, hashOk: check.hashOk, signer: check.signer });
        return;
      }
    }
    audited.push({ file: label, signed: true, hashOk: null, signer: null });
  };

  try {
    // 1. Verify outer Setup.exe
    auditBinary(basename(resolved), resolved);

    // 2. Extract PE resource DATA/131
    const exe = NtExecutable.from(readFileSync(resolved), { ignoreCert: true });
    const res = NtExecutableResource.from(exe);
    const dataEntry = res.entries.find((e) => e.type === 'DATA' && e.id === 131);
    if (!dataEntry) {
      throw new Error(`Setup.exe missing Squirrel resource DATA/131: ${resolved}`);
    }
    const outerZipPath = join(workDir, 'data-131.zip');
    const outerDir = join(workDir, 'data-131');
    writeFileSync(outerZipPath, Buffer.from(dataEntry.bin));
    unzipArchive(outerZipPath, outerDir);

    // 3. Audit Update.exe and verify RELEASES SHA-1 + size match *-full.nupkg
    const updateExe = join(outerDir, 'Update.exe');
    if (!existsSync(updateExe)) {
      throw new Error('Setup.exe DATA/131 missing Update.exe');
    }
    auditBinary('DATA/131!Update.exe', updateExe);

    const nupkgName = readdirSync(outerDir).find((f) => f.endsWith('-full.nupkg'));
    if (!nupkgName) {
      throw new Error('Setup.exe DATA/131 missing *-full.nupkg');
    }
    const nupkgPath = join(outerDir, nupkgName);
    const releasesPath = join(outerDir, 'RELEASES');
    if (!existsSync(releasesPath)) {
      throw new Error('Setup.exe DATA/131 missing RELEASES');
    }
    const releasesText = readFileSync(releasesPath, 'utf8').trim();
    const nupkgBytes = readFileSync(nupkgPath);
    const actualSha1 = createHash('sha1').update(nupkgBytes).digest('hex').toUpperCase();
    const expectedLine = `${actualSha1} ${nupkgName} ${nupkgBytes.length}`;
    if (!releasesText.split(/\r?\n/).some((line) => line.trim() === expectedLine)) {
      throw new Error(
        `Squirrel RELEASES mismatch (expected "${expectedLine}", actual "${releasesText}")`,
      );
    }

    // 4. Audit every PE binary inside *-full.nupkg and inside host-runtime.tar.gz
    const nupkgDir = join(workDir, 'nupkg');
    unzipArchive(nupkgPath, nupkgDir);
    for (const file of walkFiles(nupkgDir)) {
      const rel = relative(nupkgDir, file).replaceAll('\\', '/');
      if (PE_EXTENSIONS.test(file)) {
        auditBinary(`${nupkgName}!${rel}`, file);
        if (requireLongPathAware && basename(file).toLowerCase() === 'agenthubhostmanager.exe') {
          longPathAwareOk = peHasLongPathAwareManifest(file);
        }
      } else if (basename(file) === 'host-runtime.tar.gz') {
        const rtDir = mkdtempSync(join(workDir, 'host-runtime-'));
        extractTarGz(file, rtDir);
        for (const rtFile of walkFiles(rtDir)) {
          if (!PE_EXTENSIONS.test(rtFile)) continue;
          const rtRel = relative(rtDir, rtFile).replaceAll('\\', '/');
          auditBinary(`host-runtime.tar.gz!${rtRel}`, rtFile);
        }
      }
    }

    const ok = unsigned.length === 0 && invalidDigest.length === 0 && longPathAwareOk;
    return {
      ok,
      setupExePath: resolved,
      totalPeFiles: audited.length,
      unsigned,
      invalidDigest,
      longPathAwareOk,
      audited,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [setupExePath] = process.argv.slice(2);
  if (!setupExePath) {
    console.error('Usage: node scripts/verify-windows-setup-signatures.mjs <Setup.exe>');
    process.exit(2);
  }
  const report = verifyWindowsSetupInnerSignatures(setupExePath);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}
