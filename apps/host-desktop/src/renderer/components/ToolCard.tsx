import type { DesktopToolDescriptor } from '../../shared/toolbox-registry.js';
import { SidebarIcon } from './SidebarIcon.js';

interface ToolCardProps {
  tool: DesktopToolDescriptor;
  description?: string;
  activeCount?: number;
  statusBadge?: { text: string; tone?: 'accent' | 'success' | 'neutral' } | null;
  pinned?: boolean;
  onTogglePin?: () => void;
  onClick: () => void;
  testId?: string;
}

export function ToolCard({
  tool,
  description,
  activeCount = 0,
  statusBadge,
  pinned = false,
  onTogglePin,
  onClick,
  testId,
}: ToolCardProps) {
  const iconName =
    tool.icon === 'file-transfer'
      ? 'fileTransfer'
      : tool.icon === 'password-vault'
        ? 'passwordVault'
        : 'toolbox';
  const badge =
    activeCount > 0
      ? { text: `传输中 ${activeCount}`, tone: 'accent' as const }
      : (statusBadge ?? null);

  return (
    <div className={`tool-card-wrap${pinned ? ' is-pinned' : ''}`}>
      <button
        type="button"
        className={`tool-card${onTogglePin ? ' has-pin-action' : ''}`}
        data-testid={testId ?? `tool-card-${tool.id}`}
        onClick={onClick}
      >
        <span
          className={`tool-card-icon${tool.accentTone === 'green' ? ' is-green' : ''}`}
          aria-hidden="true"
        >
          <SidebarIcon name={iconName} />
        </span>
        <span className="tool-card-body">
          <span className="tool-card-title-row">
            <span className="tool-card-title">{tool.name}</span>
            {badge && (
              <span className={`tool-card-badge is-${badge.tone ?? 'neutral'}`}>{badge.text}</span>
            )}
          </span>
          <span className="tool-card-desc">{description ?? tool.shortDescription}</span>
        </span>
      </button>
      {onTogglePin && (
        <button
          type="button"
          className={`tool-card-pin-btn${pinned ? ' is-pinned' : ''}`}
          aria-label={pinned ? `取消将${tool.name}固定到首页` : `将${tool.name}固定到首页`}
          aria-pressed={pinned}
          title={pinned ? '取消固定到首页' : '固定到首页'}
          data-testid={`tool-pin-${tool.id}`}
          onClick={onTogglePin}
        >
          <SidebarIcon name="pin" />
        </button>
      )}
    </div>
  );
}
