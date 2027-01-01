import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { ordinaryPath, reconcileCoordination } from './companion-migration.js';
import { AGENT_HUB_CLI_VERSION } from './agent-hub-cli.js';

export const COMPANION_SKILL_NAME = 'agent-hub';
export const COMPANION_SKILL_META_FILE = '.agent-hub-skill-meta.json';

export interface CompanionManifest {
  schemaVersion: 1;
  cliVersion: string;
  cliSha256: string;
  skillName: string;
  skillDigest: string;
  coordinationDigest?: string;
  builtAt: string;
}

export interface CompanionSkillTargetStatus {
  id: 'codex' | 'antigravity' | 'claude' | 'agents';
  label: string;
  rootDir: string;
  targetDir: string;
  rootExists: boolean;
  shouldManage: boolean;
  installed: boolean;
  upToDate: boolean;
  conflict?: boolean;
  installedDigest: string | null;
  installedVersion: string | null;
}

export interface CompanionStatus {
  sourceAvailable: boolean;
  sourceDir: string | null;
  bundledVersion: string | null;
  bundledCliSha256: string | null;
  bundledSkillDigest: string | null;
  cli: {
    shimPath: string;
    runtimePath: string;
    installed: boolean;
    upToDate: boolean;
    pointsToDevWorktree: boolean;
    onPath: boolean;
    installedSha256: string | null;
    installedVersion: string | null;
  };
  skills: CompanionSkillTargetStatus[];
  needsSync: boolean;
  canAutoSync?: boolean;
  summary: string;
}

export interface CompanionInstallOptions {
  sourceDir?: string;
  candidateSourceDirs?: readonly string[];
  homeDir?: string;
  platform?: NodeJS.Platform;
  localAppData?: string;
  pathEnv?: string;
}

export interface CompanionInstallResult {
  status: CompanionStatus;
  changedCli: boolean;
  updatedSkills: Array<'codex' | 'antigravity' | 'claude' | 'agents'>;
}

function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function collectFilesRecursive(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.name === COMPANION_SKILL_META_FILE || entry.name === '.DS_Store') continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  };
  walk(rootDir);
  return out;
}

const LEGACY_MANAGED_SKILL_FILES = [
  'SKILL.md',
  'agents/openai.yaml',
  'references/cli-reference.md',
  'references/setup-and-grants.md',
] as const;

function collectRelativeSkillFiles(rootDir: string): string[] {
  return collectFilesRecursive(rootDir).map((filePath) =>
    relative(rootDir, filePath).split('\\').join('/'),
  );
}

export function computeDirectoryDigest(rootDir: string): string {
  const hash = createHash('sha256');
  const files = collectFilesRecursive(rootDir);
  for (const filePath of files) {
    const rel = relative(rootDir, filePath).split('\\').join('/');
    hash.update(`file:${rel}\0`);
    hash.update(readFileSync(filePath));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function resolveCompanionSourceDir(options: CompanionInstallOptions = {}): string | null {
  const candidates: string[] = [];
  if (options.sourceDir) candidates.push(options.sourceDir);
  if (options.candidateSourceDirs) {
    for (const dir of options.candidateSourceDirs) {
      if (dir) candidates.push(dir);
    }
  }
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'companion'));
  }
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (
      existsSync(join(resolved, 'cli', 'agent-hub.mjs')) &&
      existsSync(join(resolved, 'skills', COMPANION_SKILL_NAME, 'SKILL.md'))
    ) {
      return resolved;
    }
  }
  return null;
}

function resolveInstallPaths(options: CompanionInstallOptions): {
  homeDir: string;
  platform: NodeJS.Platform;
  runtimePath: string;
  shimPath: string;
  binDir: string;
} {
  const platform = options.platform ?? process.platform;
  const homeDir = resolve(options.homeDir ?? homedir());
  if (platform === 'win32') {
    const localAppData = resolve(
      options.localAppData ?? process.env.LOCALAPPDATA ?? join(homeDir, 'AppData', 'Local'),
    );
    const binDir = join(localAppData, 'agent-hub', 'bin');
    return {
      homeDir,
      platform,
      runtimePath: join(localAppData, 'agent-hub', 'companion', 'cli', 'agent-hub.mjs'),
      shimPath: join(binDir, 'agent-hub.cmd'),
      binDir,
    };
  }
  const binDir = join(homeDir, '.local', 'bin');
  return {
    homeDir,
    platform,
    runtimePath: join(homeDir, '.local', 'share', 'agent-hub', 'companion', 'cli', 'agent-hub.mjs'),
    shimPath: join(binDir, 'agent-hub'),
    binDir,
  };
}

function buildShimScript(platform: NodeJS.Platform, runtimePath: string): string {
  if (platform === 'win32') {
    const escaped = runtimePath.replace(/"/g, '""');
    return [
      '@echo off',
      'setlocal',
      'set "NODE_BIN=%AGENT_HUB_NODE_BIN%"',
      'if defined NODE_BIN if exist "%NODE_BIN%" goto :run',
      'set "NODE_BIN="',
      'where node >nul 2>nul',
      'if not errorlevel 1 (',
      '  set "NODE_BIN=node"',
      '  goto :run',
      ')',
      'if defined ProgramFiles if exist "%ProgramFiles%\\nodejs\\node.exe" (',
      '  set "NODE_BIN=%ProgramFiles%\\nodejs\\node.exe"',
      '  goto :run',
      ')',
      'if defined LOCALAPPDATA if exist "%LOCALAPPDATA%\\Programs\\nodejs\\node.exe" (',
      '  set "NODE_BIN=%LOCALAPPDATA%\\Programs\\nodejs\\node.exe"',
      '  goto :run',
      ')',
      'if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\\node.exe" (',
      '  set "NODE_BIN=%NVM_SYMLINK%\\node.exe"',
      '  goto :run',
      ')',
      'if defined USERPROFILE if exist "%USERPROFILE%\\.config\\agent-hub\\windows-host-v1\\programs" (',
      '  for /d %%D in ("%USERPROFILE%\\.config\\agent-hub\\windows-host-v1\\programs\\*") do (',
      '    if exist "%%~fD\\bin\\node.exe" set "NODE_BIN=%%~fD\\bin\\node.exe"',
      '  )',
      ')',
      'if defined NODE_BIN goto :run',
      'echo {"status":"failed","error":"NODE_NOT_FOUND","message":"Node.js is required to run agent-hub CLI."} 1>&2',
      'exit /b 127',
      ':run',
      `"%NODE_BIN%" "${escaped}" %*`,
      '',
    ].join('\r\n');
  }
  const escaped = runtimePath.replace(/'/g, "'\\''");
  return [
    '#!/bin/sh',
    '# Managed by Agent Hub Host Manager — do not edit manually.',
    'NODE_BIN="${AGENT_HUB_NODE_BIN:-}"',
    'if [ -n "$NODE_BIN" ] && [ ! -x "$NODE_BIN" ]; then',
    '  NODE_BIN=""',
    'fi',
    'if [ -z "$NODE_BIN" ]; then',
    '  NODE_BIN="$(command -v node 2>/dev/null || true)"',
    'fi',
    'if [ -z "$NODE_BIN" ]; then',
    '  for candidate in \\',
    '    /opt/homebrew/bin/node \\',
    '    /usr/local/bin/node \\',
    '    "$HOME/.local/bin/node" \\',
    '    "$HOME/.volta/bin/node" \\',
    '    "$HOME/.local/share/mise/shims/node" \\',
    '    "$HOME/.asdf/shims/node" \\',
    '    "$HOME/.local/share/fnm/aliases/default/bin/node" \\',
    '    "$HOME/Library/Application Support/fnm/aliases/default/bin/node" \\',
    '    /opt/local/bin/node; do',
    '    if [ -x "$candidate" ]; then NODE_BIN="$candidate"; break; fi',
    '  done',
    'fi',
    'if [ -z "$NODE_BIN" ] && [ -d "$HOME/.nvm/versions/node" ]; then',
    '  for candidate in "$HOME/.nvm/versions/node"/*/bin/node; do',
    '    if [ -x "$candidate" ]; then NODE_BIN="$candidate"; fi',
    '  done',
    'fi',
    'if [ -z "$NODE_BIN" ]; then',
    '  echo \'{"status":"failed","error":"NODE_NOT_FOUND","message":"Node.js is required to run agent-hub CLI."}\' >&2',
    '  exit 127',
    'fi',
    `exec "$NODE_BIN" '${escaped}' "$@"`,
    '',
  ].join('\n');
}

function readBundledInfo(sourceDir: string): {
  version: string;
  cliPath: string;
  cliSha256: string;
  skillSrcDir: string;
  skillDigest: string;
  coordinationReady: boolean;
} {
  const cliPath = join(sourceDir, 'cli', 'agent-hub.mjs');
  const skillSrcDir = join(sourceDir, 'skills', COMPANION_SKILL_NAME);
  const cliSha256 = sha256Buffer(readFileSync(cliPath));
  const skillDigest = computeDirectoryDigest(skillSrcDir);
  let version = AGENT_HUB_CLI_VERSION;
  let coordinationReady = false;
  const manifestPath = join(sourceDir, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<CompanionManifest>;
      coordinationReady =
        typeof manifest.coordinationDigest === 'string' &&
        manifest.coordinationDigest === computeDirectoryDigest(join(sourceDir, 'coordination'));
      if (typeof manifest.cliVersion === 'string' && manifest.cliVersion.trim()) {
        version = manifest.cliVersion.trim();
      }
    } catch {
      /* Ignore malformed manifest and fall back to runtime constant. */
    }
  }
  return { version, cliPath, cliSha256, skillSrcDir, skillDigest, coordinationReady };
}

function isDirOnPath(binDir: string, pathEnv: string, platform: NodeJS.Platform): boolean {
  const normalizedTarget = resolve(binDir);
  const sep = platform === 'win32' ? ';' : delimiter;
  return pathEnv
    .split(sep)
    .filter(Boolean)
    .some((entry) => {
      const normalized = resolve(entry.replace(/^~/, homedir()));
      return platform === 'win32'
        ? normalized.toLowerCase() === normalizedTarget.toLowerCase()
        : normalized === normalizedTarget;
    });
}

function writeAtomicExecutableFile(filePath: string, content: string | Buffer, mode: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  writeFileSync(tmp, content, { mode });
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmp, mode);
    } catch {
      /* Best-effort chmod. */
    }
  }
  renameSync(tmp, filePath);
}

// A newly managed root may already contain an unrelated skill of the same
// name. Never replace custom files or follow a link into another installation,
// while allowing previously managed Agent Hub files to evolve or retire cleanly.
function safeSkill(home: string, target: string, source: string) {
  if (!ordinaryPath(home, target)) return false;
  if (!existsSync(target)) return true;
  try {
    const meta = readSkillMeta(target);
    const allowedManaged = new Set<string>(meta.isManagedSkill ? meta.managedFiles : []);
    const check = (dir: string, template: string, relPrefix = ''): boolean =>
      readdirSync(dir, { withFileTypes: true }).every((entry) => {
        const path = join(dir, entry.name);
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink()) return false;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const upstream = join(template, entry.name);
        if (st.isDirectory()) {
          const upstreamHasDir = existsSync(upstream);
          const wasManagedSubdir = [...allowedManaged].some((item) => item.startsWith(`${rel}/`));
          return (upstreamHasDir || wasManagedSubdir) && check(path, upstream, rel);
        }
        return (
          st.isFile() &&
          (entry.name === '.DS_Store' ||
            rel === COMPANION_SKILL_META_FILE ||
            existsSync(upstream) ||
            allowedManaged.has(rel))
        );
      });
    if (!check(target, source)) return false;
    const md = join(target, 'SKILL.md');
    return (
      !existsSync(md) ||
      meta.isManagedSkill ||
      /^name:\s*agent-hub\s*$/m.test(readFileSync(md, 'utf8'))
    );
  } catch {
    return false;
  }
}

function readSkillMeta(targetDir: string): {
  digest: string | null;
  version: string | null;
  isManagedSkill: boolean;
  managedFiles: readonly string[];
} {
  const metaPath = join(targetDir, COMPANION_SKILL_META_FILE);
  if (!existsSync(metaPath)) {
    return { digest: null, version: null, isManagedSkill: false, managedFiles: [] };
  }
  try {
    const st = lstatSync(metaPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      return { digest: null, version: null, isManagedSkill: false, managedFiles: [] };
    }
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      skillName?: unknown;
      skillDigest?: unknown;
      cliVersion?: unknown;
      managedFiles?: unknown;
    };
    const isManagedSkill = parsed.skillName === COMPANION_SKILL_NAME;
    const managedFiles =
      isManagedSkill &&
      Array.isArray(parsed.managedFiles) &&
      parsed.managedFiles.every((item): item is string => typeof item === 'string')
        ? parsed.managedFiles
        : isManagedSkill
          ? LEGACY_MANAGED_SKILL_FILES
          : [];
    return {
      digest: typeof parsed.skillDigest === 'string' ? parsed.skillDigest : null,
      version: typeof parsed.cliVersion === 'string' ? parsed.cliVersion : null,
      isManagedSkill,
      managedFiles,
    };
  } catch {
    return { digest: null, version: null, isManagedSkill: false, managedFiles: [] };
  }
}

export function inspectCompanionStatus(options: CompanionInstallOptions = {}): CompanionStatus {
  const paths = resolveInstallPaths(options);
  const sourceDir = resolveCompanionSourceDir(options);
  const bundled = sourceDir ? readBundledInfo(sourceDir) : null;
  const expectedShim = buildShimScript(paths.platform, paths.runtimePath);

  let pointsToDevWorktree = false;
  let shimInstalled = false;
  let shimMatches = false;
  if (existsSync(paths.shimPath)) {
    try {
      const st = lstatSync(paths.shimPath);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(paths.shimPath);
        const resolvedLink = resolve(dirname(paths.shimPath), linkTarget);
        pointsToDevWorktree = resolvedLink !== resolve(paths.runtimePath);
        shimInstalled = true;
        shimMatches = false;
      } else if (st.isFile()) {
        const body = readFileSync(paths.shimPath, 'utf8');
        shimInstalled = true;
        shimMatches = body === expectedShim;
      }
    } catch {
      shimInstalled = false;
    }
  }

  let installedCliSha256: string | null = null;
  let installedVersion: string | null = null;
  if (existsSync(paths.runtimePath)) {
    try {
      const bytes = readFileSync(paths.runtimePath);
      installedCliSha256 = sha256Buffer(bytes);
      // Match the packaged CLI marker without executing the local binary or following a dev shim.
      if (shimMatches) {
        installedVersion =
          bundled && bundled.cliSha256 === installedCliSha256
            ? bundled.version
            : (bytes
                .toString('utf8')
                .match(/\bAGENT_HUB_CLI_VERSION\s*=\s*["'](\d+\.\d+\.\d+[-+.\w]*)["']/)?.[1] ??
              null);
      }
    } catch {
      installedCliSha256 = null;
    }
  }

  const cliUpToDate = Boolean(
    bundled &&
    shimInstalled &&
    shimMatches &&
    !pointsToDevWorktree &&
    installedCliSha256 === bundled.cliSha256,
  );

  const skillTargets: Array<{
    id: 'codex' | 'antigravity' | 'claude' | 'agents';
    label: string;
    rootDir: string;
    alwaysManage: boolean;
  }> = [
    {
      id: 'agents',
      label: '通用技能',
      rootDir: join(paths.homeDir, '.agents'),
      alwaysManage: true,
    },
    { id: 'codex', label: 'Codex', rootDir: join(paths.homeDir, '.codex'), alwaysManage: true },
    {
      id: 'antigravity',
      label: 'Antigravity',
      rootDir: join(paths.homeDir, '.gemini', 'antigravity'),
      alwaysManage: true,
    },
    {
      id: 'claude',
      label: 'Claude Code',
      rootDir: join(paths.homeDir, '.claude'),
      alwaysManage: false,
    },
  ];

  const conflicts: string[] = [];
  const skills: CompanionSkillTargetStatus[] = skillTargets.map((target) => {
    const rootExists = existsSync(target.rootDir);
    const shouldManage = target.alwaysManage || rootExists;
    const targetDir = join(target.rootDir, 'skills', COMPANION_SKILL_NAME);
    const safe = bundled
      ? safeSkill(paths.homeDir, targetDir, bundled.skillSrcDir)
      : ordinaryPath(paths.homeDir, targetDir);
    const conflict = Boolean(!safe && shouldManage);
    if (conflict) conflicts.push(relative(paths.homeDir, targetDir));
    const skillMdExists = safe && existsSync(join(targetDir, 'SKILL.md'));
    const meta = skillMdExists
      ? readSkillMeta(targetDir)
      : { digest: null, version: null, isManagedSkill: false, managedFiles: [] };
    const actualDigest = skillMdExists ? computeDirectoryDigest(targetDir) : null;
    const upToDate = Boolean(
      bundled &&
      skillMdExists &&
      actualDigest === bundled.skillDigest &&
      meta.digest === bundled.skillDigest,
    );
    return {
      id: target.id,
      label: target.label,
      rootDir: target.rootDir,
      targetDir,
      rootExists,
      shouldManage,
      installed: skillMdExists,
      upToDate,
      ...(conflict ? { conflict: true } : {}),
      installedDigest: actualDigest,
      installedVersion: meta.version,
    };
  });

  const managedSkills = skills.filter((s) => s.shouldManage);
  const migration =
    sourceDir && bundled?.coordinationReady
      ? reconcileCoordination(
          paths.homeDir,
          sourceDir,
          managedSkills.map((s) => s.rootDir),
          false,
        )
      : null;
  const needsSync = Boolean(
    bundled &&
    (!bundled.coordinationReady ||
      !cliUpToDate ||
      managedSkills.some((s) => !s.upToDate) ||
      migration?.pending ||
      migration?.blocked.length),
  );
  const canAutoSync = Boolean(
    bundled &&
    bundled.coordinationReady &&
    (!cliUpToDate ||
      managedSkills.some((s) => !s.upToDate && !s.conflict) ||
      Boolean(migration?.pending)),
  );

  let summary: string;
  if (!bundled) {
    summary = '当前运行包未包含内置 CLI 与 SKILL 资源，请重新构建或安装完整版桌面应用。';
  } else if (!bundled.coordinationReady) {
    summary = '当前运行包的协作规则缺失或不完整，请重新安装完整版本。';
  } else if (migration?.blocked.length || conflicts.length) {
    summary =
      '有无法安全迁移的技能或规则，请检查链接、权限和文件内容：' +
      [...conflicts, ...(migration?.blocked ?? [])].join('、');
  } else if (!needsSync) {
    summary = `统一 CLI（v${bundled.version}）、技能及已有协作规则已同步。已打开的会话可能需要重新加载技能。`;
  } else if (migration?.pending) {
    summary = '历史技能入口或协作规则待迁移，更新时保留原 Host 程序和个人配置。';
  } else if (pointsToDevWorktree) {
    summary = '检测到旧版开发目录软链，点击更新将替换为随应用打包的独立 CLI 与最新 SKILL。';
  } else {
    summary = '检测到 CLI 或配套 SKILL 尚未安装或有更新，可一键自动安装同步。';
  }

  return {
    sourceAvailable: Boolean(bundled),
    sourceDir,
    bundledVersion: bundled?.version ?? null,
    bundledCliSha256: bundled?.cliSha256 ?? null,
    bundledSkillDigest: bundled?.skillDigest ?? null,
    cli: {
      shimPath: paths.shimPath,
      runtimePath: paths.runtimePath,
      installed: shimInstalled && installedCliSha256 !== null,
      upToDate: cliUpToDate,
      pointsToDevWorktree,
      onPath: isDirOnPath(paths.binDir, options.pathEnv ?? process.env.PATH ?? '', paths.platform),
      installedSha256: installedCliSha256,
      installedVersion,
    },
    skills,
    needsSync,
    canAutoSync,
    summary,
  };
}

function syncSkillDirectoryAtomically(
  sourceSkillDir: string,
  targetDir: string,
  meta: { cliVersion: string; skillDigest: string },
): void {
  const skillsParent = dirname(targetDir);
  mkdirSync(skillsParent, { recursive: true });
  const stageDir = join(skillsParent, `.${COMPANION_SKILL_NAME}.stage-${randomUUID()}`);
  const backupDir = join(skillsParent, `.${COMPANION_SKILL_NAME}.bak-${randomUUID()}`);
  try {
    cpSync(sourceSkillDir, stageDir, { recursive: true });
    const managedFiles = collectRelativeSkillFiles(sourceSkillDir);
    writeFileSync(
      join(stageDir, COMPANION_SKILL_META_FILE),
      JSON.stringify(
        {
          schemaVersion: 1,
          skillName: COMPANION_SKILL_NAME,
          cliVersion: meta.cliVersion,
          skillDigest: meta.skillDigest,
          managedFiles,
          installedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    const hadExisting = existsSync(targetDir);
    if (hadExisting) {
      renameSync(targetDir, backupDir);
    }
    try {
      renameSync(stageDir, targetDir);
    } catch (err) {
      if (hadExisting && existsSync(backupDir) && !existsSync(targetDir)) {
        renameSync(backupDir, targetDir);
      }
      throw err;
    }
    if (hadExisting && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

export function installCompanionAssets(
  options: CompanionInstallOptions = {},
): CompanionInstallResult {
  const before = inspectCompanionStatus(options);
  if (!before.sourceAvailable || !before.sourceDir) {
    throw Object.assign(new Error('COMPANION_ASSETS_UNAVAILABLE'), {
      code: 'COMPANION_ASSETS_UNAVAILABLE',
    });
  }
  const paths = resolveInstallPaths(options);
  const bundled = readBundledInfo(before.sourceDir);
  let changedCli = false;

  if (!before.cli.upToDate) {
    const cliBytes = readFileSync(bundled.cliPath);
    writeAtomicExecutableFile(paths.runtimePath, cliBytes, 0o644);
    if (existsSync(paths.shimPath)) {
      try {
        if (lstatSync(paths.shimPath).isSymbolicLink()) {
          rmSync(paths.shimPath, { force: true });
        }
      } catch {
        /* Proceed to atomic replace. */
      }
    }
    const shimBody = buildShimScript(paths.platform, paths.runtimePath);
    writeAtomicExecutableFile(paths.shimPath, shimBody, 0o755);
    changedCli = true;
  }

  const updatedSkills: Array<'codex' | 'antigravity' | 'claude' | 'agents'> = [];
  for (const skill of before.skills) {
    if (!skill.shouldManage || skill.upToDate) continue;
    if (!safeSkill(paths.homeDir, skill.targetDir, bundled.skillSrcDir)) continue;
    syncSkillDirectoryAtomically(bundled.skillSrcDir, skill.targetDir, {
      cliVersion: bundled.version,
      skillDigest: bundled.skillDigest,
    });
    updatedSkills.push(skill.id);
  }

  const installed = inspectCompanionStatus(options);
  if (bundled.coordinationReady && installed.cli.upToDate) {
    reconcileCoordination(
      paths.homeDir,
      before.sourceDir,
      installed.skills.filter((s) => s.shouldManage && s.upToDate).map((s) => s.rootDir),
      true,
    );
  }
  const after = inspectCompanionStatus(options);
  return {
    status: after,
    changedCli,
    updatedSkills,
  };
}
