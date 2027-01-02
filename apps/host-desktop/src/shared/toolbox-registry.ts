export type DesktopToolId = 'file-transfer' | 'password-vault';

export type DesktopToolIcon = 'file-transfer' | 'password-vault';

export interface DesktopToolDescriptor {
  readonly id: DesktopToolId;
  readonly name: string;
  readonly shortDescription: string;
  readonly description: string;
  readonly icon: DesktopToolIcon;
  readonly accentTone: 'blue' | 'green';
}

export interface ToolboxRecentEntry {
  toolId: DesktopToolId;
  lastUsedAt: string;
  useCount: number;
}

export const DESKTOP_TOOL_REGISTRY: readonly DesktopToolDescriptor[] = [
  {
    id: 'file-transfer',
    name: '文件互传',
    shortDescription: '拖入或复制粘贴文件，快速传至其他电脑',
    description:
      '选择已配对电脑，拖入或 ⌘V / Ctrl+V 粘贴文件与截图直接发送，支持断点续传与本机收件查看。',
    icon: 'file-transfer',
    accentTone: 'blue',
  },
  {
    id: 'password-vault',
    name: '密码箱',
    shortDescription: '加密保存网站与应用密码，支持强密码生成与自动回填',
    description:
      '本地零知识加密管理账号密码与 2FA 验证码，支持按规则生成强密码、网站扩展回填及本地 App 快捷回填。',
    icon: 'password-vault',
    accentTone: 'green',
  },
] as const;

export function isKnownDesktopToolId(value: unknown): value is DesktopToolId {
  return typeof value === 'string' && DESKTOP_TOOL_REGISTRY.some((tool) => tool.id === value);
}

export function getDesktopToolDescriptor(toolId: DesktopToolId): DesktopToolDescriptor {
  const found = DESKTOP_TOOL_REGISTRY.find((t) => t.id === toolId);
  if (!found) {
    throw new Error(`Unknown desktop tool: ${String(toolId)}`);
  }
  return found;
}

export interface OverviewShortcutToolEntry {
  readonly tool: DesktopToolDescriptor;
  readonly pinned: boolean;
  readonly useCount: number;
}

/**
 * Returns only the known tools pinned to Overview, preserving pinned order without duplicates.
 */
export function resolvePinnedTools(pinnedTools: readonly DesktopToolId[]): DesktopToolDescriptor[] {
  const seen = new Set<DesktopToolId>();
  const result: DesktopToolDescriptor[] = [];

  for (const toolId of pinnedTools) {
    if (!isKnownDesktopToolId(toolId) || seen.has(toolId)) continue;
    seen.add(toolId);
    result.push(getDesktopToolDescriptor(toolId));
  }

  return result;
}

/**
 * Returns tools for Overview "快捷工具":
 * 1. User-pinned tools first (in pinned order).
 * 2. Actually used recent tools (excluding pinned), ordered by useCount desc then lastUsedAt desc.
 * Never falls back to unused tools.
 */
export function resolveOverviewShortcutTools(
  pinnedTools: readonly DesktopToolId[],
  recent: readonly ToolboxRecentEntry[],
  options: { limit?: number } = {},
): OverviewShortcutToolEntry[] {
  const limit = options.limit;
  const recentById = new Map<DesktopToolId, ToolboxRecentEntry>();
  for (const entry of recent) {
    if (!isKnownDesktopToolId(entry.toolId)) continue;
    const prev = recentById.get(entry.toolId);
    if (
      !prev ||
      entry.useCount > prev.useCount ||
      (entry.useCount === prev.useCount && entry.lastUsedAt > prev.lastUsedAt)
    ) {
      recentById.set(entry.toolId, entry);
    }
  }

  const seen = new Set<DesktopToolId>();
  const result: OverviewShortcutToolEntry[] = [];

  for (const toolId of pinnedTools) {
    if (!isKnownDesktopToolId(toolId) || seen.has(toolId)) continue;
    if (limit !== undefined && result.length >= limit) return result;
    seen.add(toolId);
    result.push({
      tool: getDesktopToolDescriptor(toolId),
      pinned: true,
      useCount: recentById.get(toolId)?.useCount ?? 0,
    });
  }

  const sortedRecent = [...recentById.values()].sort((a, b) => {
    if (b.useCount !== a.useCount) return b.useCount - a.useCount;
    return b.lastUsedAt.localeCompare(a.lastUsedAt);
  });

  for (const entry of sortedRecent) {
    if (seen.has(entry.toolId)) continue;
    if (limit !== undefined && result.length >= limit) break;
    seen.add(entry.toolId);
    result.push({
      tool: getDesktopToolDescriptor(entry.toolId),
      pinned: false,
      useCount: entry.useCount,
    });
  }

  return result;
}

/**
 * Returns up to `limit` tools ordered by most-recently-used first,
 * falling back to default registered tools so first-run users see ready shortcuts immediately.
 */
export function resolveRecentTools(
  recent: readonly ToolboxRecentEntry[],
  limit = 4,
): DesktopToolDescriptor[] {
  const seen = new Set<DesktopToolId>();
  const ordered: DesktopToolDescriptor[] = [];
  const sorted = [...recent].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  for (const entry of sorted) {
    if (!isKnownDesktopToolId(entry.toolId) || seen.has(entry.toolId)) continue;
    seen.add(entry.toolId);
    ordered.push(getDesktopToolDescriptor(entry.toolId));
    if (ordered.length >= limit) return ordered;
  }
  for (const tool of DESKTOP_TOOL_REGISTRY) {
    if (seen.has(tool.id)) continue;
    seen.add(tool.id);
    ordered.push(tool);
    if (ordered.length >= limit) break;
  }
  return ordered;
}
