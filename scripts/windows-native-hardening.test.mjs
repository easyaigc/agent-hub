import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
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
import { gzipSync } from 'node:zlib';

const repoRoot = resolve(import.meta.dirname, '..');

test('pure-Node extractTarGzBufferSafe extracts valid tar.gz and blocks traversal/symlinks', async () => {
  const { extractTarGzBufferSafe } = await import('../apps/host-desktop/dist/main/tar-extract.js');
  const base = mkdtempSync(join(tmpdir(), 'agent-hub-tar-test-'));
  try {
    const src = join(base, 'src');
    const dst = join(base, 'dst');
    mkdirSync(join(src, 'bin'), { recursive: true });
    mkdirSync(join(src, 'nested/deep'), { recursive: true });
    writeFileSync(join(src, 'bin/hello.txt'), 'hello-windows-native\n', 'utf8');
    writeFileSync(join(src, 'nested/deep/data.json'), '{"ok":true}\n', 'utf8');

    const tgzPath = join(base, 'bundle.tar.gz');
    execFileSync('/usr/bin/tar', ['-czf', tgzPath, '-C', src, '.'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });

    const stats = await extractTarGzBufferSafe(readFileSync(tgzPath), dst);
    assert.equal(stats.files, 2);
    assert.equal(readFileSync(join(dst, 'bin/hello.txt'), 'utf8'), 'hello-windows-native\n');
    assert.equal(readFileSync(join(dst, 'nested/deep/data.json'), 'utf8'), '{"ok":true}\n');

    // Construct a malicious tar with path traversal `../escape.txt`
    const header = Buffer.alloc(512, 0);
    header.write('../escape.txt', 0, 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write('00000000004\0', 124, 'ascii');
    header.write('00000000000\0', 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header[156] = '0'.charCodeAt(0);
    let csum = 0;
    for (let i = 0; i < 512; i++) csum += header[i];
    header.write(csum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    const body = Buffer.alloc(512, 0);
    body.write('evil', 0, 'utf8');
    const badTarGz = gzipSync(Buffer.concat([header, body, Buffer.alloc(1024, 0)]));
    await assert.rejects(
      extractTarGzBufferSafe(badTarGz, join(base, 'dst-bad')),
      /Unsafe tar path traversal/,
    );

    // Reject symlinks in tar archives
    const symSrc = join(base, 'sym-src');
    mkdirSync(symSrc, { recursive: true });
    symlinkSync('/etc/hosts', join(symSrc, 'link.txt'));
    const symTgz = join(base, 'sym.tar.gz');
    execFileSync('/usr/bin/tar', ['-czf', symTgz, '-C', symSrc, '.'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    await assert.rejects(
      extractTarGzBufferSafe(readFileSync(symTgz), join(base, 'dst-sym')),
      /Unsupported tar entry type '2'/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('probeWindowsProcessElevated maps Electron integrityLevel without spawning subprocesses', async () => {
  const { probeWindowsProcessElevated } =
    await import('../apps/host-desktop/dist/main/windows-elevation.js');
  assert.equal(probeWindowsProcessElevated({ platform: 'darwin' }), false);
  assert.equal(
    probeWindowsProcessElevated({
      platform: 'win32',
      pid: 42,
      getAppMetrics: () => [{ pid: 42, integrityLevel: 'high' }],
    }),
    true,
  );
  assert.equal(
    probeWindowsProcessElevated({
      platform: 'win32',
      pid: 42,
      getAppMetrics: () => [{ pid: 42, integrityLevel: 'medium' }],
    }),
    false,
  );
  assert.equal(
    probeWindowsProcessElevated({
      platform: 'win32',
      pid: 42,
      getAppMetrics: () => [{ pid: 42, integrityLevel: 'unknown' }],
    }),
    undefined,
  );
  assert.equal(
    probeWindowsProcessElevated({
      platform: 'win32',
      pid: 42,
      getAppMetrics: () => [{ pid: 99, integrityLevel: 'high' }],
    }),
    undefined,
  );
});

test('parseNativeWindowsTaskJson and parseWindowsAuthenticodeVerificationOutput handle native helper JSON', async () => {
  const { parseNativeWindowsTaskJson } =
    await import('../packages/service-runtime/dist/host-lifecycle.js');
  assert.deepEqual(
    parseNativeWindowsTaskJson('{"installed":true,"state":4,"enabled":true,"running":true}\n'),
    { installed: true, running: true, enabled: true },
  );
  assert.deepEqual(
    parseNativeWindowsTaskJson('{"installed":true,"state":1,"enabled":true,"running":false}'),
    { installed: true, running: false, enabled: false },
  );
  assert.deepEqual(
    parseNativeWindowsTaskJson('{"installed":false,"state":0,"enabled":false,"running":false}'),
    { installed: false, running: false, enabled: false },
  );

  const { parseWindowsAuthenticodeVerificationOutput } =
    await import('../apps/host-desktop/dist/main/updater.js');
  const directJson = JSON.stringify({
    Status: 'Valid',
    Subject: 'CN=合肥博璀人工智能科技有限公司',
    SimpleName: '合肥博璀人工智能科技有限公司',
    StatusCode: 0,
  });
  assert.equal(parseWindowsAuthenticodeVerificationOutput(directJson).Status, 'Valid');
  assert.equal(
    parseWindowsAuthenticodeVerificationOutput(directJson).SimpleName,
    '合肥博璀人工智能科技有限公司',
  );
  const base64PsJson = Buffer.from(directJson, 'utf8').toString('base64');
  assert.equal(parseWindowsAuthenticodeVerificationOutput(base64PsJson).Status, 'Valid');
});

test('resolveBundledWindowsNativeHelper prefers explicit signed helper and rejects symlinks', async () => {
  const { resolveBundledWindowsNativeHelper } =
    await import('../packages/codex-adapter/dist/desktop-platform.js');
  const base = mkdtempSync(join(tmpdir(), 'agent-hub-win-helper-resolve-'));
  try {
    const fakeHelper = join(base, 'agent-hub-win-helper.exe');
    writeFileSync(fakeHelper, 'MZ');
    const found = resolveBundledWindowsNativeHelper('agent-hub-win-helper.exe', {
      AGENT_HUB_WINDOWS_HELPER_EXE: fakeHelper,
    });
    assert.ok(found && found.endsWith('agent-hub-win-helper.exe'));

    const linkHelper = join(base, 'link-helper.exe');
    symlinkSync(fakeHelper, linkHelper);
    const rejected = resolveBundledWindowsNativeHelper('agent-hub-win-helper.exe', {
      AGENT_HUB_WINDOWS_HELPER_EXE: linkHelper,
    });
    assert.notEqual(rejected, linkHelper);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('windows-host-regular-upgrade-plan accepts both legacy host-launcher.exe and bundled agent-hub-win-launcher.exe', async () => {
  const { planRegularUpgrade } = await import('./windows-host-regular-upgrade-plan.mjs');
  const profile = 'C:\\Users\\alice';
  const hostId = '11111111-1111-4111-8111-111111111111';
  const oldSha = 'a'.repeat(64);
  const newSha = 'b'.repeat(64);
  const launcherSha = 'c'.repeat(64);
  const oldProgram = `${profile}\\.config\\agent-hub\\windows-host-v1\\programs\\${oldSha}`;
  const stateDir = `${profile}\\.config\\agent-hub\\windows-host-v1\\instances\\${hostId}`;
  const configPath = `${stateDir}\\windows-host.json`;
  const plan = planRegularUpgrade({
    operationId: '22222222-2222-4222-8222-222222222222',
    profile,
    current: {
      format: 'windows-host-regular-installation-v1',
      hostId,
      program: oldProgram,
      runtimeSha256: oldSha,
      configuration: configPath,
      state: stateDir,
    },
    expectedCurrentSha256: oldSha,
    desiredRuntimeSha256: newSha,
    desiredSourceCommit: '1'.repeat(40),
    configuration: {
      environment: {
        CODEX_RUNTIME_MODE: 'desktop-runtime',
        HOST_AGENT_STATE_DIR: stateDir,
        HOST_AGENT_PORT: '8787',
      },
    },
    launcherPath: `${oldProgram}\\bin\\agent-hub-win-launcher.exe`,
    launcherSha256: launcherSha,
  });
  assert.equal(plan.newRoute.runtimeSha256, newSha);
  assert.equal(plan.newAction.launcher, `${oldProgram}\\bin\\agent-hub-win-launcher.exe`);
  assert.equal(plan.newAction.launcherSha256, launcherSha);
});

test('hasPeAuthenticodeSignature and PE longPathAware manifest check work on compiled Rust Windows helpers', async () => {
  const { hasPeAuthenticodeSignature, ensurePeLongPathAwareManifest, peHasLongPathAwareManifest } =
    await import('../apps/host-desktop/scripts/windows-token-signing.mjs');
  const helperExe = join(
    repoRoot,
    'packages/windows-native-helper/target/x86_64-pc-windows-msvc/release/agent-hub-win-helper.exe',
  );
  if (!existsSync(helperExe)) return;

  // Freshly compiled unsigned Rust PE has valid MZ/PE header and no Authenticode table yet
  assert.equal(hasPeAuthenticodeSignature(helperExe), false);

  // Copy to temp dir so we never mutate the build artifact
  const base = mkdtempSync(join(tmpdir(), 'agent-hub-pe-test-'));
  try {
    const copy = join(base, 'helper.exe');
    copyFileSync(helperExe, copy);
    const res = ensurePeLongPathAwareManifest(copy);
    assert.ok(['injected', 'already-long-path-aware', 'no-manifest'].includes(res.reason));
    assert.equal(typeof peHasLongPathAwareManifest(copy), 'boolean');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
