import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AntigravityProjectSummary {
  id: string;
  name: string;
  path?: string;
  roots?: string[];
  archived?: boolean;
  isWorkspaceOnly?: boolean;
  source?: 'project-config' | 'conversation-metadata';
}

export interface ProjectCatalogReadResult {
  projects: AntigravityProjectSummary[];
  completeness: 'full' | 'partial';
}

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_PROJECT_CONFIG_BYTES = 512 * 1024;
const MAX_PROJECT_FILES = 256;

interface RawProjectResource {
  folderUri?: unknown;
  gitFolder?: { folderUri?: unknown } | null;
}

interface RawProjectRecord {
  id?: unknown;
  name?: unknown;
  sidecar?: unknown;
  archived?: unknown;
  isWorkspaceOnly?: unknown;
  projectResources?: { resources?: unknown } | null;
}

export function uriToLocalPath(uri: unknown): string | undefined {
  if (typeof uri !== 'string') return undefined;
  const trimmed = uri.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('file://')) {
    try {
      const converted = fileURLToPath(trimmed);
      return converted || undefined;
    } catch {
      return undefined;
    }
  }
  // Reject non-file remote schemes (e.g. vscode-remote://, ssh://, https://)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return undefined;
  }
  if (isAbsolute(trimmed)) return trimmed;
  return undefined;
}

export function dedupeRoots(candidates: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of candidates) {
    if (!raw) continue;
    const normalized = raw.trim();
    if (!normalized) continue;
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

export function defaultProjectConfigRoot(dataRoot: string): string | undefined {
  const parent = dirname(resolve(dataRoot));
  if (basename(parent).toLowerCase() !== '.gemini') return undefined;
  return join(parent, 'config', 'projects');
}

function isSafeDirectory(dirPath: string): string | undefined {
  if (!existsSync(dirPath)) return undefined;
  try {
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return undefined;
    return realpathSync(dirPath);
  } catch {
    return undefined;
  }
}

/**
 * Reads user-visible Antigravity project records from a trusted local project config directory.
 * Never exports permissionGrants, settings, or internal sidecar projects.
 */
export function readProjectConfigCatalog(configRoot: string | undefined): ProjectCatalogReadResult {
  if (!configRoot) return { projects: [], completeness: 'partial' };
  const safeRoot = isSafeDirectory(configRoot);
  if (!safeRoot) return { projects: [], completeness: 'partial' };

  let entries;
  try {
    entries = readdirSync(safeRoot, { withFileTypes: true });
  } catch {
    return { projects: [], completeness: 'partial' };
  }

  const projects: AntigravityProjectSummary[] = [];
  let scanned = 0;

  for (const entry of entries) {
    if (scanned >= MAX_PROJECT_FILES) break;
    if (!entry.name.endsWith('.json')) continue;
    const fileId = entry.name.slice(0, -5);
    if (!uuidPattern.test(fileId)) continue;
    scanned += 1;

    const fullPath = join(safeRoot, entry.name);
    try {
      const st = lstatSync(fullPath);
      if (
        !st.isFile() ||
        st.isSymbolicLink() ||
        st.size <= 0 ||
        st.size > MAX_PROJECT_CONFIG_BYTES
      ) {
        continue;
      }
      if (realpathSync(dirname(fullPath)) !== safeRoot) continue;
      const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as RawProjectRecord;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      if (raw.id !== fileId) continue;
      // Exclude internal Antigravity sidecar projects from normal user project catalog
      if (raw.sidecar !== undefined && raw.sidecar !== null && raw.sidecar !== false) {
        continue;
      }

      const rawResources = Array.isArray(raw.projectResources?.resources)
        ? (raw.projectResources!.resources as RawProjectResource[])
        : [];
      const roots = dedupeRoots(
        rawResources.flatMap((res) => {
          if (!res || typeof res !== 'object') return [];
          return [uriToLocalPath(res.folderUri), uriToLocalPath(res.gitFolder?.folderUri)];
        }),
      );

      const rawName = typeof raw.name === 'string' ? raw.name.trim().slice(0, 160) : '';
      const fallbackName = roots[0] ? basename(roots[0]) || roots[0] : '';
      const name = rawName || fallbackName;
      if (!name) continue;

      projects.push({
        id: fileId,
        name,
        ...(roots[0] ? { path: roots[0] } : {}),
        ...(roots.length > 0 ? { roots } : {}),
        ...(raw.archived === true ? { archived: true } : {}),
        ...(raw.isWorkspaceOnly === true ? { isWorkspaceOnly: true } : {}),
        source: 'project-config',
      });
    } catch {
      // Skip unreadable/malformed project file without failing whole catalog
    }
  }

  projects.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { projects, completeness: 'full' };
}

/**
 * Merges authoritative project config records with conversation-derived metadata.
 * Config names take precedence; local roots from both sources are deduplicated.
 */
export function mergeProjectCatalogs(
  configProjects: readonly AntigravityProjectSummary[],
  conversationProjects: readonly AntigravityProjectSummary[],
): AntigravityProjectSummary[] {
  const byId = new Map<string, AntigravityProjectSummary>();

  for (const item of configProjects) {
    if (!uuidPattern.test(item.id)) continue;
    const roots = dedupeRoots([...(item.roots ?? []), item.path]);
    byId.set(item.id, {
      id: item.id,
      name: item.name,
      ...(roots[0] ? { path: roots[0] } : {}),
      ...(roots.length > 0 ? { roots } : {}),
      ...(item.archived === true ? { archived: true } : {}),
      ...(item.isWorkspaceOnly === true ? { isWorkspaceOnly: true } : {}),
      source: 'project-config',
    });
  }

  for (const item of conversationProjects) {
    if (!item.id || item.id === 'outside-of-project') continue;
    const incomingRoots = dedupeRoots([...(item.roots ?? []), item.path]);
    const existing = byId.get(item.id);
    if (existing) {
      const mergedRoots = dedupeRoots([...(existing.roots ?? []), ...incomingRoots]);
      byId.set(item.id, {
        ...existing,
        ...(mergedRoots[0] ? { path: mergedRoots[0] } : {}),
        ...(mergedRoots.length > 0 ? { roots: mergedRoots } : {}),
      });
    } else if (item.name) {
      byId.set(item.id, {
        id: item.id,
        name: item.name,
        ...(incomingRoots[0] ? { path: incomingRoots[0] } : {}),
        ...(incomingRoots.length > 0 ? { roots: incomingRoots } : {}),
        source: 'conversation-metadata',
      });
    }
  }

  return [...byId.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}
