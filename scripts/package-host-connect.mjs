import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { verifyBundle } from '../skills/cross-host-agent-coordination/scripts/task-hub-core.mjs';

const rootFiles = [
  'AGENTS.md',
  'README.md',
  'LICENSE',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'turbo.json',
  'eslint.config.mjs',
  '.editorconfig',
  '.gitignore',
  '.node-version',
  '.prettierignore',
  '.prettierrc.json',
  'settings.gradle.kts',
  'build.gradle.kts',
  'gradle.properties',
  'gradlew',
  'gradlew.bat',
];
const sourceRoots = [
  'apps',
  'packages',
  'scripts',
  'skills',
  'tooling',
  'docs',
  '.github',
  'gradle',
];
// Nonstandard source paths require explicit review, rather than permitting all
// JARs, properties, Dockerfiles or Bash scripts. The wrapper checksum stays fixed.
const fixedSourceFiles = new Set([
  // Desktop native helper sources, Cargo inputs and browser extension entry points.
  'apps/host-desktop/native/macos/agent-hub-vault-nm-proxy.c',
  'apps/host-desktop/native/macos/vault-autofill-helper.m',
  'apps/vault-browser-extension/background.js',
  'apps/vault-browser-extension/content.js',
  'apps/vault-browser-extension/popup.js',
  'packages/windows-native-helper/.gitignore',
  'packages/windows-native-helper/Cargo.lock',
  'packages/windows-native-helper/Cargo.toml',
  'packages/windows-native-helper/src/bin/agent_hub_vault_nm_proxy.rs',
  'packages/windows-native-helper/src/bin/agent_hub_win_helper.rs',
  'packages/windows-native-helper/src/bin/agent_hub_win_launcher.rs',
  'packages/windows-native-helper/src/lib.rs',
  'packages/windows-native-helper/src/update_handoff.rs',
  'packages/windows-native-helper/src/win_authenticode.rs',
  'packages/windows-native-helper/src/win_autofill.rs',
  'packages/windows-native-helper/src/win_mdns.rs',
  'packages/windows-native-helper/src/win_private_state.rs',
  'packages/windows-native-helper/src/win_private_state/manager_state.rs',
  'packages/windows-native-helper/src/win_shared_service.rs',
  'packages/windows-native-helper/src/win_task_scheduler.rs',
  'packages/windows-native-helper/tests/serve.rs',
  // Reviewed task-owned Android acceptance helpers; these are source, not captured data.
  'apps/android/src/androidTest/java/com/agenthub/android/OwnedMainMigrationControlV4.java',
  'apps/android/src/androidTest/java/com/agenthub/android/OwnedMainMigrationDocuments.java',
  'apps/android/src/androidTest/java/com/agenthub/android/OwnedMainMigrationDocumentsV3.java',
  'apps/android/src/androidTest/java/com/agenthub/android/P7MainSafBoundedFd.java',
  'apps/android/src/androidTest/java/com/agenthub/android/P7MainSafLeaseV3.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/NativeRweProcessCapture.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedP9SystemUiEvidence.java',
  'apps/android/src/androidTest/java/com/agenthub/android/NativeSoundForeignWitnessProvider.java',
  'scripts/mobile/fixtures/android/os/Looper.java',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/jvm/android/util/Base64.java',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/authorization-fence/phase1/validation.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/authorization-fence/phase2/validation.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/authorization-fence/phase3/validation.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/boundaries.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/form-lease/phase1/validation.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/form-lease/phase10-canonical/validation.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/form-lease/phase2/resource-overlay.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/form-lease/phase5/validation.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/form-lease/phase9-text-visibility/validation.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/native-boundaries/numeric-probe.init.gradle',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/numeric-fix/validation.init.gradle',
  'gradle/wrapper/gradle-wrapper.jar',
  'gradle/wrapper/gradle-wrapper.properties',
  'scripts/ci/Dockerfile',
  'apps/relay-gateway/Dockerfile',
  'scripts/ci/legacy-bootstrap.bash',
  'scripts/ci/legacy-sdkmanager.bash',
  'apps/ios/CodexManage.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved',
  'apps/ios/FilePreviewKit/Package.resolved',
  'apps/android/src/androidTest/java/com/agenthub/android/OwnedAcceptanceDocuments.java',
  'apps/android/src/androidTest/java/com/agenthub/android/OwnedExternalSourceActivity.java',
  'apps/android/src/androidTest/java/com/agenthub/android/OwnedPhotoMediaActivity.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedCameraColdDriver.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedDocumentColdDriver.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedExternalInboxColdDriver.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedPhotoColdDriver.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/NaturalProcessVisibility.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedNaturalNoticeObserver.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/NativeFixedProcessCapture.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/NativePublicProcessCapture.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedPublicProcessDiagnosticObserver.java',
  'apps/android-inbox-examiner/src/main/java/com/agenthub/android/OwnedPublicProcessNaturalObserver.java',
  'apps/android/src/androidTest/java/com/agenthub/android/P8WindowPixelCopyDestination.java',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/capture-exit-barrier/P8CaptureExitBarrierChecks.java',
  'docs/plans/android-alignment-20261022/parallel/p8-easywork/common-capture-lifetime/P8WindowPixelCopyDestinationChecks.java',
  'scripts/mobile/fixtures/NaturalDiagnosticCapacityVectors.java',
  'scripts/mobile/fixtures/NaturalVisibilityVectors.java',
]);
const reviewedBinarySourceSha256 = new Map([
  // Deterministic synthetic chimes, pinned to task-sound-fixtures.manifest.json.
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-24.aiff',
    '948ae3435193740cff64743cd63d2547e6ec21406e98a5c48c3643c2d7604445',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-24.caf',
    '73f1661d0474e99e860771ecf653cf689017099050add697dec20b9686b206e5',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-32-big.caf',
    '2112d3026d7fd34e25fd8d4d23eb26bad2ce67202c68ee1575b6393f85778d1f',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-32.wav',
    '6a152280eaf1978b56caedd569f5c6325324e0d093065dff4befb2938450e417',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-big.caf',
    '6fe6a6c23b6f8445aa42919f7a6a7ed91cfc08eab361de379c9af6e86cb2a991',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-float32.caf',
    '495188a63f4bb6a32f6641cb3c1b820824b6cc979c587a064ebe0c99e8f5204e',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-float32.wav',
    '57ad32020e107c73075b15c896ad4b69614c2343cf7261cca65743c84af8d676',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic-float64-big.caf',
    'fa0a83f1da441a227c0e3d95801931495074c2c6e634780f424ea91c69b5872d',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic.aiff',
    '6e892732a18240c371a496c88366919a94b4f8fb31afec870f1e63f31eb07600',
  ],
  [
    'packages/protocol/fixtures/mobile/task-sound-synthetic.caf',
    '4b4818ba108d7b2f84b2c433c47bb0e01c71007127eec5439af6f286a0f49cdd',
  ],
  [
    'apps/android/src/main/assets/chat-notification-sounds/v1/attention.wav',
    '6ea2939f779d5a29b1d65f811f29811704cfa6cc58ac576a9a55e05a491fdb7f',
  ],
  [
    'apps/android/src/main/assets/chat-notification-sounds/v1/chime.wav',
    '153716aeb2da8febad6e5a4ce79c7d5f268ccc0753c706864edcd9941132c3ec',
  ],
  [
    'apps/android/src/main/assets/chat-notification-sounds/v1/soft.wav',
    '3579f427ab553b0fa3e71b1433a376b98acab91cae2d5a1247d9fa9ba4fab926',
  ],
  [
    'apps/android/src/androidTest/assets/chat-notification-sounds/synthetic-tone.m4a',
    '231cfa219204bfa34a3768c092c5e6b19c73eb48af3405e933da535eb694e850',
  ],
  [
    'apps/android/src/androidTest/assets/chat-notification-sounds/synthetic-tone.mp3',
    'db476aba2e89eff735bbf4434d915b8ce22ec501d83ea4c6c307cc66db4d207a',
  ],
]);
const runtimePackages = [
  'codex-adapter',
  'protocol',
  'service-runtime',
  'notification-runtime',
  'dev-preview',
];
const excluded = new Set([
  'node_modules',
  'dist',
  'dist-preload',
  'out',
  '.git',
  '.local',
  '.build',
  'build',
  '.gradle',
  '.kotlin',
  'local.properties',
  '.turbo',
  'coverage',
  'DerivedData',
  'xcuserdata',
  '.DS_Store',
  'access-token',
  'controller.json',
  'controller-verification.json',
]);
const extensions = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.kt',
  '.kts',
  '.xml',
  '.txt',
  '.patch',
  '.mjs',
  '.swift',
  '.storyboard',
  '.json',
  '.md',
  '.yaml',
  '.yml',
  '.plist',
  '.entitlements',
  '.pbxproj',
  '.xcscheme',
  '.xcworkspacedata',
  '.png',
  '.sh',
  '.ps1',
  '.cs',
  '.html',
  '.css',
  '.svg',
  '.xcprivacy',
  '.strings',
  '.py',
]);

async function sourceFiles(directory, prefix = '') {
  const files = [];
  for (const name of (await readdir(directory)).sort()) {
    const relative = prefix ? prefix + '/' + name : name;
    if (
      excluded.has(name) ||
      (name.startsWith('.env') && name !== '.env.example') ||
      /\.(log|tsbuildinfo|xcuserstate)$/.test(name) ||
      relative === 'packages/windows-native-helper/target' ||
      relative === 'apps/host-desktop/.cache/windows-signed' ||
      relative === 'apps/ios/AppStore' ||
      relative === 'docs/acceptance' ||
      // README demos can contain real conversations; they are not reusable source.
      relative === 'docs/assets/readme' ||
      relative === 'skills/cross-host-agent-coordination/assets'
    )
      continue;
    const stat = await lstat(join(directory, name));
    if (stat.isSymbolicLink()) throw new Error('Source symlink cannot be distributed: ' + relative);
    if (stat.isDirectory()) files.push(...(await sourceFiles(join(directory, name), relative)));
    else if (stat.isFile()) {
      if (
        !extensions.has(extname(name)) &&
        name !== '.env.example' &&
        !fixedSourceFiles.has(relative) &&
        !reviewedBinarySourceSha256.has(relative)
      )
        throw new Error('Review unknown source file before distribution: ' + relative);
      if (reviewedBinarySourceSha256.has(relative)) {
        const actual = createHash('sha256')
          .update(await readFile(join(directory, name)))
          .digest('hex');
        if (actual !== reviewedBinarySourceSha256.get(relative))
          throw new Error('Reviewed synthetic source fingerprint changed: ' + relative);
      }
      files.push(relative);
    }
  }
  return files;
}

async function copyFiles(from, to, files) {
  for (const relative of files) {
    const stat = await lstat(join(from, relative));
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error('Only regular distribution files are allowed: ' + relative);
    await mkdir(dirname(join(to, relative)), { recursive: true });
    await cp(join(from, relative), join(to, relative));
  }
}

async function collectRuntimeFiles(directory, extension, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  const collected = [];
  for (const entry of entries) {
    const relative = prefix ? prefix + '/' + entry.name : entry.name;
    const fullPath = join(directory, entry.name);
    const stat = await lstat(fullPath);
    if (stat.isSymbolicLink())
      throw new Error('Runtime source/dist symlink cannot be distributed: ' + relative);
    if (stat.isDirectory()) {
      collected.push(...(await collectRuntimeFiles(fullPath, extension, relative)));
      continue;
    }
    if (!stat.isFile()) throw new Error('Runtime entry must be a regular file: ' + relative);
    if (extension === '.ts') {
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) continue;
      collected.push(relative.slice(0, -3) + '.js');
    } else if (entry.name.endsWith(extension)) {
      collected.push(relative);
    }
  }
  return collected;
}

async function compiledRuntimeFiles(repository, component) {
  const expected = (await collectRuntimeFiles(join(repository, component, 'src'), '.ts')).sort();
  const compiled = (await collectRuntimeFiles(join(repository, component, 'dist'), '.js')).sort();
  const unexpected = compiled.filter((name) => !expected.includes(name));
  const missing = expected.filter((name) => !compiled.includes(name));
  if (!expected.length || unexpected.length || missing.length)
    throw new Error(
      'Compiled runtime inventory differs from TypeScript sources: ' +
        component +
        '; unexpected=' +
        JSON.stringify(unexpected) +
        '; missing=' +
        JSON.stringify(missing) +
        '. Rebuild clean frozen source with empty dist; do not copy development dist.',
    );
  return compiled;
}

// ditto writes UTF-8 filename bytes but omits ZIP's UTF-8 flag. Correct both
// headers without recompressing entries or changing CRCs, sizes or Unix modes.
// Validate the whole ZIP32 layout before mutating any bytes; unsupported ZIP64
// and inconsistent archives must fail rather than produce a misleading bundle.
export function correctZipUtf8Flags(archive) {
  const fail = (reason) => {
    throw new Error('Cannot mark distribution ZIP as UTF-8: ' + reason);
  };
  if (!Buffer.isBuffer(archive)) fail('expected ZIP bytes');
  const bounded = (offset, size, end = archive.length) => {
    if (offset < 0 || size < 0 || offset + size > end) fail('truncated ZIP structure');
  };
  let end = -1;
  for (let at = archive.length - 22; at >= Math.max(0, archive.length - 65557); at--) {
    if (
      archive.readUInt32LE(at) === 0x06054b50 &&
      at + 22 + archive.readUInt16LE(at + 20) === archive.length
    ) {
      end = at;
      break;
    }
  }
  if (end < 0) fail('missing end-of-central-directory record');
  const count = archive.readUInt16LE(end + 10),
    centralSize = archive.readUInt32LE(end + 12),
    centralOffset = archive.readUInt32LE(end + 16);
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff)
    fail('ZIP64 is not supported by the encoding correction');
  if (
    archive.readUInt16LE(end + 4) !== 0 ||
    archive.readUInt16LE(end + 6) !== 0 ||
    archive.readUInt16LE(end + 8) !== count ||
    centralOffset + centralSize !== end
  )
    fail('multi-disk or inconsistent central directory');
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decode = (bytes) => {
    try {
      const value = utf8.decode(bytes);
      if (!Buffer.from(value, 'utf8').equals(bytes)) fail('noncanonical UTF-8 bytes');
      return value;
    } catch {
      fail('filename or file comment is not valid UTF-8');
    }
  };
  const extra = (at, size) => {
    const limit = at + size;
    while (at < limit) {
      bounded(at, 4, limit);
      const kind = archive.readUInt16LE(at),
        length = archive.readUInt16LE(at + 2);
      bounded(at + 4, length, limit);
      if (kind === 1) fail('ZIP64 extra field is not supported');
      at += 4 + length;
    }
  };
  const entries = [],
    names = new Set();
  let cursor = centralOffset;
  for (let i = 0; i < count; i++) {
    bounded(cursor, 46, end);
    if (archive.readUInt32LE(cursor) !== 0x02014b50) fail('invalid central header');
    const flags = archive.readUInt16LE(cursor + 8),
      method = archive.readUInt16LE(cursor + 10),
      crc = archive.readUInt32LE(cursor + 16),
      compressed = archive.readUInt32LE(cursor + 20),
      uncompressed = archive.readUInt32LE(cursor + 24),
      nameLength = archive.readUInt16LE(cursor + 28),
      extraLength = archive.readUInt16LE(cursor + 30),
      commentLength = archive.readUInt16LE(cursor + 32),
      localOffset = archive.readUInt32LE(cursor + 42);
    bounded(cursor + 46, nameLength + extraLength + commentLength, end);
    if ([compressed, uncompressed, localOffset].includes(0xffffffff)) fail('ZIP64 entry');
    if (archive.readUInt16LE(cursor + 34) !== 0) fail('multi-disk entry');
    if (flags & 0x2041 || ![0, 8].includes(method)) fail('encrypted or unsupported entry');
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLength),
      path = decode(name);
    if (
      !path ||
      path.startsWith('/') ||
      /^[a-z]:/i.test(path) ||
      path.includes('\\') ||
      path.includes('\0') ||
      path.split('/').includes('..') ||
      names.has(path)
    )
      fail('unsafe or duplicate filename');
    names.add(path);
    extra(cursor + 46 + nameLength, extraLength);
    decode(
      archive.subarray(
        cursor + 46 + nameLength + extraLength,
        cursor + 46 + nameLength + extraLength + commentLength,
      ),
    );
    entries.push({
      central: cursor,
      localOffset,
      flags,
      method,
      crc,
      compressed,
      uncompressed,
      name,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (cursor !== end) fail('central directory count or size mismatch');
  cursor = 0;
  for (const entry of entries.toSorted((a, b) => a.localOffset - b.localOffset)) {
    const at = entry.localOffset;
    bounded(at, 30, centralOffset);
    if (at !== cursor || archive.readUInt32LE(at) !== 0x04034b50)
      fail('noncontiguous or invalid local header');
    if (
      archive.readUInt16LE(at + 6) !== entry.flags ||
      archive.readUInt16LE(at + 8) !== entry.method
    )
      fail('local and central flags or compression differ');
    const nameLength = archive.readUInt16LE(at + 26),
      extraLength = archive.readUInt16LE(at + 28);
    bounded(at + 30, nameLength + extraLength + entry.compressed, centralOffset);
    if (!archive.subarray(at + 30, at + 30 + nameLength).equals(entry.name))
      fail('local and central filenames differ');
    extra(at + 30 + nameLength, extraLength);
    for (const [offset, value] of [
      [14, entry.crc],
      [18, entry.compressed],
      [22, entry.uncompressed],
    ]) {
      const localValue = archive.readUInt32LE(at + offset);
      if (localValue !== value && (!(entry.flags & 8) || localValue !== 0))
        fail('local and central CRC or size mismatch');
    }
    cursor = at + 30 + nameLength + extraLength + entry.compressed;
    if (entry.flags & 8) {
      bounded(cursor, 12, centralOffset);
      if (archive.readUInt32LE(cursor) === 0x08074b50) cursor += 4;
      bounded(cursor, 12, centralOffset);
      if (
        archive.readUInt32LE(cursor) !== entry.crc ||
        archive.readUInt32LE(cursor + 4) !== entry.compressed ||
        archive.readUInt32LE(cursor + 8) !== entry.uncompressed
      )
        fail('data descriptor CRC or size mismatch');
      cursor += 12;
    }
  }
  if (cursor !== centralOffset) fail('local entries do not fill the payload section');
  for (const entry of entries) {
    archive.writeUInt16LE(entry.flags | 0x0800, entry.central + 8);
    archive.writeUInt16LE(entry.flags | 0x0800, entry.localOffset + 6);
  }
  return archive;
}

export async function packageHostConnect({
  repository,
  output,
  taskHubBundle = process.env.TASK_HUB_BUNDLE,
}) {
  if (process.platform !== 'darwin') throw new Error('Bundle builder requires macOS ditto');
  repository = resolve(repository);
  output = resolve(output);
  if (!taskHubBundle)
    throw new Error(
      'Complete package requires TASK_HUB_BUNDLE pointing to a frozen Task Hub artifact',
    );
  taskHubBundle = resolve(taskHubBundle);
  const taskHubManifest = await verifyBundle(taskHubBundle);
  const components = ['apps/host-agent', ...runtimePackages.map((name) => 'packages/' + name)];
  const compiledByComponent = new Map();
  // Validate every runtime before staging or creating an archive/fingerprint.
  for (const component of components)
    compiledByComponent.set(component, await compiledRuntimeFiles(repository, component));
  const runtimeHelpers = ['desktop-completion-notify-observer.py', 'desktop-trace-retire.py'];
  // A checked-in development resource and the bundled helper must describe the
  // same program. Refuse stale copies instead of silently replacing source bytes.
  for (const helper of runtimeHelpers) {
    const copy = join(repository, 'packages/codex-adapter/resources', helper);
    const info = await lstat(copy).catch((error) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (
      info &&
      (!info.isFile() ||
        info.isSymbolicLink() ||
        !(await readFile(copy)).equals(await readFile(join(repository, 'scripts', helper))))
    )
      throw new Error('Runtime helper source copy differs: ' + helper);
  }
  const stagingRoot = join(repository, '.local');
  await mkdir(stagingRoot, { recursive: true });
  const staging = await mkdtemp(join(stagingRoot, 'connect-package-'));
  try {
    const skill = join(staging, 'cross-host-agent-coordination');
    const program = join(skill, 'assets/codex-manage');
    await copyFiles(
      join(repository, 'skills/cross-host-agent-coordination'),
      skill,
      await sourceFiles(join(repository, 'skills/cross-host-agent-coordination')),
    );
    await copyFiles(repository, program, rootFiles);
    for (const directory of sourceRoots)
      await copyFiles(
        repository,
        program,
        await sourceFiles(join(repository, directory), directory),
      );

    const runtimeFingerprints = {};
    for (const component of components) {
      const manifest = JSON.parse(
        await readFile(join(repository, component, 'package.json'), 'utf8'),
      );
      for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
        if (
          ['apps/host-agent', 'packages/dev-preview', 'packages/service-runtime'].includes(
            component,
          ) &&
          ['bonjour-service', 'qrcode', 'ws'].includes(name)
        )
          continue;
        if (component === 'packages/codex-adapter' && name === 'smol-toml') continue;
        if (
          !runtimePackages.some((entry) => name === '@codex-manage/' + entry) ||
          !version.startsWith('workspace:')
        )
          throw new Error('Runtime dependency needs a deployment strategy: ' + name);
      }
      const dist = join(repository, component, 'dist');
      const compiled = compiledByComponent.get(component);
      await copyFiles(dist, join(program, component, 'dist'), compiled);
      const fingerprintFiles = {};
      for (const name of compiled)
        fingerprintFiles[name] = createHash('sha256')
          .update(await readFile(join(program, component, 'dist', name)))
          .digest('hex');
      runtimeFingerprints[component] = createHash('sha256')
        .update(JSON.stringify(fingerprintFiles))
        .digest('hex');
      if (component.startsWith('packages/')) {
        const deployed = join(program, 'node_modules', manifest.name);
        await copyFiles(join(program, component), deployed, ['package.json']);
        await copyFiles(dist, join(deployed, 'dist'), compiled);
        if (component === 'packages/codex-adapter') {
          await copyFiles(
            join(repository, component),
            deployed,
            await sourceFiles(join(repository, component, 'windows'), 'windows'),
          );
          const helpers = runtimeHelpers;
          for (const adapter of [join(program, component), deployed])
            await copyFiles(join(repository, 'scripts'), join(adapter, 'resources'), helpers);
        }
      }
    }
    // Copy reviewed discovery/preview dependencies and their declared dependency
    // closure. Resolve pnpm links locally; deployed files contain no host symlinks.
    const deployedVersions = new Map();
    const copyDependency = async (name, fromManifest) => {
      const require = createRequire(fromManifest);
      let manifestPath;
      try {
        manifestPath = require.resolve(name + '/package.json');
      } catch (error) {
        if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
        let directory = dirname(require.resolve(name));
        while (true) {
          const candidate = join(directory, 'package.json');
          let manifest;
          try {
            manifest = JSON.parse(await readFile(candidate, 'utf8'));
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          if (manifest?.name === name) {
            manifestPath = candidate;
            break;
          }
          const parent = dirname(directory);
          if (parent === directory)
            throw Error('Cannot locate dependency manifest: ' + name, { cause: error });
          directory = parent;
        }
      }
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (deployedVersions.has(name)) {
        if (deployedVersions.get(name) !== manifest.version)
          throw Error('Conflicting deployment dependency: ' + name);
        return;
      }
      deployedVersions.set(name, manifest.version);
      const files = [];
      const collect = async (directory, prefix = '') => {
        for (const entry of await readdir(directory)) {
          if (['node_modules', '.git', '.env', '.DS_Store'].includes(entry)) continue;
          const path = join(directory, entry),
            relative = prefix ? prefix + '/' + entry : entry;
          const stat = await lstat(path);
          if (stat.isSymbolicLink())
            throw Error('Dependency symlink cannot be distributed: ' + name);
          if (stat.isDirectory()) await collect(path, relative);
          else if (stat.isFile()) files.push(relative);
        }
      };
      await collect(dirname(manifestPath));
      await copyFiles(dirname(manifestPath), join(program, 'node_modules', name), files);
      for (const dependency of Object.keys(manifest.dependencies ?? {}))
        await copyDependency(dependency, manifestPath);
    };
    for (const name of ['bonjour-service', 'qrcode', 'ws'])
      await copyDependency(name, join(repository, 'apps/host-agent/package.json'));
    await copyDependency('smol-toml', join(repository, 'packages/codex-adapter/package.json'));
    await cp(taskHubBundle, join(skill, 'assets/task-hub'), {
      recursive: true,
      verbatimSymlinks: true,
    });
    await verifyBundle(join(skill, 'assets/task-hub'));
    // The deployment includes only compiled workspace dependencies, with no machine-local symlinks.
    const packageManifest = {
      format: 1,
      createdAt: new Date().toISOString(),
      node: '24.x',
      pnpm: '11.19.0',
      originalDesktop: {
        supportedPlatforms: ['darwin'],
        experimentalPlatforms: ['win32'],
        verifiedBuilds: { darwin: ['26.930.61225', '26.1002.52244'], win32: [] },
        versionPolicy: 'metadata-only',
        protocolPolicy: 'validated-at-runtime',
        desktopCreationPolicy: 'runtime-readiness',
        desktopAcceptancePolicy: 'report-only',
        windows: 'implemented-owner-control',
        windowsReplyPolicy: 'actual-owner',
        windowsAcceptancePolicy: 'report-only',
        windowsPublisherPolicy: 'not-checked',
        windowsPrivateStatePolicy: 'current-owner-protected-dacl-no-sacl',
        suggestions: {
          darwin: 'read-existing-native-sample-and-completion-notify',
          win32: 'read-existing-native-trace-with-current-instance-dacl-validation',
          windowsLiveAcceptance: 'pending-physical-phone-and-read-performance',
          originalDesktopTraceRequiresRestart: true,
          defaultDesktopStartupEnablesTrace: false,
          hostInstallationTraceDefault: 'platform-specific',
          hostInstallationTraceDefaults: {
            darwin: 'native-results-without-full-rollout-recording',
            win32: 'unchanged-legacy-trace-reader',
          },
          mobileAdoption: 'explicit-local-draft-only',
        },
      },
      program: 'assets/codex-manage',
      entry: 'apps/host-agent/dist/runtime-entry.js',
      includes: ['compiled-host', 'runtime-dependencies', 'full-source', 'ios-source', 'skill'],
      runtimeFingerprints,
      taskHub: {
        program: 'assets/task-hub',
        sourceSha256: taskHubManifest.sourceSha256,
        payloadSha256: taskHubManifest.payloadSha256,
        lockSha256: taskHubManifest.lockSha256,
        sourcePackageManager: taskHubManifest.sourcePackageManager,
        primaryPlatforms: taskHubManifest.primaryPlatforms,
        executorPlatforms: taskHubManifest.executorPlatforms,
        architecture: taskHubManifest.architecture,
        contractVersion: taskHubManifest.contractVersion,
        rolePolicy: 'explicit-designated-primary; executor-never-creates-database',
      },
    };
    packageManifest.includes.push(
      'task-hub-web',
      'task-hub-api',
      'task-hub-migrations',
      'task-hub-runtime-dependencies',
    );
    await writeFile(join(skill, 'bundle.json'), JSON.stringify(packageManifest, null, 2) + '\n');
    await mkdir(dirname(output), { recursive: true });
    execFileSync('/usr/bin/ditto', [
      '-c',
      '-k',
      '--norsrc',
      '--noqtn',
      '--keepParent',
      skill,
      output,
    ]);
    const archive = correctZipUtf8Flags(await readFile(output));
    await writeFile(output, archive);
    const sha256 = createHash('sha256').update(archive).digest('hex');
    await writeFile(output + '.sha256', sha256 + '  ' + output.split('/').at(-1) + '\n');
    return { archive: output, sha256, ...packageManifest };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const repository = resolve(fileURLToPath(new URL('..', import.meta.url)));
  console.log(
    JSON.stringify(
      await packageHostConnect({
        repository,
        output: join(repository, '.local/skill-distribution/codex-host-connect-complete.zip'),
      }),
      null,
      2,
    ),
  );
}
