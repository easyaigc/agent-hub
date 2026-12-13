import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, resolve } from 'node:path';

const run = promisify(execFile);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Compare actual installed bytes, preserving app data and avoiding repeated OEM install prompts. */
export async function installAndroidApkIfNeeded({
  adb,
  serial,
  packageName,
  apk,
  allowPhysical = false,
}) {
  assert(
    serial && (serial.startsWith('emulator-') || allowPhysical),
    'Physical installation requires an explicitly selected authorized device',
  );
  assert(
    [
      'com.easyai.agenthub.android.debug',
      'com.easyai.agenthub.android.debug.test',
      'com.easyai.agenthub.android.acceptance',
      'com.easyai.agenthub.android.acceptance.test',
      'com.easyai.agenthub.android.acceptance.documents',
      'com.easyai.agenthub.android.acceptance.documents.test',
      'com.easyai.agenthub.android.acceptance.photos',
      'com.easyai.agenthub.android.acceptance.photos.test',
      'com.easyai.agenthub.android.acceptance.cameras',
      'com.easyai.agenthub.android.acceptance.cameras.test',
      'com.easyai.agenthub.android.acceptance.coldexaminer',
    ].includes(packageName),
  );
  // The selected package must describe the actual APK before any install can
  // replace data. Prefer Build Tools 37.0.0, falling back to the highest installed build-tools aapt.
  const aaptBin = process.platform === 'win32' ? 'aapt.exe' : 'aapt';
  const buildToolsRoot = resolve(dirname(adb), '../build-tools');
  const preferredAapt = resolve(buildToolsRoot, '37.0.0', aaptBin);
  const aapt = existsSync(preferredAapt)
    ? preferredAapt
    : (readdirSync(buildToolsRoot)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((v) => resolve(buildToolsRoot, v, aaptBin))
        .find((candidate) => existsSync(candidate)) ?? preferredAapt);
  const metadata = await run(aapt, ['dump', 'badging', apk], {
    timeout: 30_000,
    encoding: 'utf8',
  });
  assert.equal(
    metadata.stdout.match(/^package: name='([^']+)'/m)?.[1],
    packageName,
    'Embedded APK package must match the explicitly selected install identity',
  );
  const call = async (...args) =>
    run(adb, ['-s', serial, ...args], {
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'buffer',
    });
  const state = (await call('get-state')).stdout.toString().trim();
  assert.equal(state, 'device');
  const expected = sha(await readFile(apk));
  const installed = async () => {
    let result;
    try {
      result = await call('shell', 'pm', 'path', packageName);
    } catch (error) {
      if (error.code === 1 && !error.stdout?.length && !error.stderr?.length) return null;
      throw error;
    }
    const paths = result.stdout.toString().trim().split('\n').filter(Boolean);
    if (paths.length === 0) return null;
    assert.equal(paths.length, 1, 'This full-APK examiner does not replace split installations');
    assert(paths[0].startsWith('package:/data/app/') && paths[0].endsWith('/base.apk'));
    // The installed APK can exceed execFile's output limit. Hash the original
    // bytes incrementally and never treat a failed read as an installation mismatch.
    const remotePath = paths[0].slice('package:'.length);
    assert.match(remotePath, /^\/data\/app\/[a-zA-Z0-9._~+=/-]+\/base\.apk$/);
    return new Promise((resolveHash, reject) => {
      const hash = createHash('sha256');
      const child = spawn(adb, ['-s', serial, 'shell', '-T', 'cat', remotePath], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 60_000,
      });
      child.stdout.on('data', (chunk) => hash.update(chunk));
      child.stdout.on('error', reject);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (code !== 0 || signal) reject(new Error('Cannot read installed Android APK'));
        else resolveHash(hash.digest('hex'));
      });
    });
  };
  if ((await installed()) === expected)
    return { packageName, sha256: expected, installed: false, reusedMatching: true };
  const result = await call('install', '--no-streaming', '-r', apk);
  assert(/\bSuccess\b/.test(result.stdout.toString()), 'Installation must actually succeed');
  assert.equal(await installed(), expected, 'Installed package must match the requested APK');
  return { packageName, sha256: expected, installed: true, reusedMatching: false };
}
