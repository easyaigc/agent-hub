import type {
  DesktopToolIdDto,
  FileTransferSnapshotDto,
  PeerComputerDto,
  VaultSnapshotDto,
} from '../../shared/ipc-contract.js';
import { DESKTOP_TOOL_REGISTRY } from '../../shared/toolbox-registry.js';
import { FileTransferTool } from './FileTransferTool.js';
import { PasswordVaultTool } from './PasswordVaultTool.js';
import { ToolCard } from './ToolCard.js';

interface ToolboxPageProps {
  activeTool: DesktopToolIdDto | null;
  activeTransferCount: number;
  peers: readonly PeerComputerDto[];
  fileTransferSnapshot: FileTransferSnapshotDto | null;
  vaultSnapshot: VaultSnapshotDto | null;
  vaultOpenGeneratorSignal: number;
  onSelectTool: (toolId: DesktopToolIdDto) => void;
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
  activeTransferCount,
  peers,
  fileTransferSnapshot,
  vaultSnapshot,
  vaultOpenGeneratorSignal,
  onSelectTool,
  onBackToToolbox,
  onFileTransferSnapshotChange,
  onVaultSnapshotChange,
  onOpenFileTransferSettings,
  onOpenVaultSettings,
  onOpenDiscovery,
  onCopyText,
  onToast,
}: ToolboxPageProps) {
  if (activeTool === 'file-transfer') {
    return (
      <FileTransferTool
        peers={peers}
        snapshot={fileTransferSnapshot}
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
              常用桌面与跨电脑效率工具集合，点击即可打开；使用过的小工具会自动展示在总览页。
            </div>
          </div>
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
