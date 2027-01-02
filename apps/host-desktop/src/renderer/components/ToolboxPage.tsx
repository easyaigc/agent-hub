import type {
  DesktopToolIdDto,
  FileTransferSnapshotDto,
  PeerComputerDto,
  ToolboxStateDto,
  VaultSnapshotDto,
} from '../../shared/ipc-contract.js';
import { DESKTOP_TOOL_REGISTRY } from '../../shared/toolbox-registry.js';
import { FileTransferTool } from './FileTransferTool.js';
import { PasswordVaultTool } from './PasswordVaultTool.js';
import { ToolCard } from './ToolCard.js';

interface ToolboxPageProps {
  activeTool: DesktopToolIdDto | null;
  toolboxState: ToolboxStateDto | null;
  activeTransferCount: number;
  peers: readonly PeerComputerDto[];
  fileTransferSnapshot: FileTransferSnapshotDto | null;
  vaultSnapshot: VaultSnapshotDto | null;
  vaultOpenGeneratorSignal: number;
  onSelectTool: (toolId: DesktopToolIdDto) => void;
  onToggleToolPin: (toolId: DesktopToolIdDto) => void;
  onTogglePinToolboxToOverview: (pinned: boolean) => void;
  onBackToToolbox: () => void;
  onFileTransferSnapshotChange: (next: FileTransferSnapshotDto) => void;
  onVaultSnapshotChange: (next: VaultSnapshotDto) => void;
  onOpenFileTransferSettings: () => void;
  onOpenVaultSettings: () => void;
  onOpenDiscovery: () => void;
  onCopyText: (text: string) => Promise<void>;
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
}

export function ToolboxPage({
  activeTool,
  toolboxState,
  activeTransferCount,
  peers,
  fileTransferSnapshot,
  vaultSnapshot,
  vaultOpenGeneratorSignal,
  onSelectTool,
  onToggleToolPin,
  onTogglePinToolboxToOverview,
  onBackToToolbox,
  onFileTransferSnapshotChange,
  onVaultSnapshotChange,
  onOpenFileTransferSettings,
  onOpenVaultSettings,
  onOpenDiscovery,
  onCopyText,
  onToast,
}: ToolboxPageProps) {
  const pinnedTools = toolboxState?.pinnedTools ?? [];
  const pinToolboxToOverview = Boolean(toolboxState?.pinToolboxToOverview);

  if (activeTool === 'file-transfer') {
    return (
      <FileTransferTool
        peers={peers}
        snapshot={fileTransferSnapshot}
        pinned={pinnedTools.includes('file-transfer')}
        onTogglePin={() => onToggleToolPin('file-transfer')}
        onSnapshotChange={onFileTransferSnapshotChange}
        onBackToToolbox={onBackToToolbox}
        onOpenSettings={onOpenFileTransferSettings}
        onOpenDiscovery={onOpenDiscovery}
        onCopyText={onCopyText}
        onToast={onToast}
      />
    );
  }

  if (activeTool === 'password-vault') {
    return (
      <PasswordVaultTool
        snapshot={vaultSnapshot}
        openGeneratorSignal={vaultOpenGeneratorSignal}
        pinned={pinnedTools.includes('password-vault')}
        onTogglePin={() => onToggleToolPin('password-vault')}
        onSnapshotChange={onVaultSnapshotChange}
        onBackToToolbox={onBackToToolbox}
        onOpenSettings={onOpenVaultSettings}
        onToast={onToast}
      />
    );
  }

  return (
    <div className="toolbox-page" data-page="toolbox">
      <div className="card">
        <div className="card-header" style={{ marginBottom: 12 }}>
          <div>
            <h2 className="card-title">小工具</h2>
            <div className="card-subtitle">
              常用桌面与跨电脑效率工具集合，点击卡片打开工具，点击图钉可将单个工具或整个工具箱固定到首页。
            </div>
          </div>
          <button
            type="button"
            className={`btn btn-sm${pinToolboxToOverview ? ' btn-primary' : ''}`}
            data-testid="toolbox-pin-overview-btn"
            aria-pressed={pinToolboxToOverview}
            onClick={() => onTogglePinToolboxToOverview(!pinToolboxToOverview)}
          >
            {pinToolboxToOverview ? '已固定工具箱到首页' : '固定工具箱到首页'}
          </button>
        </div>
        <div className="tool-card-grid" data-testid="toolbox-grid">
          {DESKTOP_TOOL_REGISTRY.map((tool) => {
            const vaultBadge =
              tool.id === 'password-vault' && vaultSnapshot
                ? vaultSnapshot.initialized
                  ? vaultSnapshot.locked
                    ? { text: '已锁定', tone: 'neutral' as const }
                    : { text: '已解锁', tone: 'success' as const }
                  : { text: '未设置', tone: 'neutral' as const }
                : null;
            return (
              <ToolCard
                key={tool.id}
                tool={tool}
                activeCount={tool.id === 'file-transfer' ? activeTransferCount : 0}
                statusBadge={vaultBadge}
                pinned={pinnedTools.includes(tool.id)}
                onTogglePin={() => onToggleToolPin(tool.id)}
                onClick={() => onSelectTool(tool.id)}
                testId={`toolbox-card-${tool.id}`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
