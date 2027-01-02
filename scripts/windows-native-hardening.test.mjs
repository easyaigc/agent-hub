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

test('probeWindowsElevationState distinguishes UAC split-token from EnableLUA=0 without spawning for medium integrity', async () => {
  const { parseWindowsEnableLuaRegOutput, probeWindowsElevationState } =
    await import('../apps/host-desktop/dist/main/windows-elevation.js');

  assert.equal(
    parseWindowsEnableLuaRegOutput(
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\r\n    EnableLUA    REG_DWORD    0x0\r\n',
    ),
    false,
  );
  assert.equal(parseWindowsEnableLuaRegOutput('    EnableLUA    REG_DWORD    0x1\n'), true);
  assert.equal(parseWindowsEnableLuaRegOutput('ERROR: not found'), undefined);

  let regQueries = 0;
  const medium = probeWindowsElevationState({
    platform: 'win32',
    pid: 42,
    getAppMetrics: () => [{ pid: 42, integrityLevel: 'medium' }],
    readUacEnabled: () => {
      regQueries += 1;
      return true;
    },
  });
  assert.equal(regQueries, 0);
  assert.deepEqual(medium, {
    elevated: false,
    uacEnabled: undefined,
    kind: 'standard',
    canRelaunchStandard: false,
  });

  const uacDisabled = probeWindowsElevationState({
    platform: 'win32',
    pid: 42,
    getAppMetrics: () => [{ pid: 42, integrityLevel: 'high' }],
    readUacEnabled: () => false,
  });
  assert.deepEqual(uacDisabled, {
    elevated: true,
    uacEnabled: false,
    kind: 'uac-disabled',
    canRelaunchStandard: false,
  });

  const uacSplit = probeWindowsElevationState({
    platform: 'win32',
    pid: 42,
    getAppMetrics: () => [{ pid: 42, integrityLevel: 'high' }],
    readUacEnabled: () => true,
  });
  assert.deepEqual(uacSplit, {
    elevated: true,
    uacEnabled: true,
    kind: 'uac-elevated',
    canRelaunchStandard: true,
  });

  const unknownUac = probeWindowsElevationState({
    platform: 'win32',
    pid: 42,
    getAppMetrics: () => [{ pid: 42, integrityLevel: 'high' }],
    readUacEnabled: () => undefined,
  });
  assert.equal(unknownUac.elevated, true);
  assert.equal(unknownUac.canRelaunchStandard, false);
});

test('service-controller suppresses tray-exit non-admin loop warning when UAC is disabled (EnableLUA=0)', async () => {
  const { DesktopManagerStore } = await import('../apps/host-desktop/dist/main/store.js');
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const { probeWindowsElevationState } =
    await import('../apps/host-desktop/dist/main/windows-elevation.js');
  const base = mkdtempSync(join(tmpdir(), 'agent-hub-uac-warn-test-'));
  try {
    const runtimeDir = join(base, 'host-runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const makeController = (readUacEnabled, errorMessage) => {
      const state = probeWindowsElevationState({
        platform: 'win32',
        pid: 42,
        getAppMetrics: () => [{ pid: 42, integrityLevel: 'high' }],
        readUacEnabled,
      });
      const windowsElevated =
        (state.elevated === true ? state.canRelaunchStandard : state.elevated) === true;
      const store = new DesktopManagerStore(join(base, `state-${Math.random()}`), {
        isAvailable: () => false,
        encrypt: (s) => s,
        decrypt: (s) => s,
      });
      const controller = new HostDesktopServiceController(store, {
        managedRuntimeSource: runtimeDir,
        hostStateDir: join(base, 'host-state'),
        appVersion: '0.1.40',
        windowsElevated,
        runManagedProgram: async () => {
          throw new Error(errorMessage);
        },
      });
      return { store, controller };
    };

    const uacOffPrivate = makeController(() => false, 'UNSAFE_WINDOWS_PRIVATE_STATE');
    await assert.rejects(() => uacOffPrivate.controller.reconcileInstalledProgram());
    const uacOffWarning = uacOffPrivate.store.getDiagnostics().at(-1)?.message ?? '';
    assert.match(uacOffWarning, /UNSAFE_WINDOWS_PRIVATE_STATE/);
    assert.doesNotMatch(uacOffWarning, /以普通权限重新打开|从托盘退出管理器/);

    const uacUnknownPrivate = makeController(() => undefined, 'UNSAFE_WINDOWS_PRIVATE_STATE');
    await assert.rejects(() => uacUnknownPrivate.controller.reconcileInstalledProgram());
    const uacUnknownWarning = uacUnknownPrivate.store.getDiagnostics().at(-1)?.message ?? '';
    assert.doesNotMatch(uacUnknownWarning, /以普通权限重新打开|从托盘退出管理器/);

    const uacOffGeneric = makeController(() => false, 'HOST_PROGRAM_NOT_CONFIRMED');
    await assert.rejects(() => uacOffGeneric.controller.reconcileInstalledProgram());
    const uacOffGenericWarning = uacOffGeneric.store.getDiagnostics().at(-1)?.message ?? '';
    assert.equal(uacOffGenericWarning, 'HOST_PROGRAM_NOT_CONFIRMED');

    const uacSplitPrivate = makeController(() => true, 'UNSAFE_WINDOWS_PRIVATE_STATE');
    await assert.rejects(() => uacSplitPrivate.controller.reconcileInstalledProgram());
    const uacSplitWarning = uacSplitPrivate.store.getDiagnostics().at(-1)?.message ?? '';
    assert.match(uacSplitWarning, /请从托盘退出管理器，用原 Windows 账户以普通权限重新打开/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('manifestXmlHasAsInvoker and PE asInvoker patching enforce single asInvoker and preserve longPathAware', async () => {
  const {
    manifestXmlHasAsInvoker,
    ensurePeAsInvokerManifest,
    ensurePeLongPathAwareManifest,
    peHasAsInvokerManifest,
    peHasLongPathAwareManifest,
  } = await import('../apps/host-desktop/scripts/windows-token-signing.mjs');
  const { createRequire } = await import('node:module');
  const { NtExecutable, NtExecutableResource } = createRequire(import.meta.url)('resedit');

  assert.equal(
    manifestXmlHasAsInvoker(
      '<assembly><trustInfo><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>',
    ),
    true,
  );
  assert.equal(
    manifestXmlHasAsInvoker(
      '<assembly><requestedExecutionLevel level="asInvoker"/><requestedExecutionLevel level="asInvoker"/></assembly>',
    ),
    false,
  );
  assert.equal(
    manifestXmlHasAsInvoker(
      '<assembly><requestedExecutionLevel level="asInvoker"/><requestedExecutionLevel level="requireAdministrator"></requestedExecutionLevel></assembly>',
    ),
    false,
  );
  assert.equal(
    manifestXmlHasAsInvoker(
      '<assembly><requestedExecutionLevel level="requireAdministrator" uiAccess="false"></requestedExecutionLevel></assembly>',
    ),
    false,
  );
  assert.equal(
    manifestXmlHasAsInvoker(
      '<assembly><!-- <requestedExecutionLevel level="asInvoker" uiAccess="false"/> --></assembly>',
    ),
    false,
  );
  assert.equal(manifestXmlHasAsInvoker('<assembly></assembly>'), false);

  const helperExe = join(
    repoRoot,
    'packages/windows-native-helper/target/x86_64-pc-windows-msvc/release/agent-hub-win-helper.exe',
  );
  if (existsSync(helperExe)) {
    const base = mkdtempSync(join(tmpdir(), 'agent-hub-asinvoker-pe-'));
    try {
      // 1. Fresh PE with no manifest gets asInvoker first, then longPathAware
      const copy = join(base, 'AgentHubHostManager.exe');
      copyFileSync(helperExe, copy);
      assert.equal(ensurePeAsInvokerManifest(copy).patched, true);
      assert.equal(ensurePeLongPathAwareManifest(copy).patched, true);
      assert.equal(peHasAsInvokerManifest(copy), true);
      assert.equal(peHasLongPathAwareManifest(copy), true);
      assert.equal(ensurePeAsInvokerManifest(copy).reason, 'already-as-invoker');

      // 2. Paired elevated tag & commented-only manifest are rewritten cleanly without dangling close tags
      for (const badXml of [
        '<assembly xmlns="urn:schemas-microsoft-com:asm.v1"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="requireAdministrator" uiAccess="false"></requestedExecutionLevel></requestedPrivileges></security></trustInfo></assembly>',
        '<assembly xmlns="urn:schemas-microsoft-com:asm.v1"><!-- <requestedExecutionLevel level="asInvoker"/> --></assembly>',
      ]) {
        const mut = join(base, `mut-${Math.random()}.exe`);
        copyFileSync(copy, mut);
        const exe = NtExecutable.from(readFileSync(mut), { ignoreCert: true });
        const res = NtExecutableResource.from(exe);
        const buf = Buffer.from(badXml, 'utf8');
        res.entries.find((e) => e.type === 24).bin = buf.buffer.slice(
          buf.byteOffset,
          buf.byteOffset + buf.byteLength,
        );
        res.outputResource(exe);
        writeFileSync(mut, Buffer.from(exe.generate()));
        assert.equal(peHasAsInvokerManifest(mut), false);
        assert.equal(ensurePeAsInvokerManifest(mut).patched, true);
        assert.equal(peHasAsInvokerManifest(mut), true);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test('writeAtomicPrivateFile protects empty temp BEFORE writing bytes, rejects symlinks, and uses strict native/RawSecurityDescriptor ACL verification', async () => {
  const {
    buildWindowsPrivateAclPowerShellScript,
    ensurePrivateDirectory,
    protectWindowsPrivateEntry,
    writeAtomicPrivateFile,
  } = await import('../packages/service-runtime/dist/host-lifecycle.js');
  const { readdirSync } = await import('node:fs');

  // Default path prefers bundled signed agent-hub-win-helper.exe when present
  const helperCalls = [];
  protectWindowsPrivateEntry('C:\\Users\\ASUS\\.config\\agent-hub', true, {
    platform: 'win32',
    createDir: true,
    resolveHelper: () => 'C:\\app\\agent-hub-win-helper.exe',
    runExecFileSync: (bin, args) => {
      helperCalls.push({ bin, args });
      return Buffer.from('PRIVATE_STATE_OK');
    },
  });
  protectWindowsPrivateEntry('C:\\Users\\ASUS\\.config\\agent-hub\\peers-v2.json', false, {
    platform: 'win32',
    resolveHelper: () => 'C:\\app\\agent-hub-win-helper.exe',
    runExecFileSync: (bin, args) => {
      helperCalls.push({ bin, args });
      return Buffer.from('PRIVATE_STATE_OK');
    },
  });
  assert.deepEqual(helperCalls, [
    {
      bin: 'C:\\app\\agent-hub-win-helper.exe',
      args: ['create-directory', 'C:\\Users\\ASUS\\.config\\agent-hub'],
    },
    {
      bin: 'C:\\app\\agent-hub-win-helper.exe',
      args: ['protect-file', 'C:\\Users\\ASUS\\.config\\agent-hub\\peers-v2.json'],
    },
  ]);

  // Fallback path (standalone CLI without helper) uses RawSecurityDescriptor pre-check, full DACL replacement, and post-check via env var
  const psCalls = [];
  protectWindowsPrivateEntry('C:\\Users\\测试用户\\.config\\agent-hub\\peers-v2.json', false, {
    platform: 'win32',
    resolveHelper: () => undefined,
    runExecFileSync: (bin, args, opts) => {
      psCalls.push({ bin, args, targetEnv: opts?.env?.AGENT_HUB_ACL_TARGET });
      return Buffer.from('');
    },
  });
  assert.equal(psCalls.length, 1);
  assert.match(psCalls[0].bin, /powershell\.exe$/i);
  assert.equal(psCalls[0].targetEnv, 'C:\\Users\\测试用户\\.config\\agent-hub\\peers-v2.json');
  const dirPs = buildWindowsPrivateAclPowerShellScript(true);
  const filePs = buildWindowsPrivateAclPowerShellScript(false);
  assert.match(dirPs, /RawSecurityDescriptor/);
  assert.match(dirPs, /ReparsePoint/);
  assert.match(dirPs, /if\(\$owner -cne \$u\)\{Assert-Dacl \$before \$false \$true\}/);
  assert.match(dirPs, /AceFlags\]::Inherited/);
  assert.match(dirPs, /0x60000/);
  assert.match(dirPs, /SetAccessRuleProtection\(\$true,\$false\)/);
  assert.match(dirPs, /Assert-Dacl \$after \$true \$false/);
  assert.match(dirPs, /AceType -ne "AccessAllowed"/);
  assert.match(dirPs, /DiscretionaryAclProtected/);
  assert.match(filePs, /FileSecurity/);

  const base = mkdtempSync(join(tmpdir(), 'agent-hub-atomic-win-acl-'));
  try {
    const protectedCalls = [];
    const targetDir = join(base, 'private-config');
    mkdirSync(targetDir, { recursive: true });
    const targetFile = join(targetDir, 'peers-v2.json');

    // Pre-existing dir is still protected; temp file is protected while EMPTY (0 bytes) before write!
    let beforeRenameSawBytes = 0;
    writeAtomicPrivateFile(targetFile, '{"secret":"token"}\n', {
      platform: 'win32',
      protectWindowsPrivatePath: (p, isDir) => {
        protectedCalls.push({
          path: p,
          isDir,
          bytesAtProtect: isDir ? -1 : readFileSync(p).length,
        });
      },
      beforeRename: (p) => {
        beforeRenameSawBytes = readFileSync(p).length;
      },
    });
    assert.equal(readFileSync(targetFile, 'utf8'), '{"secret":"token"}\n');
    assert.equal(protectedCalls.length, 2);
    assert.equal(protectedCalls[0].path, targetDir);
    assert.equal(protectedCalls[0].isDir, true);
    assert.equal(protectedCalls[1].isDir, false);
    assert.equal(protectedCalls[1].bytesAtProtect, 0);
    assert.equal(beforeRenameSawBytes, Buffer.byteLength('{"secret":"token"}\n'));

    // Protection failure leaves original target intact and unlinks the temp file
    assert.throws(() => {
      writeAtomicPrivateFile(targetFile, '{"secret":"new"}\n', {
        platform: 'win32',
        protectWindowsPrivatePath: (_p, isDir) => {
          if (!isDir) throw new Error('ACL_FAILED');
        },
      });
    }, /ACL_FAILED/);
    assert.equal(readFileSync(targetFile, 'utf8'), '{"secret":"token"}\n');
    assert.deepEqual(readdirSync(targetDir), ['peers-v2.json']);

    // Symlink target & symlink dir are rejected with UNSAFE_PRIVATE_PATH
    const linkFile = join(targetDir, 'link.json');
    symlinkSync(targetFile, linkFile);
    assert.throws(
      () =>
        writeAtomicPrivateFile(linkFile, '{}', {
          platform: 'win32',
          protectWindowsPrivatePath: () => {},
        }),
      /UNSAFE_PRIVATE_PATH/,
    );
    const linkDir = join(base, 'link-dir');
    symlinkSync(targetDir, linkDir);
    assert.throws(
      () =>
        ensurePrivateDirectory(linkDir, { platform: 'win32', protectWindowsPrivatePath: () => {} }),
      /UNSAFE_PRIVATE_PATH/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('assertUpgradeLauncherSourceCompatibility allows cross-version private-state.cs updates while guarding legacy launcher sources', async () => {
  const { assertUpgradeLauncherSourceCompatibility } =
    await import('./windows-host-regular-upgrade.mjs');
  const hashes = (map) => (p) => map[p.split(/[\\/]/).at(-1)] ?? 'same';

  // Bundled signed launcher allows all C# source changes across versions
  assert.doesNotThrow(() =>
    assertUpgradeLauncherSourceCompatibility({
      bundled: true,
      source: '/new',
      currentProgram: '/old',
      hashFile: (p) => (p.startsWith('/new') ? 'new-hash' : 'old-hash'),
    }),
  );

  // Legacy launcher allows private-state.cs changes (task helpers bind to source) when launcher/compilation/recovery sources match
  assert.doesNotThrow(() =>
    assertUpgradeLauncherSourceCompatibility({
      bundled: false,
      source: '/new',
      currentProgram: '/old',
      hashFile: (p) =>
        p.endsWith('private-state.cs')
          ? p.startsWith('/new')
            ? 'new-ps'
            : 'old-ps'
          : hashes({})(p),
    }),
  );

  // Legacy launcher still rejects host-launcher.cs changes
  assert.throws(
    () =>
      assertUpgradeLauncherSourceCompatibility({
        bundled: false,
        source: '/new',
        currentProgram: '/old',
        hashFile: (p) =>
          p.endsWith('host-launcher.cs') ? (p.startsWith('/new') ? 'new-hl' : 'old-hl') : 'same',
      }),
    /HOST_UPGRADE_LAUNCHER_CHANGE_UNSUPPORTED/,
  );

  // Cross-directory earlier bundled launcher (from 0.1.37 upgrades) is independently verified via signed()
  const { verifyUpgradeLaunchers } = await import('./windows-host-regular-upgrade.mjs');
  const earlierSha = 'a'.repeat(64);
  const currentSha = 'b'.repeat(64);
  const nextSha = 'c'.repeat(64);
  const signedCalls = [];
  verifyUpgradeLaunchers(
    {
      oldRoute: { program: `/programs/${currentSha}`, runtimeSha256: currentSha },
      newRoute: { program: `/programs/${nextSha}`, runtimeSha256: nextSha },
      oldAction: {
        launcher: `/programs/${earlierSha}/bin/agent-hub-win-launcher.exe`,
        launcherSha256: '1'.repeat(64),
      },
      newAction: {
        launcher: `/programs/${nextSha}/bin/agent-hub-win-launcher.exe`,
        launcherSha256: '2'.repeat(64),
      },
    },
    {
      verify: (_program, id) => ({
        files: {
          'bin/agent-hub-win-launcher.exe': {
            sha256: id === earlierSha ? '1'.repeat(64) : '2'.repeat(64),
          },
        },
      }),
      privateDigest: () => {},
      validate: (id, sha, installed) => {
        signedCalls.push([id, installed]);
        return sha;
      },
    },
  );
  assert.deepEqual(signedCalls, [
    [earlierSha, true],
    [nextSha, false],
  ]);
});

test('Windows private-state protect pre-check only strips inherited read/execute ACEs for BA/SYSTEM owners while keeping explicit external SIDs and check/post-write strict across Rust, C#, and PowerShell', () => {
  const rs = readFileSync(
    join(repoRoot, 'packages/windows-native-helper/src/win_private_state.rs'),
    'utf8',
  );
  const cs = readFileSync(
    join(repoRoot, 'packages/codex-adapter/windows/private-state.cs'),
    'utf8',
  );
  const ts = readFileSync(join(repoRoot, 'packages/service-runtime/src/host-lifecycle.ts'), 'utf8');

  // Keep the three protection paths on the same read/execute mask.
  assert.match(rs, /const INHERITED_ACE_FLAG: u8 = 0x10;/);
  assert.match(rs, /const USER_PROTECT_PRECHECK_MASK: u32 = READ_CONTROL \| WRITE_DAC;/);
  assert.match(rs, /allowed.Mask & !\(FILE_GENERIC_READ \| FILE_GENERIC_EXECUTE\) == 0/);
  assert.match(rs, /check_handle_security\(handle.0, user, AclCheck::Existing\)/);
  assert.match(rs, /return check_handle_security\(handle, user, AclCheck::Protected\);/);
  assert.match(rs, /check_handle_security\(handle, user, AclCheck::Protected\)\s*\}\s*\}/);

  // C# private-state: CheckOwner / CheckAccess enforce 0x00060000 and AceFlags.Inherited only when
  // allowInheritedUntrusted=true (action != "check" pre-write); post-write CheckRetainedOwner & CheckAccess pass false.
  assert.match(
    cs,
    /CheckRetainedOwner\(file, info, current, sid, action, path, action != "check"\)/,
  );
  assert.match(cs, /\(ace\.AccessMask & 0x00060000\) == 0x00060000/);
  assert.match(cs, /!\(allowInheritedUntrusted && \(ace\.AceFlags & AceFlags\.Inherited\) != 0/);
  assert.match(cs, /ace\.AccessMask & ~0x001200A9/);
  assert.match(
    cs,
    /CheckRetainedOwner\(file, info, current, sid, action, path\);\s*if \(\(current\.ControlFlags/,
  );
  assert.match(cs, /CheckAccess\(current, allowed\);/);

  // PowerShell fallback mirrors exact pre-check ($false $true) vs post-check ($true $false) contract.
  assert.match(ts, /if\(\$owner -cne \$u\)\{Assert-Dacl \$before \$false \$true\}/);
  assert.match(ts, /Assert-Dacl \$after \$true \$false/);
  assert.match(ts, /\[int\]\[Security\.AccessControl\.AceFlags\]::Inherited/);
  assert.match(ts, /0x60000/);
  assert.match(ts, /-bnot 0x1200A9/);

  // Rust win_private_state uses byte-safe UNC prefix checks so multibyte UTF-8 paths crossing byte 8 never panic.
  assert.doesNotMatch(rs, /raw\[\.\.8\]|extended\[\.\.8\]/);
  assert.match(
    rs,
    /raw\s*\.as_bytes\(\)\s*\.get\(\.\.8\)\s*\.is_some_and\([\s\S]*?br"\\\\\?\\UNC\\"\)/,
  );
  assert.match(
    rs,
    /extended\s*\.as_bytes\(\)\s*\.get\(\.\.8\)\s*\.is_some_and\([\s\S]*?br"\\\\\?\\UNC\\"\)/,
  );
});

test('protectWindowsPrivateEntry strips inherited PS7 PSModulePath, imports PS5.1 modules, and propagates failures/timeouts', async () => {
  const { buildWindowsPrivateAclPowerShellScript, protectWindowsPrivateEntry } =
    await import('../packages/service-runtime/dist/host-lifecycle.js');

  const captured = [];
  protectWindowsPrivateEntry('C:\\Users\\ASUS\\.config\\agent-hub\\operations', true, {
    platform: 'win32',
    resolveHelper: () => undefined,
    env: {
      SystemRoot: 'C:\\Windows',
      Path: 'C:\\Windows\\System32',
      PSModulePath:
        'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.1.0_x64__8wekyb3d8bbwe\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules',
      psmodulepath: 'D:\\shadow\\Modules',
      agent_hub_acl_target: 'C:\\stale\\path',
    },
    runExecFileSync: (bin, args, opts) => {
      captured.push({ bin, args, opts });
      return Buffer.from('');
    },
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].opts.timeout, 10_000);
  const envKeysUpper = Object.keys(captured[0].opts.env).map((k) => k.toUpperCase());
  assert.equal(envKeysUpper.includes('PSMODULEPATH'), false);
  assert.equal(envKeysUpper.filter((k) => k === 'AGENT_HUB_ACL_TARGET').length, 1);
  assert.equal(
    captured[0].opts.env.AGENT_HUB_ACL_TARGET,
    'C:\\Users\\ASUS\\.config\\agent-hub\\operations',
  );
  assert.equal(captured[0].opts.env.Path, 'C:\\Windows\\System32');

  // Timeout / error from PowerShell fallback propagates rather than silently succeeding
  assert.throws(
    () =>
      protectWindowsPrivateEntry('C:\\Users\\ASUS\\.config\\agent-hub\\operations', true, {
        platform: 'win32',
        resolveHelper: () => undefined,
        runExecFileSync: () => {
          throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        },
      }),
    /ETIMEDOUT/,
  );

  // Upgrade-skew guard: non-ASCII within first 8 UTF-8 bytes pre-emptively routes to isolated PS5.1
  // so a newer CLI never crashes an older windows-host-v1 helper on `raw[..8]`/`extended[..8]`.
  const skewCalls = [];
  protectWindowsPrivateEntry('D:\\数据\\agent-hub', true, {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', PSModulePath: 'C:\\PS7\\Modules' },
    runExecFileSync: (bin, args, opts) => {
      skewCalls.push({ bin, args, opts });
      return Buffer.from('');
    },
  });
  assert.equal(skewCalls.length, 1);
  assert.match(skewCalls[0].bin, /powershell\.exe$/i);
  assert.equal(skewCalls[0].opts.env.AGENT_HUB_ACL_TARGET, 'D:\\数据\\agent-hub');
  assert.equal('PSModulePath' in skewCalls[0].opts.env, false);

  for (const isDir of [true, false]) {
    const script = buildWindowsPrivateAclPowerShellScript(isDir);
    const secIdx = script.indexOf(
      'Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1" -ErrorAction Stop',
    );
    const mgmtIdx = script.indexOf(
      'Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Management/Microsoft.PowerShell.Management.psd1" -ErrorAction Stop',
    );
    const getItemIdx = script.indexOf('Get-Item -LiteralPath $p -Force');
    const getAclIdx = script.indexOf('Get-Acl -LiteralPath $p');
    assert.ok(secIdx > 0 && mgmtIdx > secIdx, 'must import Security and Management from $PSHOME');
    assert.ok(mgmtIdx < getItemIdx && getItemIdx < getAclIdx);
  }
});

test('resolveWindowsNativeTaskHelper strictly binds companion CLI to digest-verified windows-host-v1 helper, isolates unowned bins, and enforces packaged isolation', async () => {
  const { createHash } = await import('node:crypto');
  const { truncateSync } = await import('node:fs');
  const { isWindowsCompanionCliDir, resolveWindowsNativeTaskHelper } =
    await import('../packages/service-runtime/dist/host-lifecycle.js');

  const sha256 = (data) => createHash('sha256').update(data).digest('hex');

  // Companion layout detection across Windows backslashes, trailing slash, and mixed case
  assert.equal(
    isWindowsCompanionCliDir('C:\\Users\\Alice\\AppData\\Local\\AGENT-HUB\\Companion\\CLI\\'),
    true,
  );
  assert.equal(
    isWindowsCompanionCliDir(
      'C:\\Users\\Alice\\.config\\agent-hub\\windows-host-v1\\programs\\abc\\packages\\service-runtime\\dist',
    ),
    false,
  );

  const base = mkdtempSync(join(tmpdir(), 'agent-hub-win-cli-helper-'));
  try {
    const localAppData = join(base, 'AppData', 'Local');
    const homeDir = join(base, 'UserHome');
    const cliDir = join(localAppData, 'agent-hub', 'companion', 'cli');
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    // 1. Companion CLI ignores unowned relative bins (Local/bin, AppData/bin, companion/bin) and unbound Squirrel dirs
    for (const untrustedBin of [
      join(localAppData, 'bin'),
      join(base, 'AppData', 'bin'),
      join(localAppData, 'agent-hub', 'companion', 'bin'),
      join(localAppData, 'AgentHubHostManager', 'app-0.1.46', 'resources', 'windows-native'),
    ]) {
      mkdirSync(untrustedBin, { recursive: true });
      writeFileSync(join(untrustedBin, 'agent-hub-win-helper.exe'), 'untrusted');
    }
    assert.equal(resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }), undefined);

    // 2. Non-companion Host runtime layout still resolves its own bundled ../../../bin helper
    const hostDistDir = join(base, 'host-runtime', 'packages', 'service-runtime', 'dist');
    const hostBinDir = join(base, 'host-runtime', 'bin');
    mkdirSync(hostDistDir, { recursive: true });
    mkdirSync(hostBinDir, { recursive: true });
    writeFileSync(join(hostBinDir, 'agent-hub-win-helper.exe'), 'host-bin');
    assert.equal(
      resolveWindowsNativeTaskHelper({ moduleDir: hostDistDir, homeDir }),
      join(hostBinDir, 'agent-hub-win-helper.exe'),
    );

    // 3. windows-host-v1 binds current.json -> runtime-manifest.json -> helper bytes & sha256
    const v1Root = join(homeDir, '.config', 'agent-hub', 'windows-host-v1');
    const helperBytes = Buffer.from('verified-v1-helper'); // 18 bytes
    const manifestBytes = Buffer.from(
      JSON.stringify({
        format: 'windows-host-regular-runtime-v1',
        files: {
          'bin/agent-hub-win-helper.exe': {
            bytes: helperBytes.length,
            sha256: sha256(helperBytes),
          },
        },
      }) + '\n',
    );
    const runtimeSha = sha256(manifestBytes);
    const v1Program = join(v1Root, 'programs', runtimeSha);
    const v1Bin = join(v1Program, 'bin');
    mkdirSync(v1Bin, { recursive: true });
    writeFileSync(join(v1Program, 'runtime-manifest.json'), manifestBytes);
    writeFileSync(join(v1Bin, 'agent-hub-win-helper.exe'), helperBytes);

    // Existing alternate directory referenced via raw ".." traversal is rejected
    const altProgram = join(v1Root, 'evil', runtimeSha);
    mkdirSync(join(altProgram, 'bin'), { recursive: true });
    writeFileSync(join(altProgram, 'runtime-manifest.json'), manifestBytes);
    writeFileSync(join(altProgram, 'bin', 'agent-hub-win-helper.exe'), helperBytes);

    const hostId = 'feba17ab-d91c-41eb-8dcb-0b1da3386eab';

    // 3a. Raw traversal string rejected
    writeFileSync(
      join(v1Root, 'current.json'),
      JSON.stringify({
        format: 'windows-host-regular-installation-v1',
        hostId,
        runtimeSha256: runtimeSha,
        program: `${join(v1Root, 'programs')}/../evil/${runtimeSha}`,
      }),
    );
    assert.equal(resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }), undefined);

    // 3b. runtimeSha256 mismatch with program tail rejected
    writeFileSync(
      join(v1Root, 'current.json'),
      JSON.stringify({
        format: 'windows-host-regular-installation-v1',
        hostId,
        runtimeSha256: 'b'.repeat(64),
        program: v1Program,
      }),
    );
    assert.equal(resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }), undefined);

    // 3c. Valid current.json + manifest + helper digest accepted
    writeFileSync(
      join(v1Root, 'current.json'),
      JSON.stringify({
        format: 'windows-host-regular-installation-v1',
        hostId,
        runtimeSha256: runtimeSha,
        program: v1Program,
      }),
    );
    assert.equal(
      resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }),
      join(v1Bin, 'agent-hub-win-helper.exe'),
    );

    // 3d. Equal-length tampered helper binary rejected (proves SHA-256 check, not just length)
    const tamperedSameLen = Buffer.from('tampered-v1-helper');
    assert.equal(tamperedSameLen.length, helperBytes.length);
    writeFileSync(join(v1Bin, 'agent-hub-win-helper.exe'), tamperedSameLen);
    assert.equal(resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }), undefined);
    writeFileSync(join(v1Bin, 'agent-hub-win-helper.exe'), helperBytes);

    // 3e. Manifest lacking helper entry AND rejected digest read (oversized >64MiB, works cross-platform incl. Windows)
    // must NOT pass undefined===undefined even while lstatSync still sees a regular file.
    const noHelperManifest = Buffer.from(
      JSON.stringify({ format: 'windows-host-regular-runtime-v1', files: {} }) + '\n',
    );
    const noHelperSha = sha256(noHelperManifest);
    const noHelperProg = join(v1Root, 'programs', noHelperSha);
    const noHelperBin = join(noHelperProg, 'bin');
    mkdirSync(noHelperBin, { recursive: true });
    writeFileSync(join(noHelperProg, 'runtime-manifest.json'), noHelperManifest);
    const oversizedHelper = join(noHelperBin, 'agent-hub-win-helper.exe');
    writeFileSync(oversizedHelper, '');
    truncateSync(oversizedHelper, 67_108_865);
    writeFileSync(
      join(v1Root, 'current.json'),
      JSON.stringify({
        format: 'windows-host-regular-installation-v1',
        hostId,
        runtimeSha256: noHelperSha,
        program: noHelperProg,
      }),
    );
    assert.equal(resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }), undefined);

    // Restore valid current.json for packaged isolation check
    writeFileSync(
      join(v1Root, 'current.json'),
      JSON.stringify({
        format: 'windows-host-regular-installation-v1',
        hostId,
        runtimeSha256: runtimeSha,
        program: v1Program,
      }),
    );

    // 3f. Upgrade-skew guard: with a verified windows-host-v1 helper on disk, ASCII-prefix paths
    // (including C:\Users\测试用户\...) use the native helper, while D:\数据\agent-hub pre-emptively
    // routes to isolated PS5.1 so an un-upgraded helper never panics on UTF-8 byte offset 8.
    const { protectWindowsPrivateEntry } =
      await import('../packages/service-runtime/dist/host-lifecycle.js');
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = homeDir;
      process.env.USERPROFILE = homeDir;
      const calls = [];
      for (const target of ['C:\\Users\\测试用户\\.config\\agent-hub', 'D:\\数据\\agent-hub']) {
        protectWindowsPrivateEntry(target, true, {
          platform: 'win32',
          env: { SystemRoot: 'C:\\Windows', PSModulePath: 'C:\\PS7\\Modules' },
          runExecFileSync: (bin, args, opts) => {
            calls.push({ target, bin, args, env: opts?.env });
            return Buffer.from('');
          },
        });
      }
      assert.equal(calls.length, 2);
      assert.equal(calls[0].bin, join(v1Bin, 'agent-hub-win-helper.exe'));
      assert.match(calls[1].bin, /powershell\.exe$/i);
      assert.equal(calls[1].env.AGENT_HUB_ACL_TARGET, 'D:\\数据\\agent-hub');
      assert.equal('PSModulePath' in calls[1].env, false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }

    // 4. Packaged Electron (resourcesPath without defaultApp) strictly ignores external candidates
    const prevResources = process.resourcesPath;
    const prevDefaultApp = process.defaultApp;
    try {
      Object.defineProperty(process, 'resourcesPath', {
        value: join(base, 'empty-packaged-resources'),
        configurable: true,
        writable: true,
      });
      Object.defineProperty(process, 'defaultApp', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      assert.equal(resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }), undefined);
      Object.defineProperty(process, 'defaultApp', {
        value: true,
        configurable: true,
        writable: true,
      });
      assert.equal(
        resolveWindowsNativeTaskHelper({ moduleDir: cliDir, homeDir }),
        join(v1Bin, 'agent-hub-win-helper.exe'),
      );
    } finally {
      Object.defineProperty(process, 'resourcesPath', {
        value: prevResources,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(process, 'defaultApp', {
        value: prevDefaultApp,
        configurable: true,
        writable: true,
      });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('protectWindowsPrivateEntry uses WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS (10_000ms) for native helper ACL actions and propagates ETIMEDOUT without fallback', async () => {
  const hostLifecycle = await import('../packages/service-runtime/dist/host-lifecycle.js');
  const serviceRuntime = await import('../packages/service-runtime/dist/index.js');

  assert.equal(hostLifecycle.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS, 10_000);
  assert.equal(
    serviceRuntime.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS,
    hostLifecycle.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS,
  );

  const helperBin = 'C:\\app\\agent-hub-win-helper.exe';
  const calls = [];
  const recordRun = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return Buffer.from('PRIVATE_STATE_OK');
  };

  hostLifecycle.protectWindowsPrivateEntry('C:\\Users\\ASUS\\.config\\agent-hub', true, {
    platform: 'win32',
    createDir: true,
    resolveHelper: () => helperBin,
    runExecFileSync: recordRun,
  });
  hostLifecycle.protectWindowsPrivateEntry('C:\\Users\\ASUS\\.config\\agent-hub', true, {
    platform: 'win32',
    resolveHelper: () => helperBin,
    runExecFileSync: recordRun,
  });
  hostLifecycle.protectWindowsPrivateEntry(
    'C:\\Users\\ASUS\\.config\\agent-hub\\peers-v2.json',
    false,
    {
      platform: 'win32',
      resolveHelper: () => helperBin,
      runExecFileSync: recordRun,
    },
  );

  assert.deepEqual(
    calls.map((call) => ({
      bin: call.bin,
      args: call.args,
      timeout: call.opts?.timeout,
      windowsHide: call.opts?.windowsHide,
      stdio: call.opts?.stdio,
    })),
    [
      {
        bin: helperBin,
        args: ['create-directory', 'C:\\Users\\ASUS\\.config\\agent-hub'],
        timeout: 10_000,
        windowsHide: true,
        stdio: 'pipe',
      },
      {
        bin: helperBin,
        args: ['protect', 'C:\\Users\\ASUS\\.config\\agent-hub'],
        timeout: 10_000,
        windowsHide: true,
        stdio: 'pipe',
      },
      {
        bin: helperBin,
        args: ['protect-file', 'C:\\Users\\ASUS\\.config\\agent-hub\\peers-v2.json'],
        timeout: 10_000,
        windowsHide: true,
        stdio: 'pipe',
      },
    ],
  );

  let attempts = 0;
  assert.throws(
    () =>
      hostLifecycle.protectWindowsPrivateEntry('C:\\Users\\ASUS\\.config\\agent-hub', true, {
        platform: 'win32',
        resolveHelper: () => helperBin,
        runExecFileSync: () => {
          attempts += 1;
          throw Object.assign(new Error('spawnSync agent-hub-win-helper.exe ETIMEDOUT'), {
            code: 'ETIMEDOUT',
          });
        },
      }),
    (err) => err?.code === 'ETIMEDOUT',
  );
  assert.equal(attempts, 1);
});

test('writeAtomicPrivateFile resolves helper once per write, caches protected dirs, and re-protects recreated dirs with WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS', async () => {
  const hostLifecycle = await import('../packages/service-runtime/dist/host-lifecycle.js');

  const base = mkdtempSync(join(tmpdir(), 'agent-hub-helper-callcount-'));
  try {
    const helperBin = 'C:\\app\\agent-hub-win-helper.exe';
    const targetDir = join(base, 'ops');
    mkdirSync(targetDir, { recursive: true });

    let resolveCount = 0;
    const calls = [];
    const runExecFileSync = (bin, args, opts) => {
      calls.push({ bin, args, timeout: opts?.timeout });
      if (args[0] === 'create-directory') {
        mkdirSync(args[1], { recursive: true });
      }
      return Buffer.from('PRIVATE_STATE_OK');
    };
    const resolveHelper = () => {
      resolveCount += 1;
      return helperBin;
    };

    // First atomic write into pre-existing dir: 1 helper resolution, 1 protect(dir) + 1 protect-file(tmp), both 10_000ms
    hostLifecycle.writeAtomicPrivateFile(join(targetDir, 'first.json'), '{"ok":1}\n', {
      platform: 'win32',
      resolveHelper,
      runExecFileSync,
    });
    assert.equal(resolveCount, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      bin: helperBin,
      args: ['protect', targetDir],
      timeout: hostLifecycle.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS,
    });
    assert.equal(calls[1].bin, helperBin);
    assert.equal(calls[1].args[0], 'protect-file');
    assert.equal(calls[1].timeout, hostLifecycle.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS);

    // Second atomic write into the SAME dir hits protectedWindowsDirs cache: only 1 protect-file(tmp) call
    calls.length = 0;
    resolveCount = 0;
    hostLifecycle.writeAtomicPrivateFile(join(targetDir, 'second.json'), '{"ok":2}\n', {
      platform: 'win32',
      resolveHelper,
      runExecFileSync,
    });
    assert.equal(resolveCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], 'protect-file');
    assert.equal(calls[0].timeout, hostLifecycle.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS);

    // If the directory is removed and recreated, cache must invalidate and create-directory + protect-file both run
    rmSync(targetDir, { recursive: true, force: true });
    calls.length = 0;
    resolveCount = 0;
    hostLifecycle.writeAtomicPrivateFile(join(targetDir, 'third.json'), '{"ok":3}\n', {
      platform: 'win32',
      resolveHelper,
      runExecFileSync,
    });
    assert.equal(resolveCount, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      bin: helperBin,
      args: ['create-directory', targetDir],
      timeout: hostLifecycle.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS,
    });
    assert.equal(calls[1].args[0], 'protect-file');
    assert.equal(calls[1].timeout, hostLifecycle.WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
