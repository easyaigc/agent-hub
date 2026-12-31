import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { build } from 'vite';

const appRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(appRoot, '../..');
const companionRoot = join(appRoot, 'dist', 'companion');
const cliOutDir = join(companionRoot, 'cli');
const skillSrcDir = join(repoRoot, 'skills', 'agent-hub');
const skillOutDir = join(companionRoot, 'skills', 'agent-hub');

if (!existsSync(join(skillSrcDir, 'SKILL.md'))) {
  throw new Error(`Companion skill source not found: ${skillSrcDir}`);
}

// Always compile workspace runtime dependencies first so scripts/agent-hub.mjs
// never bundles stale packages/service-runtime/dist output during standalone builds.
const tscBin = join(repoRoot, 'node_modules/typescript/bin/tsc');
for (const pkg of ['packages/protocol', 'packages/service-runtime']) {
  const tsconfig = join(repoRoot, pkg, 'tsconfig.json');
  if (!existsSync(tsconfig)) {
    throw new Error(`Required workspace tsconfig missing: ${tsconfig}`);
  }
  execFileSync(process.execPath, [tscBin, '-p', tsconfig], { cwd: repoRoot, stdio: 'inherit' });
}

const nodeBuiltins = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m : `node:${m}`)),
]);

rmSync(companionRoot, { recursive: true, force: true });
mkdirSync(cliOutDir, { recursive: true });

await build({
  configFile: false,
  logLevel: 'warn',
  ssr: {
    noExternal: true,
    target: 'node',
  },
  build: {
    outDir: cliOutDir,
    emptyOutDir: true,
    sourcemap: false,
    minify: false,
    ssr: resolve(repoRoot, 'scripts/agent-hub.mjs'),
    rollupOptions: {
      external: (id) => nodeBuiltins.has(id),
      output: {
        format: 'es',
        entryFileNames: 'agent-hub.mjs',
      },
    },
  },
});

const bundledCliPath = join(cliOutDir, 'agent-hub.mjs');
const bundledCliRaw = readFileSync(bundledCliPath, 'utf8');
const bundledCliWithShebang = bundledCliRaw.startsWith('#!')
  ? bundledCliRaw
  : `#!/usr/bin/env node\n${bundledCliRaw}`;
writeFileSync(bundledCliPath, bundledCliWithShebang, { mode: 0o755 });

mkdirSync(join(companionRoot, 'skills'), { recursive: true });
cpSync(skillSrcDir, skillOutDir, { recursive: true });
rmSync(join(skillOutDir, '.agent-hub-skill-meta.json'), { force: true });

for (const requiredRel of [
  'SKILL.md',
  'agents/openai.yaml',
  'references/cli-reference.md',
  'references/setup-and-grants.md',
]) {
  const expectedPath = join(skillOutDir, requiredRel);
  if (!existsSync(expectedPath)) {
    throw new Error(`Bundled companion skill is missing required file: ${expectedPath}`);
  }
}

// The standalone coordination skill has a separate lifecycle. Never bundle its
// assets (installed Host programs, state, or embedded checkouts) into the GUI.
const coordination = join(repoRoot, 'skills', 'cross-host-agent-coordination');
const migration = join(companionRoot, 'coordination');
for (const entry of [
  'SKILL.md',
  'agents/openai.yaml',
  'references',
  'scripts/contact-host.mjs',
  'scripts/transfer-host.mjs',
]) {
  cpSync(join(coordination, entry), join(migration, entry), { recursive: true });
}

function computeDirDigest(dir) {
  const hash = createHash('sha256');
  const files = [];
  const walk = (cur) => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const e of entries) {
      if (e.name === '.DS_Store' || e.name === '.agent-hub-skill-meta.json') continue;
      const full = join(cur, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) files.push(full);
    }
  };
  walk(dir);
  for (const f of files) {
    hash.update(`file:${relative(dir, f).split('\\').join('/')}\0`);
    hash.update(readFileSync(f));
    hash.update('\0');
  }
  return hash.digest('hex');
}

const cliSha256 = createHash('sha256').update(readFileSync(bundledCliPath)).digest('hex');
const skillDigest = computeDirDigest(skillOutDir);
const cliVersionMatch = bundledCliRaw.match(/AGENT_HUB_CLI_VERSION\s*=\s*["']([^"']+)["']/);
if (!cliVersionMatch?.[1]) {
  throw new Error('Failed to extract AGENT_HUB_CLI_VERSION from bundled companion CLI');
}
const cliVersion = cliVersionMatch[1];

writeFileSync(
  join(companionRoot, 'manifest.json'),
  JSON.stringify(
    {
      schemaVersion: 1,
      cliVersion,
      cliSha256,
      skillName: 'agent-hub',
      skillDigest,
      coordinationDigest: computeDirDigest(migration),
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ) + '\n',
  'utf8',
);

console.log(
  JSON.stringify({
    companionRoot,
    cliVersion,
    cliBytes: readFileSync(bundledCliPath).length,
    cliSha256: cliSha256.slice(0, 16),
    skillDigest: skillDigest.slice(0, 16),
  }),
);
