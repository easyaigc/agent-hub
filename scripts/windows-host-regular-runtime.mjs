import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  existsSync,
} from 'node:fs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};
const components = [
  'apps/host-agent',
  ...['codex-adapter', 'protocol', 'service-runtime', 'notification-runtime', 'dev-preview'].map(
    (name) => 'packages/' + name,
  ),
];
const resourceHelpers = ['desktop-completion-notify-observer.py', 'desktop-trace-retire.py'];
const safeName = (name) =>
  /^[a-zA-Z0-9@._/-]+$/.test(name) &&
  !name.startsWith('/') &&
  name.split('/').every((part) => part && part !== '.' && part !== '..');

function regularBytes(path, maximum = 128 * 1024 * 1024, allowSourceHardlinks = false) {
  let cursor = resolve(path);
  for (;;) {
    if (lstatSync(cursor).isSymbolicLink()) fail('HOST_RUNTIME_REPARSE');
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (!allowSourceHardlinks && stat.nlink !== 1) || stat.size > maximum)
    fail('HOST_RUNTIME_FILE_REJECTED');
  const bytes = readFileSync(path);
  if (bytes.length !== stat.size) fail('HOST_RUNTIME_FILE_CHANGED');
  return bytes;
}

// Only the build needs the PE reader. Installed Hosts verify their existing
// inventory without loading build dependencies or rewriting old manifests.
export function windowsNodeVersion(bytes, managed = false) {
  const { NtExecutable, NtExecutableResource, Resource } = createRequire(import.meta.url)(
    'resedit',
  );
  let image, versions;
  try {
    // Read signed images without generating a new executable. Authenticode
    // validation remains a separate release check.
    image = NtExecutable.from(bytes, { ignoreCert: true });
    versions = Resource.VersionInfo.fromEntries(NtExecutableResource.from(image).entries);
  } catch {
    fail('HOST_RUNTIME_NODE_IMAGE_INVALID');
  }
  if (managed && (image.is32bit() || image.newHeader.fileHeader.machine !== 0x8664))
    fail('HOST_RUNTIME_NODE_X64_REQUIRED');
  if (!versions.length) fail('HOST_RUNTIME_NODE_VERSION_INVALID');
  const { fileVersionMS: ms, fileVersionLS: ls } = versions[0].fixedInfo;
  const version = [ms >>> 16, ms & 0xffff, ls >>> 16].join('.');
  for (const info of versions) {
    const fixed = info.fixedInfo;
    const languages = info.getAllLanguagesForStringValues();
    if (
      !languages.length ||
      (ls & 0xffff) !== 0 ||
      fixed.fileVersionMS !== ms ||
      fixed.fileVersionLS !== ls ||
      fixed.productVersionMS !== ms ||
      fixed.productVersionLS !== ls
    )
      fail('HOST_RUNTIME_NODE_VERSION_INVALID');
    for (const lang of languages) {
      const strings = info.getStringValues(lang);
      const matches = (value) => value === version || value === version + '.0';
      if (
        strings.ProductName !== 'Node.js' ||
        strings.OriginalFilename?.toLowerCase() !== 'node.exe' ||
        !matches(strings.FileVersion) ||
        !matches(strings.ProductVersion)
      )
        fail('HOST_RUNTIME_NODE_VERSION_INVALID');
    }
  }
  const node = 'v' + version;
  if (managed && !matchesManagerNode(node)) {
    const code = 'HOST_RUNTIME_NODE_VERSION_MISMATCH';
    throw Object.assign(
      new Error(
        `${code} (bin/node.exe ${node}, builder ${process.version}, expected matching Node 24 x64)`,
      ),
      { code },
    );
  }
  return node;
}

function matchesManagerNode(version) {
  return process.version.startsWith('v24.') && version === process.version;
}

function walk(directory, prefix = '') {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    const path = join(directory, entry.name);
    if (lstatSync(path).isSymbolicLink()) fail('HOST_RUNTIME_REPARSE');
    if (entry.isDirectory()) result.push(...walk(path, name + '/'));
    else if (entry.isFile()) result.push(name);
    else fail('HOST_RUNTIME_FILE_REJECTED');
  }
  return result.sort();
}

// Match the existing distribution gate: each non-declaration TS source under src/
// emits a matching JS module at the same relative path under dist/.
export function regularCompiledFiles(repository, component) {
  const sources = walk(join(repository, component, 'src'));
  const expected = sources
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map((name) => name.slice(0, -3) + '.js')
    .sort();
  const compiled = walk(join(repository, component, 'dist'));
  const modules = compiled.filter((name) => name.endsWith('.js'));
  if (!expected.length || JSON.stringify(modules) !== JSON.stringify(expected))
    fail('HOST_RUNTIME_COMPILED_INVENTORY_CHANGED');
  return compiled;
}

/** Collect the actual compiled closure; never include configuration or state. */
export function collectRegularRuntime(
  repository,
  nodeExecutable,
  managerVersion,
  nativeHelpersDir,
) {
  repository = resolve(repository);
  const git = (...args) =>
    execFileSync('git', args, { cwd: repository, encoding: 'utf8', windowsHide: true });
  if (git('status', '--porcelain=v1', '--untracked-files=all').trim())
    fail('HOST_RUNTIME_SOURCE_DIRTY');
  const sourceCommit = git('rev-parse', 'HEAD').trim();
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) fail('HOST_RUNTIME_SOURCE_REJECTED');
  const nodeBytes = regularBytes(nodeExecutable);
  const node = windowsNodeVersion(nodeBytes, Boolean(managerVersion));
  const files = new Map();
  const add = (name, bytes) => {
    if (!safeName(name) || files.has(name)) fail('HOST_RUNTIME_NAME_REJECTED');
    files.set(name, bytes);
  };
  const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
  for (const name of tracked) {
    if (
      ['package.json', 'LICENSE', 'pnpm-lock.yaml'].includes(name) ||
      name.startsWith('scripts/') ||
      name.startsWith('packages/codex-adapter/windows/')
    )
      add(name, regularBytes(join(repository, name)));
  }
  const versions = new Map();
  const copyDependency = (name, fromManifest) => {
    const require = createRequire(fromManifest);
    let manifestPath;
    try {
      manifestPath = require.resolve(name + '/package.json');
    } catch (error) {
      if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
      let directory = dirname(require.resolve(name));
      for (;;) {
        const candidate = join(directory, 'package.json');
        if (existsSync(candidate) && JSON.parse(readFileSync(candidate, 'utf8')).name === name) {
          manifestPath = candidate;
          break;
        }
        const parent = dirname(directory);
        if (parent === directory) fail('HOST_RUNTIME_DEPENDENCY_MANIFEST_MISSING');
        directory = parent;
      }
    }
    // pnpm resolves the link here. Only the package's real regular files are
    // copied; no links or another package manager are deployed.
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (versions.has(name)) {
      if (versions.get(name) !== manifest.version) fail('HOST_RUNTIME_DEPENDENCY_CONFLICT');
      return;
    }
    versions.set(name, manifest.version);
    const directory = dirname(manifestPath);
    const visit = (at, prefix = '') => {
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        if (['node_modules', '.git', '.env', '.DS_Store'].includes(entry.name)) continue;
        const path = join(at, entry.name);
        const child = prefix + entry.name;
        if (lstatSync(path).isSymbolicLink()) fail('HOST_RUNTIME_DEPENDENCY_REPARSE');
        if (entry.isDirectory()) visit(path, child + '/');
        else if (entry.isFile())
          // pnpm's store uses hardlinks. Read/hash those source bytes, then
          // create independent files; deployed inventory still requires nlink=1.
          add('node_modules/' + name + '/' + child, regularBytes(path, undefined, true));
        else fail('HOST_RUNTIME_DEPENDENCY_FILE_REJECTED');
      }
    };
    visit(directory);
    for (const dependency of Object.keys(manifest.dependencies ?? {}))
      copyDependency(dependency, manifestPath);
  };
  for (const component of components) {
    const manifestBytes = regularBytes(join(repository, component, 'package.json'));
    const manifest = JSON.parse(manifestBytes);
    if (component === 'apps/host-agent' && managerVersion) {
      add(
        component + '/package.json',
        Buffer.from(JSON.stringify({ ...manifest, version: managerVersion })),
      );
      add(
        component + '/dist/manager-version.json',
        Buffer.from(JSON.stringify({ managerVersion })),
      );
    } else add(component + '/package.json', manifestBytes);
    const compiled = regularCompiledFiles(repository, component);
    if (!compiled.includes(component === 'apps/host-agent' ? 'runtime-entry.js' : 'index.js'))
      fail('HOST_RUNTIME_BUILD_MISSING');
    for (const name of compiled)
      add(component + '/dist/' + name, regularBytes(join(repository, component, 'dist', name)));
    for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
      if (
        (component === 'apps/host-agent' &&
          ['bonjour-service', 'qrcode', 'ws'].includes(dependency)) ||
        (component === 'packages/dev-preview' && dependency === 'ws') ||
        (component === 'packages/service-runtime' && dependency === 'ws' && version === '8.18.3') ||
        (component === 'packages/codex-adapter' && dependency === 'smol-toml')
      ) {
        copyDependency(dependency, join(repository, component, 'package.json'));
      } else if (
        !components.some((c) => c === 'packages/' + dependency.replace('@codex-manage/', '')) ||
        !version.startsWith('workspace:')
      )
        fail('HOST_RUNTIME_DEPENDENCY_UNREVIEWED');
    }
    if (component.startsWith('packages/')) {
      const deployed = 'node_modules/' + manifest.name;
      add(deployed + '/package.json', manifestBytes);
      for (const name of compiled)
        add(deployed + '/dist/' + name, files.get(component + '/dist/' + name));
      if (component === 'packages/codex-adapter') {
        for (const name of tracked.filter((n) => n.startsWith(component + '/windows/')))
          add(deployed + name.slice(component.length), files.get(name));
        for (const helper of resourceHelpers) {
          const bytes = files.get('scripts/' + helper);
          if (!bytes) fail('HOST_RUNTIME_RESOURCE_MISSING');
          for (const root of [component, deployed]) add(root + '/resources/' + helper, bytes);
        }
      }
    }
  }
  if (
    versions.get('bonjour-service') !== '1.4.4' ||
    versions.get('qrcode') !== '1.5.4' ||
    versions.get('ws') !== '8.18.3' ||
    versions.get('smol-toml') !== '1.9.1'
  )
    fail('HOST_RUNTIME_DEPENDENCY_VERSION_CHANGED');
  add('bin/node.exe', nodeBytes);
  if (nativeHelpersDir) {
    for (const helperName of ['agent-hub-win-helper.exe', 'agent-hub-win-launcher.exe']) {
      const helperPath = join(nativeHelpersDir, helperName);
      if (existsSync(helperPath)) {
        add('bin/' + helperName, regularBytes(helperPath));
      }
    }
  }
  const inventory = Object.fromEntries(
    [...files]
      .sort(([a], [b]) => a.localeCompare(b, 'en'))
      .map(([name, bytes]) => [name, { bytes: bytes.length, sha256: digest(bytes) }]),
  );
  const manifest = {
    format: 'windows-host-regular-runtime-v1',
    sourceCommit,
    node,
    dependencies: Object.fromEntries([...versions].sort()),
    files: inventory,
  };
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n');
  return { manifest, bytes, sha256: digest(bytes), files };
}

export function verifyRegularRuntime(directory, expectedSha256) {
  const bytes = regularBytes(join(directory, 'runtime-manifest.json'), 2 * 1024 * 1024);
  if (!/^[a-f0-9]{64}$/.test(expectedSha256) || digest(bytes) !== expectedSha256)
    fail('HOST_RUNTIME_MANIFEST_CHANGED');
  const manifest = JSON.parse(bytes);
  if (
    manifest.format !== 'windows-host-regular-runtime-v1' ||
    !/^[a-f0-9]{40}$/.test(manifest.sourceCommit ?? '') ||
    !manifest.files ||
    Object.keys(manifest.files).length > 20000
  )
    fail('HOST_RUNTIME_MANIFEST_REJECTED');
  const names = Object.keys(manifest.files);
  if (
    !names.includes('bin/node.exe') ||
    !names.includes('scripts/windows-desktop-worker.mjs') ||
    !names.includes('apps/host-agent/dist/runtime-entry.js') ||
    JSON.stringify(walk(directory).sort()) !==
      JSON.stringify([...names, 'runtime-manifest.json'].sort())
  )
    fail('HOST_RUNTIME_INVENTORY_CHANGED');
  for (const name of names) {
    if (!safeName(name)) fail('HOST_RUNTIME_NAME_REJECTED');
    const entry = manifest.files[name];
    const actual = regularBytes(join(directory, name));
    if (actual.length !== entry.bytes || digest(actual) !== entry.sha256)
      fail('HOST_RUNTIME_FILE_CHANGED');
  }
  return manifest;
}

// The Manager runs this check inside the candidate's own bin/node.exe.
// Never compare the old installation or a rollback target to the new process.
export function verifyManagerRuntime(directory, expectedSha256) {
  const manifest = verifyRegularRuntime(directory, expectedSha256);
  if (!matchesManagerNode(manifest.node)) fail('HOST_RUNTIME_NODE_VERSION_MISMATCH');
  return manifest;
}

// Creation is confined to a new runtime child of an existing private operation
// directory. Formal activation separately checks native handles, ACLs and the
// exact manifest. This command never changes the installed service or identity.
export function freezeRegularRuntime(
  repository,
  nodeExecutable,
  operationDirectory,
  managerVersion,
  nativeHelpersDir,
) {
  const relativePath = relative(
    resolve(operationDirectory),
    resolve(operationDirectory, 'runtime'),
  );
  if (relativePath !== 'runtime') fail('HOST_RUNTIME_DESTINATION_REJECTED');
  const target = join(operationDirectory, 'runtime');
  if (!lstatSync(operationDirectory).isDirectory() || existsSync(target))
    fail('HOST_RUNTIME_DESTINATION_EXISTS');
  const collected = collectRegularRuntime(
    repository,
    nodeExecutable,
    managerVersion,
    nativeHelpersDir,
  );
  mkdirSync(target);
  for (const [name, bytes] of collected.files) {
    const path = join(target, ...name.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: 'wx' });
  }
  writeFileSync(join(target, 'runtime-manifest.json'), collected.bytes, { flag: 'wx' });
  verifyRegularRuntime(target, collected.sha256);
  return { sourceCommit: collected.manifest.sourceCommit, sha256: collected.sha256, target };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 5 || process.argv[2] !== 'freeze')
    fail('HOST_RUNTIME_ARGUMENTS_REJECTED');
  const here = fileURLToPath(new URL('..', import.meta.url));
  console.log(JSON.stringify(freezeRegularRuntime(here, process.argv[3], process.argv[4])));
}
