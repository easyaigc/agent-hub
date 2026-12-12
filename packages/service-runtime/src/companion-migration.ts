import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const legacy = 'codex-host-connect';
const coordination = 'cross-host-agent-coordination';
const start = '<!-- agent-hub-cross-host:v1:start -->';
const end = '<!-- agent-hub-cross-host:v1:end -->';

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

// Check every parent, including dangling links and Windows junctions. A home
// directory can itself be redirected (e.g. /var -> /private/var on macOS).
export function ordinaryPath(home: string, file: string): boolean {
  if (!inside(home, file)) return false;
  let current = resolve(home);
  for (const part of relative(home, file).split(sep)) {
    current = join(current, part);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (!st) break;
    if (
      st.isSymbolicLink() ||
      (typeof process.getuid === 'function' && st.uid !== process.getuid())
    )
      return false;
    if (current !== resolve(file) && !st.isDirectory()) return false;
  }
  return true;
}

function managedText(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.nlink !== 1 || st.size > 2 * 1024 * 1024) throw Error('unsafe file');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

function replaceFile(home: string, file: string, previous: string | null, next: string) {
  const parent = dirname(file);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tmp = join(parent, '.agent-hub-' + randomUUID() + '.tmp');
  const mode = previous === null ? 0o600 : lstatSync(file).mode & 0o700;
  try {
    writeFileSync(tmp, next, { flag: 'wx', mode: mode || 0o600 });
    if (!ordinaryPath(home, file) || managedText(file) !== previous)
      throw Error('changed during migration');
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function skillMatches(text: string | null, name: string) {
  return (
    text?.match(/^---\r?\nname:\s*['"]?([\w-]+)['"]?\s*$/m)?.[1] === name &&
    (text.includes('contact-host.mjs') || text.includes('Agent Hub'))
  );
}

function policyText(current: string, policy: string) {
  const from = current.indexOf(start);
  const to = current.indexOf(end);
  if (from === -1 && to === -1) return current;
  if (
    from < 0 ||
    to < from ||
    from !== current.lastIndexOf(start) ||
    to !== current.lastIndexOf(end)
  )
    throw Error('invalid policy markers');
  const existing = current.slice(from, to + end.length);
  if (
    existing.includes('<!--', start.length) &&
    existing.indexOf('<!--', start.length) !== existing.length - end.length
  )
    throw Error('nested policy');
  const replacement = policy.trim().replace(/\r?\n/g, existing.includes('\r\n') ? '\r\n' : '\n');
  return current.slice(0, from) + replacement + current.slice(to + end.length);
}

export function reconcileCoordination(
  home: string,
  sourceDir: string,
  roots: string[],
  apply: boolean,
) {
  const source = join(sourceDir, 'coordination');
  const blocked: string[] = [];
  let pending = false;
  const attempt = (file: string, fn: () => void) => {
    try {
      if (!ordinaryPath(home, file)) throw Error('unsafe path');
      fn();
    } catch {
      blocked.push(relative(home, file));
    }
  };
  const update = (file: string, next: string, old: string | null) => {
    if (old === next) return;
    pending = true;
    if (!apply) return;
    // Preserve recoverable prior managed content, never copy the surrounding
    // AGENTS.md, unrelated user rules or connection data to a backup directory.
    if (old !== null) {
      const section = old.includes(start)
        ? old.slice(old.indexOf(start), old.indexOf(end) + end.length)
        : old;
      const backup = join(
        home,
        '.config',
        'agent-hub',
        'backups',
        'skill-migration',
        relative(home, file) + '.previous',
      );
      if (!ordinaryPath(home, backup)) throw Error('unsafe backup');
      if (managedText(backup) === null) replaceFile(home, backup, null, section);
    }
    replaceFile(home, file, old, next);
  };
  const read = (name: string) => readFileSync(join(source, name), 'utf8');
  const policy = read('references/cross-host-policy.md');
  if (!policy.startsWith(start) || !policy.trimEnd().endsWith(end))
    throw Error('INVALID_BUNDLED_POLICY');
  // Only replace an existing tagged section. Do not opt unrelated installations
  // into global instructions, or rewrite personal rules around the section.
  for (const name of [
    '.codex/AGENTS.md',
    '.agents/AGENTS.md',
    '.gemini/GEMINI.md',
    '.gemini/antigravity/GEMINI.md',
    '.claude/CLAUDE.md',
    '.config/agent-hub/cross-host-policy.txt',
  ]) {
    const path = join(home, name);
    attempt(path, () => {
      const old = managedText(path);
      if (old === null) return;
      if (name.endsWith('cross-host-policy.txt') && !old.includes(start))
        throw Error('unknown policy');
      update(path, policyText(old, policy), old);
    });
  }
  for (const [name, ref, signature] of [
    ['coordination-guide.txt', 'references/coordination-guide.md', /^# Agent Hub .*协调/],
    ['contact-host.mjs', 'scripts/contact-host.mjs', /EXPLICIT_HOST_ID_REQUIRED/],
    ['transfer-host.mjs', 'scripts/transfer-host.mjs', /contact-host\.mjs/],
  ] as const) {
    const path = join(home, '.config', 'agent-hub', name);
    attempt(path, () => {
      const old = managedText(path);
      if (old === null) return;
      if (!signature.test(old)) throw Error('unknown helper');
      update(path, read(ref), old);
    });
  }

  // Never copy or relocate an installed program. Only update the known skill
  // files, leaving assets, runtime state, other scripts and custom files intact.
  const files = [
    'agents/openai.yaml',
    'scripts/contact-host.mjs',
    'scripts/transfer-host.mjs',
    ...readdirSync(join(source, 'references'))
      .filter((n) => n.endsWith('.md'))
      .map((n) => 'references/' + n),
    'SKILL.md',
  ];
  const retire = (path: string, name: string) => {
    if (!ordinaryPath(home, path)) throw Error('unsafe entry');
    const old = managedText(path);
    if (old === null) return;
    if (!skillMatches(old, name)) throw Error('unknown entry');
    pending = true;
    if (apply) renameSync(path, join(dirname(path), 'SKILL.md.retired-' + randomUUID()));
  };
  for (const root of roots) {
    const dir = join(root, 'skills');
    const oldDir = join(dir, legacy);
    const currentDir = join(dir, coordination);
    attempt(dir, () => {
      const oldStat = lstatSync(oldDir, { throwIfNoEntry: false });
      const linked = oldStat?.isSymbolicLink();
      if (linked) {
        // A versioned deployment alias may be detached, but its target must
        // stay intact. Never traverse arbitrary links or edit a linked runtime.
        const dest = realpathSync(oldDir);
        const shared = join(realpathSync(home), '.local', 'share');
        const windowsLocal = join(realpathSync(home), 'AppData', 'Local');
        if (
          !(inside(shared, dest) || (process.platform === 'win32' && inside(windowsLocal, dest))) ||
          !ordinaryPath(realpathSync(home), join(dest, 'SKILL.md')) ||
          !skillMatches(managedText(join(dest, 'SKILL.md')), legacy)
        )
          throw Error('unknown alias');
      } else if (!ordinaryPath(home, join(oldDir, 'SKILL.md'))) throw Error('unsafe legacy path');
      const old = managedText(join(oldDir, 'SKILL.md'));
      if (old !== null && !skillMatches(old, legacy)) throw Error('unknown legacy skill');
      if (!ordinaryPath(home, join(currentDir, 'SKILL.md'))) throw Error('unsafe deployment skill');
      const current = managedText(join(currentDir, 'SKILL.md'));
      if (current !== null && !skillMatches(current, coordination))
        throw Error('unknown deployment skill');
      if (current !== null || old !== null) {
        for (const file of files) {
          const path = join(currentDir, file);
          if (!ordinaryPath(home, path)) throw Error('unsafe file');
          update(path, read(file), managedText(path));
        }
      }
      // Some complete bundles include nested historical SKILL.md files. Do
      // not leave a second discoverable entry under the scanner's root.
      const installedDirectories = [];
      if (current !== null || old !== null) installedDirectories.push(currentDir);
      if (old !== null && !linked) installedDirectories.push(oldDir);
      for (const base of installedDirectories) {
        for (const name of [legacy, coordination, 'agent-hub']) {
          retire(join(base, 'assets', 'codex-manage', 'skills', name, 'SKILL.md'), name);
        }
      }
      if (linked) {
        pending = true;
        if (apply) {
          const backup = join(root, '.agent-hub-retired');
          if (!ordinaryPath(home, backup)) throw Error('unsafe backup');
          mkdirSync(backup, { recursive: true, mode: 0o700 });
          // Keep the link at the same relative depth for restoration.
          renameSync(oldDir, join(backup, legacy + '-' + randomUUID()));
        }
      } else if (old !== null) retire(join(oldDir, 'SKILL.md'), legacy);
    });
  }
  return { pending, blocked };
}
