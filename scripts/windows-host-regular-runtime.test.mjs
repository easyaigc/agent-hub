import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, rmSync, linkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';
import {
  collectRegularRuntime,
  regularCompiledFiles,
  verifyManagerRuntime,
  verifyRegularRuntime,
  windowsNodeVersion,
} from './windows-host-regular-runtime.mjs';
import {
  applyProtectedHostEnvironment,
  protectedHostProgram,
} from './windows-host-regular-layout.mjs';
import { validateWindowsHostEnvironment } from './windows-host-environment.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function nodeImage(version, { product = version, x86 = false, strings = {} } = {}) {
  const image = NtExecutable.createEmpty(x86, false);
  const resources = NtExecutableResource.from(image);
  const info = Resource.VersionInfo.createEmpty();
  info.setFileVersion(version, 1033);
  info.setProductVersion(product, 1033);
  info.setStringValues(
    { lang: 1033, codepage: 1200 },
    { ProductName: 'Node.js', OriginalFilename: 'node.exe', ...strings },
  );
  info.outputToResourceEntries(resources.entries);
  resources.outputResource(image);
  return Buffer.from(image.generate());
}

test('Manager requires a Windows x64 Node matching the builder down to the patch', () => {
  const version = process.versions.node;
  assert.equal(windowsNodeVersion(nodeImage(version), true), process.version);
  const [major, minor, patch] = version.split('.');
  for (const wrong of ['22.22.0', [major, minor, Number(patch) + 1].join('.')]) {
    assert.throws(() => windowsNodeVersion(nodeImage(wrong), true), {
      code: 'HOST_RUNTIME_NODE_VERSION_MISMATCH',
    });
  }
  assert.throws(() => windowsNodeVersion(nodeImage(version, { x86: true }), true), {
    code: 'HOST_RUNTIME_NODE_X64_REQUIRED',
  });
});

test('rejects a malformed image and inconsistent fixed or displayed PE versions', () => {
  assert.throws(() => windowsNodeVersion(Buffer.from('MZ')), {
    code: 'HOST_RUNTIME_NODE_IMAGE_INVALID',
  });
  for (const options of [
    { product: '22.22.0' },
    { strings: { FileVersion: '22.22.0' } },
    { strings: { ProductName: 'Other program' } },
  ]) {
    assert.throws(() => windowsNodeVersion(nodeImage('24.19.0', options)), {
      code: 'HOST_RUNTIME_NODE_VERSION_INVALID',
    });
  }
});

test('frozen runtime includes dev-preview and service-runtime with their pinned ws dependency from a clean source', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'regular-runtime-closure-')));
  const repository = join(root, 'source');
  mkdirSync(repository);
  const write = (name, value) => {
    const target = join(repository, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const components = [
    'codex-adapter',
    'protocol',
    'service-runtime',
    'notification-runtime',
    'dev-preview',
  ];
  try {
    write('.gitignore', 'node_modules/\ndist/\n');
    write('package.json', { private: true, type: 'module' });
    write('LICENSE', 'Synthetic fixture.\n');
    write('pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    write('scripts/desktop-completion-notify-observer.py', '# synthetic helper\n');
    write('scripts/desktop-trace-retire.py', '# synthetic helper\n');
    for (const component of ['host-agent', ...components]) {
      const directory = component === 'host-agent' ? 'apps/' + component : 'packages/' + component;
      let dependencies = {};
      if (component === 'host-agent') {
        dependencies = Object.fromEntries(
          components.map((name) => ['@codex-manage/' + name, 'workspace:*']),
        );
        Object.assign(dependencies, { 'bonjour-service': '1.4.4', qrcode: '1.5.4', ws: '8.18.3' });
      } else if (component === 'codex-adapter') {
        dependencies = { 'smol-toml': 'catalog:' };
      } else if (component === 'dev-preview' || component === 'service-runtime') {
        dependencies = { '@codex-manage/protocol': 'workspace:*', ws: '8.18.3' };
      }
      write(directory + '/package.json', {
        name: '@codex-manage/' + component,
        type: 'module',
        dependencies,
      });
      const entry = component === 'host-agent' ? 'runtime-entry' : 'index';
      write(directory + '/src/' + entry + '.ts', 'export const fixture = true;\n');
      write(directory + '/dist/' + entry + '.js', 'export const fixture = true;\n');
    }
    for (const [name, version] of Object.entries({
      'bonjour-service': '1.4.4',
      qrcode: '1.5.4',
      ws: '8.18.3',
      'smol-toml': '1.9.1',
    })) {
      write('node_modules/' + name + '/package.json', { name, version, main: 'index.js' });
      write('node_modules/' + name + '/index.js', 'module.exports = {};\n');
    }
    const git = (...args) => execFileSync('git', args, { cwd: repository, stdio: 'pipe' });
    git('init', '--quiet');
    git('add', '.');
    git(
      '-c',
      'user.name=Runtime Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'Synthetic runtime closure',
    );
    const node = join(root, 'node.exe');
    const target = nodeImage('22.22.0');
    writeFileSync(node, target);
    assert.throws(() => collectRegularRuntime(repository, node, '0.1.15'), {
      code: 'HOST_RUNTIME_NODE_VERSION_MISMATCH',
    });
    const collected = collectRegularRuntime(repository, node);
    assert.equal(collected.manifest.node, 'v22.22.0');
    assert.equal(collected.manifest.files['bin/node.exe'].sha256, sha(target));
    assert(collected.files.has('packages/dev-preview/dist/index.js'));
    assert(collected.files.has('node_modules/@codex-manage/dev-preview/dist/index.js'));
    assert(collected.files.has('node_modules/ws/index.js'));
    assert.equal(
      JSON.parse(collected.files.get('node_modules/@codex-manage/service-runtime/package.json'))
        .dependencies.ws,
      '8.18.3',
    );
    assert.equal(collected.manifest.dependencies.ws, '8.18.3');
    write('node_modules/ws/package.json', { name: 'ws', version: '8.18.4', main: 'index.js' });
    assert.throws(() => collectRegularRuntime(repository, node), {
      code: 'HOST_RUNTIME_DEPENDENCY_VERSION_CHANGED',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('frozen runtime refuses stale, missing and nested emitted modules before collecting a closure', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'regular-runtime-source-')));
  const component = 'packages/codex-adapter';
  const source = join(root, component, 'src');
  const output = join(root, component, 'dist');
  try {
    mkdirSync(source, { recursive: true });
    mkdirSync(output, { recursive: true });
    writeFileSync(join(source, 'index.ts'), 'export const value = 1;');
    writeFileSync(join(source, 'types.d.ts'), 'export declare const value: number;');
    writeFileSync(join(output, 'index.js'), 'export const value = 1;');
    writeFileSync(join(output, 'index.d.ts'), 'export declare const value: number;');
    assert.deepEqual(regularCompiledFiles(root, component), ['index.d.ts', 'index.js']);
    const rejected = () =>
      assert.throws(() => regularCompiledFiles(root, component), {
        code: 'HOST_RUNTIME_COMPILED_INVENTORY_CHANGED',
      });
    writeFileSync(join(output, 'orphan.js'), 'export const stale = true;');
    rejected();
    rmSync(join(output, 'orphan.js'));
    rmSync(join(output, 'index.js'));
    rejected();
    writeFileSync(join(output, 'index.js'), 'export const value = 1;');
    mkdirSync(join(output, 'nested'));
    writeFileSync(join(output, 'nested', 'index.js'), 'unexpected nested output');
    rejected();
    rmSync(join(output, 'nested'), { recursive: true });
    mkdirSync(join(source, 'nested'));
    writeFileSync(join(source, 'nested', 'index.ts'), 'export const nested = 1;');
    rejected();
    mkdirSync(join(output, 'nested'));
    writeFileSync(join(output, 'nested', 'index.js'), 'export const nested = 1;');
    assert.deepEqual(regularCompiledFiles(root, component), [
      'index.d.ts',
      'index.js',
      'nested/index.js',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('protected deployment selects Host-only environment before config; ordinary deployments remain valid', () => {
  const profile = join(tmpdir(), 'private-user');
  const program = join(profile, '.config/agent-hub/windows-host-v1/programs', 'a'.repeat(64));
  const original = {
    CODEX_CLI_PATH: 'original-desktop',
    CODEX_DESKTOP_SUGGESTION_OBSERVER: '1',
    CODEX_DESKTOP_TRACE_RETENTION: '1',
    CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG: 'old-research',
  };
  const child = { ...original };
  assert.equal(applyProtectedHostEnvironment(program, child, profile), true);
  assert.equal(child.CODEX_CLI_PATH, original.CODEX_CLI_PATH);
  assert.equal(child.CODEX_MANAGE_WINDOWS_NATIVE_STORAGE, 'profile-v1');
  assert.equal(child.CODEX_DESKTOP_SUGGESTION_OBSERVER, '0');
  assert.equal(child.CODEX_DESKTOP_TRACE_RETENTION, '0');
  assert.equal(child.CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG, undefined);
  assert.equal(original.CODEX_DESKTOP_SUGGESTION_OBSERVER, '1');
  const legacy = { ...original };
  assert.equal(applyProtectedHostEnvironment(join(profile, 'legacy'), legacy, profile), false);
  assert.deepEqual(legacy, original);
  assert.throws(() => protectedHostProgram(join(program, 'nested'), profile));
  assert.throws(() => protectedHostProgram(dirname(program), profile));
  validateWindowsHostEnvironment({
    environment: {
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      CODEX_MANAGE_WINDOWS_NATIVE_STORAGE: 'profile-v1',
    },
  });
  assert.throws(() =>
    validateWindowsHostEnvironment({
      environment: {
        CODEX_RUNTIME_MODE: 'desktop-runtime',
        CODEX_MANAGE_WINDOWS_NATIVE_STORAGE: 'arbitrary',
      },
    }),
  );
});

test('only the Manager candidate must match the running Node, while all inventories reject substitutions', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'regular-runtime-')));
  const names = [
    'bin/node.exe',
    'scripts/windows-desktop-worker.mjs',
    'apps/host-agent/dist/runtime-entry.js',
  ];
  const content = Buffer.from('synthetic non-executable fixture');
  try {
    for (const name of names) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    const value = {
      format: 'windows-host-regular-runtime-v1',
      sourceCommit: 'a'.repeat(40),
      node: 'v22.22.0',
      files: Object.fromEntries(
        names.map((name) => [name, { bytes: content.length, sha256: sha(content) }]),
      ),
    };
    const publish = () => {
      const bytes = Buffer.from(JSON.stringify(value));
      writeFileSync(join(root, 'runtime-manifest.json'), bytes);
      return sha(bytes);
    };
    let expected = publish();
    assert.equal(verifyRegularRuntime(root, expected).sourceCommit, value.sourceCommit);
    assert.throws(() => verifyManagerRuntime(root, expected), {
      code: 'HOST_RUNTIME_NODE_VERSION_MISMATCH',
    });
    value.node = process.version;
    expected = publish();
    assert.equal(verifyManagerRuntime(root, expected).node, process.version);
    writeFileSync(join(root, 'unlisted.cjs'), 'unexpected');
    assert.throws(() => verifyRegularRuntime(root, expected));
    rmSync(join(root, 'unlisted.cjs'));
    linkSync(join(root, names[0]), join(root, 'second-link'));
    assert.throws(() => verifyRegularRuntime(root, expected));
    rmSync(join(root, 'second-link'));
    writeFileSync(join(root, names[0]), 'replacement');
    assert.throws(() => verifyRegularRuntime(root, expected));
    writeFileSync(join(root, names[0]), content);
    value.files['../escape'] = { bytes: 0, sha256: sha('') };
    expected = publish();
    assert.throws(() => verifyRegularRuntime(root, expected));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
