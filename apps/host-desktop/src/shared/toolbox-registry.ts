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
