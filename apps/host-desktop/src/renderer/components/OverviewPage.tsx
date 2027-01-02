import { cliStatus, cliVersion, hostVersion } from './component-versions.js';
import { PeerTable, formatAntigravityMeta } from './PeerTable.js';
import type {
  AgentInstallStateDto,
  CompanionStatusDto,
  DesktopToolIdDto,
  DiscoverySessionDto,
  InstallableAgentId,
  LocalInstallationDto,
  NetworkModeSnapshotDto,
  PeerComputerDto,
  ToolboxStateDto,
  VaultSnapshotDto,
} from '../../shared/ipc-contract.js';
import { resolveOverviewTools } from '../../shared/toolbox-registry.js';
import {
  AntigravityIcon,
  CodexIcon,
  ComputerDeviceAvatar,
  EasyWorkIcon,
  type DeviceStatusTone,
} from './BrandIcons.js';
import { ToolCard } from './ToolCard.js';
import {
  peerAvatarStatusTone,
  resolvePeerRowPresentation,
  unifiedAgentStatusPill,
  type PeerAgentKind,
  type PeerPrimaryActionKind,
  type VerifyButtonStatus,
} from './peer-status.js';

export {
  peerAvatarStatusTone,
  resolvePeerRowPresentation,
  unifiedAgentStatusPill,
  type PeerAgentKind,
  type PeerPrimaryActionKind,
  type VerifyButtonStatus,
};

interface Props {
  installRecovery: boolean;
  installation: LocalInstallationDto | null;
  networkSnapshot?: NetworkModeSnapshotDto | null;
  initialLoading?: boolean;
  discovery: DiscoverySessionDto;
  localPeers: readonly PeerComputerDto[];
  groups: readonly PeerComputerDto[][];
  companion: CompanionStatusDto | null;
  agentInstallStates: Record<InstallableAgentId, AgentInstallStateDto> | null;
  verifyStatuses: Record<string, VerifyButtonStatus>;
  checkingPeerIds: ReadonlySet<string>;
  busyAction: string | null;
  onToggleListening: (enabled: boolean) => void;
  onSelectPeer: (peer: PeerComputerDto, focus?: PeerAgentKind) => void;
  onPeerAction: (
    peer: PeerComputerDto,
    kind: PeerAgentKind,
    actionKind: PeerPrimaryActionKind,
  ) => void;
  onOpenInstall: () => void;
  onOpenCreateGrant: () => void;
  onOpenAgentInstall: (agentId: InstallableAgentId) => void;
  onOpenAgentSetup: (agentId: InstallableAgentId) => void;
  onOpenInstalledAgentApp: (agentId: InstallableAgentId) => void;
  onOpenPermissionGuide: () => void;
  toolboxState: ToolboxStateDto | null;
  activeTransferCount: number;
  vaultSnapshot?: VaultSnapshotDto | null;
  onOpenTool: (toolId: DesktopToolIdDto) => void;
  onToggleToolPin: (toolId: DesktopToolIdDto) => void;
  onTogglePinToolboxToOverview: (pinned: boolean) => void;
  onOpenToolbox: () => void;
}

function serviceStatePill(state: LocalInstallationDto['state']): { label: string; cls: string } {
  switch (state) {
    case 'listening':
      return { label: '监听中', cls: 'pill-success' };
    case 'starting':
    case 'configuring':
      return { label: '配置/启动中', cls: 'pill-warn' };
    case 'stopping':
      return { label: '停止中', cls: 'pill-warn' };
    case 'needs_attention':
    case 'uncertain':
      return { label: '需处理', cls: 'pill-danger' };
    case 'uninstalled':
      return { label: '未安装', cls: 'pill-neutral' };
    default:
      return { label: '已停止', cls: 'pill-neutral' };
  }
}

export function OverviewPage({
  installRecovery,
  installation,
  networkSnapshot = null,
  initialLoading = false,
  discovery,
  localPeers,
  groups,
  companion,
  agentInstallStates,
  verifyStatuses,
  checkingPeerIds,
  busyAction,
  onToggleListening,
  onSelectPeer,
  onPeerAction,
  onOpenInstall,
  onOpenCreateGrant,
  onOpenAgentInstall,
  onOpenAgentSetup,
  onOpenInstalledAgentApp,
  onOpenPermissionGuide,
  toolboxState,
  activeTransferCount,
  vaultSnapshot,
  onOpenTool,
  onToggleToolPin,
  onTogglePinToolboxToOverview,
  onOpenToolbox,
}: Props) {
  const pinToolboxToOverview = Boolean(toolboxState?.pinToolboxToOverview);
  const pinnedTools = toolboxState?.pinnedTools ?? [];
  const overviewTools = resolveOverviewTools(pinnedTools, toolboxState?.recentTools ?? [], {
    limit: 6,
    includeAll: pinToolboxToOverview,
  });
  const hasPinnedTools = pinnedTools.length > 0;
  const pill = installation
    ? serviceStatePill(installation.state)
    : { label: '读取中', cls: 'pill-neutral' };
  const localPeer = localPeers.find((p) => p.agentId === 'codex');
  const localReady = installation !== null;
  const localStatusTone: DeviceStatusTone = !localReady
    ? 'pending'
    : installation.running
      ? 'connected'
      : installation.state === 'needs_attention' ||
          installation.state === 'starting' ||
          installation.state === 'configuring' ||
          busyAction === 'install'
        ? 'pending'
        : 'offline';
  const codexInstalled = Boolean(installation?.readiness.codexDesktop.ready);
  const codexSkillReady = companion
    ? Boolean(
        companion.cli.upToDate &&
        (companion.skills.find((s) => s.id === 'codex')?.upToDate ?? true),
      )
    : true;
  const codexReady = Boolean(
    codexInstalled && installation?.installed && installation?.running && codexSkillReady,
  );
  const agyInstalled = Boolean(
    installation?.readiness.antigravity.installed ||
    installation?.readiness.antigravity.sidecarReady,
  );
  const agyReady = Boolean(agyInstalled && installation?.readiness.antigravity.sidecarReady);
  const ewLanListening = Boolean(installation?.readiness.easyWork.lanListening);
  const ewInstalled = Boolean(installation?.readiness.easyWork.detected || ewLanListening);
  const ewConnected = localPeers.some(
    (p) =>
      p.agentId === 'easywork' &&
      p.authorizationStatus === 'authorized' &&
      p.connectionStatus === 'connected',
  );
  const ewReady = Boolean(ewInstalled && (ewLanListening || ewConnected));
  const codexDl = agentInstallStates?.codex;
  const agyDl = agentInstallStates?.antigravity;
  const ewDl = agentInstallStates?.easywork;

  return (
    <div>
      {/* Local Host Summary Card */}
      <div className="card local-hero-card">
        <div className="card-header" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <ComputerDeviceAvatar
              platform={installation?.platform}
              statusTone={localStatusTone}
              size="lg"
            />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="card-title" style={{ fontSize: 15 }}>
                  {installation?.hostName ?? '本机 Host'}
                </span>
                {installation?.hostName && <span className="pill pill-neutral">本机</span>}
                <span className={`pill ${pill.cls}`}>
                  <span
                    className={`dot ${
                      installation?.state === 'listening'
                        ? 'dot-success'
                        : installation?.state === 'needs_attention'
                          ? 'dot-danger'
                          : installation?.state === 'configuring' ||
                              installation?.state === 'starting' ||
                              busyAction === 'install'
                            ? 'dot-warn'
                            : 'dot-neutral'
                    }`}
                  />
                  {busyAction === 'install' && !installation?.installed ? '初始化中' : pill.label}
                </span>
              </div>
              <div className="card-subtitle" style={{ marginTop: 4 }}>
                {!localReady
                  ? '正在读取本机 Host 与客户端状态...'
                  : installation.installed
                    ? `端口 ${installation.httpPort}${installation.discoveryPort ? ` · LAN HTTPS ${installation.discoveryPort}` : ''} · ${
                        installation.autostartMode === 'system-managed-autostart'
                          ? '登录自启已启用'
                          : installation.autostartMode === 'session-only'
                            ? '仅当前会话运行'
                            : installation.autostartMode === 'stopped-autostart-suspended'
                              ? '已停止（自启暂挂）'
                              : '登录自启已关闭'
                      }`
                    : installation.state === 'configuring' || busyAction === 'install'
                      ? '正在自动初始化本机 Host 服务...'
                      : installRecovery
                        ? '本机 Host 安装未完成，可重试安装。'
                        : '本机 Host 尚未安装，点击右侧即可自动初始化并启动。'}
              </div>
              <div className="overview-versions" data-testid="component-versions">
                <span>
                  Host <b>{hostVersion(installation)}</b>
                </span>
                <span>
                  CLI <b>{cliVersion(companion)}</b>
                  {companion?.cli.installed && (
                    <span
                      className={
                        companion.cli.upToDate && companion.cli.onPath
                          ? 'version-ready'
                          : 'version-attention'
                      }
                    >
                      {cliStatus(companion)}
                    </span>
                  )}
                </span>
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            {!localReady ? null : !installation.installed ||
              installRecovery ||
              busyAction === 'install' ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={installation.state === 'configuring' || busyAction === 'install'}
                onClick={onOpenInstall}
              >
                {installation.state === 'configuring' || busyAction === 'install'
                  ? '初始化中...'
                  : installRecovery || installation.warnings.length > 0
                    ? '重试安装 Host'
                    : '安装本机 Host'}
              </button>
            ) : (
              <>
                {installation.running && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    title="生成本机 Codex / Antigravity 授权码。EasyWork 在其直连设置中单独配对。"
                    data-testid="overview-share-grant-btn"
                    onClick={onOpenCreateGrant}
                  >
                    分享授权
                  </button>
                )}
                <button
                  type="button"
                  className={installation.running ? 'btn' : 'btn btn-primary'}
                  disabled={busyAction === 'listening'}
                  onClick={() => onToggleListening(!installation.running)}
                >
                  {busyAction === 'listening'
                    ? '处理中...'
                    : installation.running
                      ? '停止监听'
                      : '启动监听'}
                </button>
              </>
            )}
          </div>
        </div>

        {/* Local Agents Visual Strip */}
        <div className="local-agent-strip">
          <div
            className={`local-agent-tile ${localReady && codexInstalled ? 'is-clickable' : ''}`}
            data-testid="overview-agent-card-codex"
            title={localReady && codexInstalled ? '点击打开 Codex 或切换到前台' : undefined}
            onClick={() => {
              if (localReady && codexInstalled) onOpenInstalledAgentApp('codex');
            }}
            role={localReady && codexInstalled ? 'button' : undefined}
            tabIndex={localReady && codexInstalled ? 0 : undefined}
          >
            <div className="local-agent-tile-top">
              <CodexIcon size={24} />
              <div className="local-agent-tile-body">
                <div className="local-agent-tile-title">
                  <span>Codex</span>
                  <span
                    className={`dot ${
                      !localReady
                        ? 'dot-warn'
                        : codexReady
                          ? 'dot-success'
                          : codexInstalled
                            ? 'dot-warn'
                            : 'dot-neutral'
                    }`}
                  />
                </div>
                <div className="local-agent-tile-sub">
                  {!localReady
                    ? '检测中...'
                    : codexDl?.phase === 'downloading'
                      ? `下载中 ${codexDl.percent}%`
                      : codexReady
                        ? '已就绪'
                        : codexInstalled
                          ? '待配置'
                          : '未安装'}
                </div>
              </div>
            </div>
            {localReady && (
              <div className="local-agent-tile-actions">
                {!codexInstalled ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="overview-agent-install-codex"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenAgentInstall('codex');
                    }}
                  >
                    {codexDl?.phase === 'downloading' ? `下载 ${codexDl.percent}%` : '下载安装'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`btn btn-sm ${codexReady ? '' : 'btn-primary'}`}
                      data-testid="overview-agent-setup-codex"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAgentSetup('codex');
                      }}
                    >
                      一键配置
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="overview-agent-open-codex"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInstalledAgentApp('codex');
                      }}
                    >
                      打开
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <div
            className={`local-agent-tile ${localReady && agyInstalled ? 'is-clickable' : ''}`}
            data-testid="overview-agent-card-antigravity"
            title={localReady && agyInstalled ? '点击打开 Antigravity 或切换到前台' : undefined}
            onClick={() => {
              if (localReady && agyInstalled) onOpenInstalledAgentApp('antigravity');
            }}
            role={localReady && agyInstalled ? 'button' : undefined}
            tabIndex={localReady && agyInstalled ? 0 : undefined}
          >
            <div className="local-agent-tile-top">
              <AntigravityIcon size={24} />
              <div className="local-agent-tile-body">
                <div className="local-agent-tile-title">
                  <span>Antigravity</span>
                  <span
                    className={`dot ${
                      !localReady
                        ? 'dot-warn'
                        : agyReady
                          ? 'dot-success'
                          : agyInstalled
                            ? 'dot-warn'
                            : 'dot-neutral'
                    }`}
                  />
                </div>
                <div className="local-agent-tile-sub">
                  {!localReady
                    ? '检测中...'
                    : agyDl?.phase === 'downloading'
                      ? `下载中 ${agyDl.percent}%`
                      : agyReady
                        ? ((localPeer && formatAntigravityMeta(localPeer)) ?? '运行中')
                        : agyInstalled
                          ? '待配置'
                          : '未安装'}
                </div>
              </div>
            </div>
            {localReady && (
              <div className="local-agent-tile-actions">
                {!agyInstalled ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="overview-agent-install-antigravity"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenAgentInstall('antigravity');
                    }}
                  >
                    {agyDl?.phase === 'downloading' ? `下载 ${agyDl.percent}%` : '下载安装'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`btn btn-sm ${agyReady ? '' : 'btn-primary'}`}
                      data-testid="overview-agent-setup-antigravity"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAgentSetup('antigravity');
                      }}
                    >
                      一键配置
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="overview-agent-open-antigravity"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInstalledAgentApp('antigravity');
                      }}
                    >
                      打开
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <div
            className={`local-agent-tile ${localReady && ewInstalled ? 'is-clickable' : ''}`}
            data-testid="overview-agent-card-easywork"
            title={localReady && ewInstalled ? '点击打开 EasyWork 或切换到前台' : undefined}
            onClick={() => {
              if (localReady && ewInstalled) onOpenInstalledAgentApp('easywork');
            }}
            role={localReady && ewInstalled ? 'button' : undefined}
            tabIndex={localReady && ewInstalled ? 0 : undefined}
          >
            <div className="local-agent-tile-top">
              <EasyWorkIcon size={24} />
              <div className="local-agent-tile-body">
                <div className="local-agent-tile-title">
                  <span>EasyWork</span>
                  <span
                    className={`dot ${
                      !localReady
                        ? 'dot-warn'
                        : ewReady
                          ? 'dot-success'
                          : ewInstalled
                            ? 'dot-warn'
                            : 'dot-neutral'
                    }`}
                  />
                </div>
                <div className="local-agent-tile-sub">
                  {!localReady
                    ? '检测中...'
                    : ewDl?.phase === 'downloading'
                      ? `下载中 ${ewDl.percent}%`
                      : ewConnected
                        ? '已接入'
                        : ewLanListening
                          ? '已开启直连'
                          : ewInstalled
                            ? '待配置'
                            : '未安装'}
                </div>
              </div>
            </div>
            {localReady && (
              <div className="local-agent-tile-actions">
                {!ewInstalled ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="overview-agent-install-easywork"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenAgentInstall('easywork');
                    }}
                  >
                    {ewDl?.phase === 'downloading' ? `下载 ${ewDl.percent}%` : '下载安装'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`btn btn-sm ${ewReady ? '' : 'btn-primary'}`}
                      data-testid="overview-agent-setup-easywork"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAgentSetup('easywork');
                      }}
                    >
                      一键配置
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="overview-agent-open-easywork"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInstalledAgentApp('easywork');
                      }}
                    >
                      打开
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Pinned Toolbox Card (above LAN computers when user pins Toolbox to Overview top) */}
      {pinToolboxToOverview && (
        <div className="card" data-testid="overview-recent-tools-card" data-toolbox-pinned="true">
          <div className="card-header" style={{ marginBottom: 12 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <h2 className="card-title">工具箱</h2>
                <span className="pill pill-neutral">已固定到首页</span>
              </div>
              <div className="card-subtitle">已固定展示在首页顶部，点开即可使用</div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="overview-toggle-toolbox-pin-btn"
                onClick={() => onTogglePinToolboxToOverview(false)}
              >
                取消固定
              </button>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="overview-all-tools-btn"
                onClick={onOpenToolbox}
              >
                全部工具
              </button>
            </div>
          </div>
          <div className="tool-card-grid">
            {overviewTools.map(({ tool, pinned }) => {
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
                  pinned={pinned}
                  onTogglePin={() => onToggleToolPin(tool.id)}
                  onClick={() => onOpenTool(tool.id)}
                  testId={`overview-tool-card-${tool.id}`}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* Merged-Computer / Per-Agent Table */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              {networkSnapshot?.config.networkMode &&
              networkSnapshot.config.networkMode !== 'direct'
                ? '其他电脑'
                : '局域网中的其他电脑'}
            </h2>
            <div className="card-subtitle">
              {initialLoading && groups.length === 0
                ? '正在读取局域网与已保存电脑...'
                : discovery.scanning
                  ? '正在查找其他电脑…'
                  : [
                      `共 ${groups.length} 台`,
                      discovery.permissionStatus === 'policy_denied' ? null : discovery.message,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
            </div>
          </div>
          {discovery.permissionStatus === 'policy_denied' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <span className="pill pill-warn">本地网络权限受限</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-action="open-permission-guide"
                onClick={onOpenPermissionGuide}
              >
                去开启权限
              </button>
            </div>
          )}
        </div>

        {groups.length === 0 ? (
          <div className="empty-state">
            {initialLoading
              ? '正在读取电脑列表，请稍候...'
              : discovery.scanning
                ? '发现的电脑将显示在这里。'
                : '暂无其他电脑。可在发现页重新扫描或手动输入 HTTPS 地址。'}
          </div>
        ) : (
          <PeerTable
            groups={groups}
            checkingPeerIds={checkingPeerIds}
            verifyStatuses={verifyStatuses}
            onPeerAction={onPeerAction}
            onSelectPeer={onSelectPeer}
          />
        )}
      </div>

      {/* Recently Used / Pinned Tools Card (default position below LAN computers) */}
      {!pinToolboxToOverview && (
        <div className="card" data-testid="overview-recent-tools-card" data-toolbox-pinned="false">
          <div className="card-header" style={{ marginBottom: 12 }}>
            <div>
              <h2 className="card-title">{hasPinnedTools ? '常用工具' : '最近使用的工具'}</h2>
              <div className="card-subtitle">
                {hasPinnedTools
                  ? '已固定工具始终置顶，其余按最近使用排序'
                  : '快捷进入常用工具，也可将工具箱固定到首页顶部'}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="overview-toggle-toolbox-pin-btn"
                onClick={() => onTogglePinToolboxToOverview(true)}
              >
                固定到顶部
              </button>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="overview-all-tools-btn"
                onClick={onOpenToolbox}
              >
                全部工具
              </button>
            </div>
          </div>
          <div className="tool-card-grid">
            {overviewTools.map(({ tool, pinned }) => {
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
                  pinned={pinned}
                  onTogglePin={() => onToggleToolPin(tool.id)}
                  onClick={() => onOpenTool(tool.id)}
                  testId={`overview-tool-card-${tool.id}`}
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
