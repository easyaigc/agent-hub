import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccessGrantsSnapshotDto,
  AgentInstallStateDto,
  CompanionStatusDto,
  CreateAccessGrantInputDto,
  DesktopUpdateStateDto,
  DiagnosticEntryDto,
  DiscoverySessionDto,
  InboundBindingsSnapshotDto,
  InstallableAgentId,
  LocalInstallationDto,
  NetworkModeSnapshotDto,
  PairHostInput,
  PeerComputerDto,
  UpdateNetworkModeInputDto,
} from '../shared/ipc-contract.js';
import { buildComputerLists } from '../shared/peer-groups.js';
import { hostInstallationReady, hostInstallErrorCode } from '../shared/host-install.js';
import { formatUserVisibleError } from '../shared/redaction.js';
import agentHubBrandIcon from './assets/agent-hub-icon.png';
import { AgentInstallModal } from './components/AgentInstallModal.js';
import { AgentSetupModal } from './components/AgentSetupModal.js';
import { AuthorizationPage } from './components/AuthorizationPage.js';
import { CreateGrantModal } from './components/CreateGrantModal.js';
import { DiscoveryPage } from './components/DiscoveryPage.js';
import { EarlyStartupUpdatePrompt } from './components/EarlyStartupUpdatePrompt.js';
import { HostDetailDrawer } from './components/HostDetailDrawer.js';
import { HostInstallRecovery } from './components/HostInstallRecovery.js';
import { LocalNetworkPermissionModal } from './components/LocalNetworkPermissionModal.js';
import { LocalServicePage } from './components/LocalServicePage.js';
import {
  OverviewPage,
  type PeerAgentKind,
  type PeerPrimaryActionKind,
  type VerifyButtonStatus,
} from './components/OverviewPage.js';
import {
  isPeerAgentLiveConnected,
  isPeerConfigInvalid,
  isWorkspaceUnavailable,
} from './components/peer-status.js';
import { PairingModal } from './components/PairingModal.js';
import { ScheduledTasksPage } from './components/ScheduledTasksPage.js';
import { SettingsPage } from './components/SettingsPage.js';
import { SidebarUpdateControl } from './components/SidebarUpdateControl.js';
import { WindowsTitlebar } from './components/WindowsTitlebar.js';

type NavTab = 'overview' | 'service' | 'discovery' | 'schedules' | 'authorization' | 'settings';

const INITIAL_DISCOVERY: DiscoverySessionDto = {
  scanning: false,
  generation: 0,
  permissionStatus: 'unknown',
  candidates: [],
};

const INITIAL_INBOUND: InboundBindingsSnapshotDto = {
  supported: true,
  stale: false,
  checkedAt: null,
  bindings: [],
};

const INITIAL_GRANTS: AccessGrantsSnapshotDto = {
  supported: true,
  stale: false,
  checkedAt: null,
  grants: [],
};

export function App() {
  const windowsChrome = window.hostDesktop.platform === 'win32';
  const [tab, setTab] = useState<NavTab>('overview');
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const [contentScrolled, setContentScrolled] = useState(false);
  const [installation, setInstallation] = useState<LocalInstallationDto | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const installPending = useRef(false);
  const installationRead = useRef(0);
  const grantsRead = useRef(0);
  const [networkSnapshot, setNetworkSnapshot] = useState<NetworkModeSnapshotDto | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [discovery, setDiscovery] = useState<DiscoverySessionDto>(INITIAL_DISCOVERY);
  const [peers, setPeers] = useState<readonly PeerComputerDto[]>([]);
  const [inbound, setInbound] = useState<InboundBindingsSnapshotDto>(INITIAL_INBOUND);
  const [grants, setGrants] = useState<AccessGrantsSnapshotDto>(INITIAL_GRANTS);
  const [scheduledTaskCount, setScheduledTaskCount] = useState<number>(0);
  const [showCreateGrantModal, setShowCreateGrantModal] = useState(false);
  const [diagnostics, setDiagnostics] = useState<readonly DiagnosticEntryDto[]>([]);
  const [updateState, setUpdateState] = useState<DesktopUpdateStateDto | null>(null);
  const [installUpdatePending, setInstallUpdatePending] = useState(false);
  const installUpdateInFlight = useRef(false);
  const [updateRecoveryPending, setUpdateRecoveryPending] = useState<
    'recover' | 'reset' | 'recheck' | null
  >(null);
  const [updateRecoveryFeedback, setUpdateRecoveryFeedback] = useState<{
    message: string;
    canResetRecord?: boolean;
    failed?: boolean;
    agentPrompt?: string;
    reasonCode?: string;
  } | null>(null);
  const [copiedRecoveryPrompt, setCopiedRecoveryPrompt] = useState(false);
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null);
  const [dismissedNoticeAt, setDismissedNoticeAt] = useState<string | null>(null);
  const [dismissedEarlyUpdateVersion, setDismissedEarlyUpdateVersion] = useState<string | null>(
    null,
  );
  const [focusUpdateRequest, setFocusUpdateRequest] = useState(0);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [selectedPeerFocus, setSelectedPeerFocus] = useState<PeerAgentKind>('codex');
  const [pairingPeer, setPairingPeer] = useState<PeerComputerDto | null>(null);
  const [agentInstallStates, setAgentInstallStates] = useState<Record<
    InstallableAgentId,
    AgentInstallStateDto
  > | null>(null);
  const [companion, setCompanion] = useState<CompanionStatusDto | null>(null);
  const [installModalAgent, setInstallModalAgent] = useState<InstallableAgentId | null>(null);
  const [setupModalAgent, setSetupModalAgent] = useState<InstallableAgentId | null>(null);
  const [showPermissionModal, setShowPermissionModal] = useState(false);
  const [autoPromptedPermission, setAutoPromptedPermission] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [checkingPeerIds, setCheckingPeerIds] = useState<ReadonlySet<string>>(() => new Set());
  const probingPeerIdsRef = useRef<Set<string>>(new Set());
  const [verifyStatuses, setVerifyStatuses] = useState<Record<string, VerifyButtonStatus>>({});
  const verifyTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [toast, setToast] = useState<{
    text: string;
    tone: 'success' | 'danger' | 'neutral';
  } | null>(null);

  const showToast = useCallback(
    (text: string, tone: 'success' | 'danger' | 'neutral' = 'success') => {
      setToast({ text, tone });
      setTimeout(() => {
        setToast((prev) => (prev?.text === text ? null : prev));
      }, 3500);
    },
    [],
  );

  const refreshScheduledTaskCount = useCallback(async () => {
    try {
      const sched = await window.hostDesktop.listScheduledTasks();
      setScheduledTaskCount(sched.tasks.length);
    } catch {
      /* Non-blocking background badge refresh; never gate startup readiness on remote peers. */
    }
  }, []);

  const probePeersInBackground = useCallback((targets: readonly PeerComputerDto[]) => {
    const freshTargets = targets.filter((p) => !probingPeerIdsRef.current.has(p.id));
    if (freshTargets.length === 0) return;
    for (const p of freshTargets) probingPeerIdsRef.current.add(p.id);
    setCheckingPeerIds((prev) => {
      const next = new Set(prev);
      for (const p of freshTargets) next.add(p.id);
      return next;
    });
    void Promise.allSettled(
      freshTargets.map(async (p) => {
        try {
          const verified = await window.hostDesktop.verifyPeer(p.id);
          if (verified.connectionStatus === 'connected' && verified.supportsAntigravity) {
            await window.hostDesktop.getPeerAntigravityStatus(verified.id).catch(() => {
              /* Best-effort Antigravity readiness refresh. */
            });
          }
        } catch {
          /* Verification error is already persisted on the peer snapshot. */
        } finally {
          probingPeerIdsRef.current.delete(p.id);
          setCheckingPeerIds((prev) => {
            if (!prev.has(p.id)) return prev;
            const next = new Set(prev);
            next.delete(p.id);
            return next;
          });
        }
      }),
    );
  }, []);

  const refreshAll = useCallback(async () => {
    const read = ++installationRead.current;
    const grantRead = ++grantsRead.current;
    const safe = <T,>(fn: () => Promise<T>): Promise<T> => {
      try {
        return fn();
      } catch (err) {
        return Promise.reject(err);
      }
    };
    // Kick off remote-inclusive scheduled-task count asynchronously so offline peers never block
    // initial render or confirmRendererReady() during post-update swap verification.
    void refreshScheduledTaskCount();
    const [
      instRes,
      peersRes,
      inboundRes,
      grantsRes,
      diagRes,
      agentInstallsRes,
      companionRes,
      networkRes,
    ] = await Promise.allSettled([
      safe(() => window.hostDesktop.inspectInstallation()),
      safe(() => window.hostDesktop.getPeersSnapshot()),
      safe(() => window.hostDesktop.listInboundBindings()),
      safe(() => window.hostDesktop.listAccessGrants()),
      safe(() => window.hostDesktop.getDiagnostics()),
      safe(() => window.hostDesktop.getAgentInstallStates()),
      safe(() => window.hostDesktop.getCompanionStatus()),
      safe(() => window.hostDesktop.getNetworkModeSnapshot()),
    ]);
    if (instRes.status === 'fulfilled' && read === installationRead.current) {
      setInstallation(instRes.value);
      if (hostInstallationReady(instRes.value)) setInstallError(null);
    }
    if (peersRes.status === 'fulfilled') {
      setDiscovery(peersRes.value.discovery);
      setPeers(peersRes.value.peers);
      // Automatically probe any newly arrived authorized peer whose reachability is still unknown
      // (e.g., an inbound reciprocal peer written by Host Agent while this window stayed open).
      const uncheckedAuthorized = peersRes.value.peers.filter(
        (p) =>
          p.authorizationStatus === 'authorized' &&
          !isPeerConfigInvalid(p) &&
          p.connectionStatus === 'disconnected' &&
          p.reachabilityStatus === 'unknown' &&
          p.lastErrorCode !== 'USER_DISCONNECTED',
      );
      if (uncheckedAuthorized.length > 0) {
        probePeersInBackground(uncheckedAuthorized);
      }
    }
    if (grantRead === grantsRead.current) {
      if (inboundRes.status === 'fulfilled') setInbound(inboundRes.value);
      if (grantsRes.status === 'fulfilled') setGrants(grantsRes.value);
    }
    if (diagRes.status === 'fulfilled') setDiagnostics(diagRes.value);
    if (agentInstallsRes.status === 'fulfilled') setAgentInstallStates(agentInstallsRes.value);
    if (companionRes.status === 'fulfilled') setCompanion(companionRes.value);
    if (networkRes.status === 'fulfilled') setNetworkSnapshot(networkRes.value);
    setInitialLoading(false);
  }, [probePeersInBackground, refreshScheduledTaskCount]);

  useEffect(() => {
    let acceptInitialSnapshot = true;
    const unsubscribe = window.hostDesktop.onUpdateStateChanged((nextState) => {
      acceptInitialSnapshot = false;
      setUpdateState(nextState);
    });
    // A live update can arrive before the initial IPC read resolves.
    void window.hostDesktop.getUpdateState().then(
      (snapshot) => {
        if (acceptInitialSnapshot) setUpdateState(snapshot);
      },
      () => {
        /* Later updater events can still populate the sidebar. */
      },
    );
    return () => {
      acceptInitialSnapshot = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    void refreshAll().then(() => {
      void window.hostDesktop.confirmRendererReady();
      // Non-blocking startup connectivity check for valid authorized peers (Codex + Antigravity v2)
      void window.hostDesktop
        .getPeersSnapshot()
        .then((snap) => {
          const targets = snap.peers.filter(
            (p) => p.authorizationStatus === 'authorized' && !isPeerConfigInvalid(p),
          );
          probePeersInBackground(targets);
        })
        .catch(() => {
          /* Non-blocking startup check. */
        });
    });
    const unsubscribeState = window.hostDesktop.onStateChanged(() => {
      void refreshAll();
    });
    const unsubscribeFocusDownloads = window.hostDesktop.onOpenDownloadsFocus(() => {
      setFocusUpdateRequest((n) => n + 1);
    });
    const unsubscribeAgentInstall = window.hostDesktop.onAgentInstallStateChanged((next) => {
      setAgentInstallStates((prev) =>
        prev
          ? { ...prev, [next.agentId]: next }
          : ({ [next.agentId]: next } as Record<InstallableAgentId, AgentInstallStateDto>),
      );
    });
    return () => {
      unsubscribeState();
      unsubscribeFocusDownloads();
      unsubscribeAgentInstall();
    };
  }, [refreshAll]);

  useEffect(() => {
    if (discovery.permissionStatus === 'policy_denied' && !autoPromptedPermission) {
      setShowPermissionModal(true);
      setAutoPromptedPermission(true);
    } else if (discovery.permissionStatus === 'granted' && showPermissionModal) {
      setShowPermissionModal(false);
    }
  }, [discovery.permissionStatus, autoPromptedPermission, showPermissionModal]);

  const handleToggleListening = async (enabled: boolean) => {
    setBusyAction('listening');
    try {
      const res = await window.hostDesktop.setListening(enabled);
      setInstallation(res.installation);
      showToast(enabled ? '本机 Host 已开始监听' : '本机 Host 已停止监听（已保留配置与授权）');
    } catch (err) {
      showToast(formatUserVisibleError(err, '操作失败'), 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateNetworkMode = async (
    input: UpdateNetworkModeInputDto,
  ): Promise<NetworkModeSnapshotDto> => {
    const next = await window.hostDesktop.updateNetworkMode(input);
    setNetworkSnapshot(next);
    showToast(
      next.config.networkMode === 'direct'
        ? '已切换为局域网 / Tailscale 直连模式'
        : next.config.networkMode === 'relay'
          ? '已保存并切换为纯中继模式'
          : '已保存并切换为混合模式（直连优先 + 中继兜底）',
    );
    void refreshAll();
    return next;
  };

  const handleToggleAutostart = async (enabled: boolean) => {
    setBusyAction('autostart');
    try {
      const res = await window.hostDesktop.setLoginAutostart(enabled);
      setInstallation(res.installation);
      showToast(enabled ? '已开启登录自动启动偏好' : '已切换为仅当前会话模式（关闭登录自启）');
    } catch (err) {
      showToast(formatUserVisibleError(err, '切换登录自启失败'), 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartScan = async () => {
    const snap = await window.hostDesktop.discoverHosts({ durationMs: 6000 });
    setDiscovery(snap);
    await refreshAll();
  };

  const handleStopScan = async () => {
    const snap = await window.hostDesktop.stopDiscovery();
    setDiscovery(snap);
    await refreshAll();
  };

  const handleProbeManual = async (url: string) => {
    const peer = await window.hostDesktop.probeManualHost(url);
    await refreshAll();
    if (peer.isLocalMachine) {
      setSelectedPeerId(null);
      setTab('overview');
      showToast('这是本机地址，可直接在总览管理，无需配对。', 'neutral');
      return;
    }
    setSelectedPeerId(peer.id);
    setSelectedPeerFocus(peer.agentId);
    showToast(`已核验 ${peer.name} 的真实 TLS 证书与机器身份`);
  };

  const handlePairSubmit = async (input: PairHostInput) => {
    const paired = await window.hostDesktop.pairHost(input);
    await refreshAll();
    if (paired.reciprocalOutcome) {
      const tone =
        paired.reciprocalOutcome.status === 'completed'
          ? 'success'
          : paired.reciprocalOutcome.status === 'unknown'
            ? 'neutral'
            : 'neutral';
      showToast(paired.reciprocalOutcome.message, tone);
    } else {
      showToast('配对成功，已保存独立设备凭据并完成连接核验');
    }
  };

  const handleSelectPeer = (peer: PeerComputerDto, focus: PeerAgentKind = 'codex') => {
    setSelectedPeerId(peer.id);
    setSelectedPeerFocus(focus);
  };

  const setInlineVerifyStatus = useCallback(
    (key: string, status: VerifyButtonStatus, resetAfterMs?: number) => {
      const existingTimer = verifyTimersRef.current[key];
      if (existingTimer) {
        clearTimeout(existingTimer);
        delete verifyTimersRef.current[key];
      }
      setVerifyStatuses((prev) => ({ ...prev, [key]: status }));
      if (resetAfterMs) {
        verifyTimersRef.current[key] = setTimeout(() => {
          delete verifyTimersRef.current[key];
          setVerifyStatuses((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }, resetAfterMs);
      }
    },
    [],
  );

  const handleVerifyPeer = async (
    peerId: string,
    kind: PeerAgentKind = 'codex',
    verb: 'verify' | 'reconnect' = 'verify',
  ) => {
    const key = `${peerId}:${kind}`;
    setInlineVerifyStatus(key, { phase: 'verifying', verb });
    try {
      const verified = await window.hostDesktop.verifyPeer(peerId);
      if (kind === 'antigravity' && isWorkspaceUnavailable(verified)) {
        await refreshAll();
        setInlineVerifyStatus(
          key,
          verified.antigravity?.ready
            ? { phase: 'ok', verb }
            : {
                phase: 'fail',
                verb: 'verify',
                message: verified.antigravity ? 'Antigravity 尚未启动' : 'Antigravity 核验失败',
              },
          2200,
        );
        return;
      }
      if (
        verified.connectionStatus === 'connected' &&
        verified.authorizationStatus === 'authorized'
      ) {
        if (verified.supportsAntigravity) {
          await window.hostDesktop.getPeerAntigravityStatus(verified.id).catch(() => {
            /* Best-effort Antigravity refresh after reconnect. */
          });
        }
        await refreshAll();
        setInlineVerifyStatus(key, { phase: 'ok', verb }, 2200);
      } else {
        await refreshAll();
        setInlineVerifyStatus(
          key,
          {
            phase: 'fail',
            verb,
            message: verified.lastError || (verb === 'reconnect' ? '对方仍离线' : '连接核验失败'),
          },
          2800,
        );
      }
    } catch (err) {
      void refreshAll();
      setInlineVerifyStatus(
        key,
        { phase: 'fail', verb, message: formatUserVisibleError(err, '连接核验失败') },
        2800,
      );
    }
  };

  const handleVerifyAntigravity = async (peer: PeerComputerDto) => {
    const key = `${peer.id}:antigravity`;
    setInlineVerifyStatus(key, { phase: 'verifying', verb: 'verify' });
    try {
      const summary = await window.hostDesktop.getPeerAntigravityStatus(peer.id);
      await refreshAll();
      if (summary.ready) {
        setInlineVerifyStatus(key, { phase: 'ok', verb: 'verify' }, 2200);
      } else {
        setInlineVerifyStatus(
          key,
          { phase: 'fail', verb: 'verify', message: 'Antigravity 尚未启动' },
          2800,
        );
      }
    } catch (err) {
      void refreshAll();
      setInlineVerifyStatus(
        key,
        {
          phase: 'fail',
          verb: 'verify',
          message: formatUserVisibleError(err, 'Antigravity 核验失败'),
        },
        2800,
      );
    }
  };

  const handleRepairPeer = async (peer: PeerComputerDto) => {
    setSelectedPeerId(null);
    if (peer.certificateChanged || peer.reachabilityStatus === 'tls_mismatch') {
      const endpoint = peer.routes.find((r) => r.active)?.endpoint ?? peer.routes[0]?.endpoint;
      if (endpoint) {
        try {
          const fresh = await window.hostDesktop.probeManualHost(endpoint);
          if (fresh.id !== peer.id) throw new Error('目标身份已变化，请重新扫描并核对电脑');
          await refreshAll();
          setPairingPeer({
            ...peer,
            ...(fresh.easyWorkPairing ? { easyWorkPairing: fresh.easyWorkPairing } : {}),
            fingerprint: fresh.fingerprint,
            routes: fresh.routes.length > 0 ? fresh.routes : peer.routes,
          });
          return;
        } catch (err) {
          showToast(
            formatUserVisibleError(err, '无法读取目标最新证书指纹，请确认对方电脑在线后重试'),
            'danger',
          );
          return;
        }
      }
    }
    setPairingPeer(peer);
  };

  const handlePeerAction = (
    peer: PeerComputerDto,
    kind: PeerAgentKind,
    actionKind: PeerPrimaryActionKind,
  ) => {
    switch (actionKind) {
      case 'verify':
        if (kind === 'antigravity') void handleVerifyAntigravity(peer);
        else void handleVerifyPeer(peer.id, kind, 'verify');
        break;
      case 'reconnect':
        void handleVerifyPeer(peer.id, kind, 'reconnect');
        break;
      case 'pair':
      case 'recover':
        setSelectedPeerId(null);
        setPairingPeer(peer);
        break;
      case 'repair':
        void handleRepairPeer(peer);
        break;
      case 'remove':
        void handleForgetPeer(peer.id);
        break;
      case 'checking':
        break;
    }
  };

  const handleDisconnectPeer = async (peerId: string) => {
    await window.hostDesktop.closePeerConnection(peerId);
    await refreshAll();
    showToast('已断开连接（保留本机配置与设备凭据）');
  };

  const handleForgetPeer = async (peerId: string) => {
    await window.hostDesktop.forgetPeer(peerId);
    if (selectedPeerId === peerId) setSelectedPeerId(null);
    await refreshAll();
    showToast('已移除本机连接记录与设备密钥');
  };

  const handleRevokeInbound = async (publicKeySha256: string) => {
    const opId = crypto.randomUUID();
    const res = await window.hostDesktop.revokeInboundBinding({
      publicKeySha256,
      clientOperationId: opId,
    });
    setInbound(res.snapshot);
  };

  const handleSetInboundAlias = async (publicKeySha256: string, alias: string) => {
    const snap = await window.hostDesktop.setInboundBindingAlias(publicKeySha256, alias);
    setInbound(snap);
  };

  const handleExtendInboundBinding = async (publicKeySha256: string, expiresAt: string) => {
    const res = await window.hostDesktop.updateInboundBindingExpiry({ publicKeySha256, expiresAt });
    setInbound(res.snapshot);
    showToast('已延长该设备的临时授权有效期');
  };

  const retryHostSync = async () => {
    try {
      await window.hostDesktop.retryHostSync();
    } finally {
      await refreshAll();
    }
  };

  const openGrantModal = () => {
    setShowCreateGrantModal(true);
    void refreshAll();
  };

  const handleCreateGrant = async (input: CreateAccessGrantInputDto) => {
    const res = await window.hostDesktop.createAccessGrant(input);
    grantsRead.current++;
    setGrants(res.snapshot);
    return res.created;
  };

  const handleExtendGrant = async (grantId: string, accessExpiresAt: string) => {
    const res = await window.hostDesktop.updateAccessGrantExpiry({ grantId, accessExpiresAt });
    grantsRead.current++;
    setGrants(res.snapshot);
    const nextInbound = await window.hostDesktop.listInboundBindings();
    setInbound(nextInbound);
    showToast('已延长授权码及关联设备的有效期');
  };

  const handleRevokeGrant = async (grantId: string) => {
    const res = await window.hostDesktop.revokeAccessGrant(grantId);
    grantsRead.current++;
    setGrants(res.snapshot);
    const nextInbound = await window.hostDesktop.listInboundBindings();
    setInbound(nextInbound);
  };

  const handlePruneGrants = async () => {
    const res = await window.hostDesktop.pruneAccessGrants();
    grantsRead.current++;
    setGrants(res.snapshot);
    showToast(`已清理 ${res.removedCount} 条已失效授权码记录`, 'neutral');
  };

  const handleCopyText = async (text: string) => {
    await window.hostDesktop.copyTextToClipboard(text);
  };

  const handleInstallHost = async () => {
    if (installPending.current) return;
    installPending.current = true;
    setInstallError(null);
    setBusyAction('install');
    try {
      const res = await window.hostDesktop.applyInstall({ loginAutostartPreference: true });
      installationRead.current++;
      setInstallation(res.installation);
      if (res.receipt.state !== 'confirmed' || !hostInstallationReady(res.installation)) {
        setInstallError('HOST_PROGRAM_NOT_CONFIRMED');
        return;
      }
      void refreshAll();
      void window.hostDesktop.discoverHosts({ durationMs: 4000 }).catch(() => {});
      showToast('本机 Host 已完成安装并开始监听');
    } catch (err) {
      setInstallError(hostInstallErrorCode(err));
      void refreshAll();
    } finally {
      installPending.current = false;
      setBusyAction(null);
    }
  };

  const handleUninstallHost = async (purgeState: boolean) => {
    setBusyAction('uninstall');
    try {
      const res = await window.hostDesktop.uninstallHost({ purgeState });
      setInstallError(null);
      setInstallation(res.installation);
      await refreshAll();
      showToast(
        purgeState
          ? '已彻底卸载本机 Host 并清除状态，回到未安装状态'
          : '已卸载本机 Host 服务（已保留原身份与配对数据）',
      );
    } catch (err) {
      showToast(formatUserVisibleError(err, '卸载本机 Host 失败'), 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenAgentInstall = (agentId: InstallableAgentId) => {
    setSetupModalAgent(null);
    setInstallModalAgent(agentId);
  };

  const handleOpenAgentSetup = (agentId: InstallableAgentId) => {
    setInstallModalAgent(null);
    setSetupModalAgent(agentId);
  };

  const handleSyncCompanion = async () => {
    try {
      const res = await window.hostDesktop.installCompanion();
      setCompanion(res.status);
      showToast(res.status.summary, res.status.needsSync ? 'danger' : undefined);
      await refreshAll();
    } catch (err) {
      showToast(formatUserVisibleError(err, '同步 CLI 与 SKILL 失败'), 'danger');
    }
  };

  const handleResolveAgentInstaller = useCallback(async (agentId: InstallableAgentId) => {
    try {
      const next = await window.hostDesktop.resolveAgentInstaller(agentId);
      setAgentInstallStates((prev) =>
        prev
          ? { ...prev, [agentId]: next }
          : ({ [agentId]: next } as Record<InstallableAgentId, AgentInstallStateDto>),
      );
    } catch {
      /* Error state emitted via onAgentInstallStateChanged. */
    }
  }, []);

  const handleStartAgentInstall = async (agentId: InstallableAgentId) => {
    try {
      const next = await window.hostDesktop.startAgentInstall(agentId);
      setAgentInstallStates((prev) =>
        prev
          ? { ...prev, [agentId]: next }
          : ({ [agentId]: next } as Record<InstallableAgentId, AgentInstallStateDto>),
      );
      if (next.phase === 'completed') {
        showToast(`${next.displayName} 安装包已下载并打开`);
      }
    } catch (err) {
      showToast(formatUserVisibleError(err, '下载安装包失败'), 'danger');
    }
  };

  const handleCancelAgentInstall = async (agentId: InstallableAgentId) => {
    const next = await window.hostDesktop.cancelAgentInstall(agentId);
    setAgentInstallStates((prev) =>
      prev
        ? { ...prev, [agentId]: next }
        : ({ [agentId]: next } as Record<InstallableAgentId, AgentInstallStateDto>),
    );
    showToast('已取消下载', 'neutral');
  };

  const handleOpenAgentInstallerFile = async (agentId: InstallableAgentId) => {
    try {
      await window.hostDesktop.openAgentInstallerFile(agentId);
    } catch (err) {
      showToast(formatUserVisibleError(err, '打开安装包失败'), 'danger');
    }
  };

  const handleOpenAgentOfficialPage = async (agentId: InstallableAgentId) => {
    try {
      await window.hostDesktop.openAgentOfficialPage(agentId);
      showToast('已在系统浏览器打开官方下载页', 'neutral');
    } catch (err) {
      showToast(formatUserVisibleError(err, '打开官方下载页失败'), 'danger');
    }
  };

  const handleOpenInstalledAgentApp = async (agentId: InstallableAgentId) => {
    try {
      const res = await window.hostDesktop.openInstalledAgentApp(agentId);
      if (!res.opened) {
        setInstallModalAgent(agentId);
      }
    } catch (err) {
      showToast(formatUserVisibleError(err, '打开应用失败'), 'danger');
    }
  };

  const handleOpenEasyWork = async () => {
    const res = await window.hostDesktop.openEasyWorkEntry();
    showToast(res.message);
  };

  const handleOpenAntigravity = async () => {
    const res = await window.hostDesktop.openAntigravityApp();
    showToast(res.message, res.opened ? 'success' : 'neutral');
  };

  const handleOpenLocalNetworkSettings = async () => {
    const res = await window.hostDesktop.openLocalNetworkSettings();
    showToast(res.message, res.opened ? 'success' : 'neutral');
  };

  const handleExportDiagnostics = async () => {
    const res = await window.hostDesktop.exportDiagnostics();
    showToast(`已导出脱敏诊断文件 ${res.filename}（共 ${res.count} 条）`);
  };

  const handleOpenReleaseUrl = async (url: string) => {
    try {
      await window.hostDesktop.openTrustedReleaseUrl(url);
      showToast('已在系统浏览器打开受信链接', 'neutral');
    } catch (err) {
      showToast(formatUserVisibleError(err, '打开链接被拒绝'), 'danger');
    }
  };

  const handleCancelUpdate = async () => {
    try {
      const state = await window.hostDesktop.cancelUpdateDownload();
      if (state.status === 'available') {
        showToast('已取消更新下载', 'neutral');
      } else if (state.status === 'error') {
        showToast(state.errorMessage ?? '取消更新下载失败', 'danger');
      }
    } catch (err) {
      showToast(formatUserVisibleError(err, '取消更新下载失败'), 'danger');
    }
  };

  const handleInstallUpdate = async () => {
    if (installUpdateInFlight.current) return;
    installUpdateInFlight.current = true;
    setInstallUpdatePending(true);
    setToast(null);
    try {
      const res = await window.hostDesktop.installDownloadedUpdate();
      setUpdateState(res.state);
      if (!res.accepted) {
        showToast(res.state.errorMessage ?? '当前暂无法自动安装，请重试或手动下载', 'danger');
      }
    } catch (err) {
      showToast(formatUserVisibleError(err, '启动安装更新失败'), 'danger');
    } finally {
      installUpdateInFlight.current = false;
      setInstallUpdatePending(false);
    }
  };

  const handleEarlyDownloadAndInstall = async () => {
    if (installUpdateInFlight.current) return;
    setToast(null);
    try {
      const downloaded = await window.hostDesktop.downloadUpdate();
      setUpdateState(downloaded);
      if (downloaded.status === 'downloaded' && downloaded.installReady) {
        await handleInstallUpdate();
      } else if (downloaded.status === 'error') {
        showToast(downloaded.errorMessage ?? '下载更新失败，请重试或手动下载', 'danger');
      }
    } catch (err) {
      showToast(formatUserVisibleError(err, '下载更新失败'), 'danger');
    }
  };

  useEffect(() => {
    setUpdateRecoveryFeedback(null);
    setCopiedRecoveryPrompt(false);
  }, [updateState?.reconciledNotice?.observedAt]);

  const handleRecoverPendingUpdate = async (resetCorruptedRecord = false) => {
    if (updateRecoveryPending) return;
    setUpdateRecoveryPending(resetCorruptedRecord ? 'reset' : 'recover');
    setUpdateRecoveryFeedback(null);
    try {
      const res = await window.hostDesktop.recoverPendingUpdate(
        resetCorruptedRecord ? { resetCorruptedRecord: true } : undefined,
      );
      setUpdateState(res.state);
      if (res.resolved) {
        setUpdateRecoveryFeedback(null);
        showToast(res.message, 'success');
      } else {
        setUpdateRecoveryFeedback({
          message: res.message,
          ...(res.canResetRecord ? { canResetRecord: true } : {}),
          ...(res.agentPrompt ? { agentPrompt: res.agentPrompt } : {}),
          ...(res.reason ? { reasonCode: res.reason } : {}),
          failed: true,
        });
        showToast(res.message, 'danger');
      }
    } catch (err) {
      const msg = formatUserVisibleError(err, '执行更新恢复失败');
      setUpdateRecoveryFeedback({ message: msg, failed: true });
      showToast(msg, 'danger');
    } finally {
      setUpdateRecoveryPending(null);
    }
  };

  const handleCopyUpdateRecoveryPrompt = async (override?: {
    prompt?: string;
    lastErrorMessage?: string;
    reasonCode?: string;
  }) => {
    try {
      let prompt = override?.prompt ?? updateRecoveryFeedback?.agentPrompt;
      if (!prompt) {
        const res = await window.hostDesktop.getUpdateRecoveryPrompt({
          ...(override?.lastErrorMessage
            ? { lastErrorMessage: override.lastErrorMessage }
            : updateRecoveryFeedback?.message
              ? { lastErrorMessage: updateRecoveryFeedback.message }
              : {}),
          ...(override?.reasonCode
            ? { reasonCode: override.reasonCode }
            : updateRecoveryFeedback?.reasonCode
              ? { reasonCode: updateRecoveryFeedback.reasonCode }
              : {}),
        });
        prompt = res.prompt;
      }
      await window.hostDesktop.copyTextToClipboard(prompt);
      setCopiedRecoveryPrompt(true);
      setTimeout(() => setCopiedRecoveryPrompt(false), 2500);
      showToast(
        '已复制排障提示词，粘贴到 Codex / Antigravity 等 Agent 软件即可协助处理',
        'success',
      );
    } catch (err) {
      showToast(formatUserVisibleError(err, '复制排障提示词失败'), 'danger');
    }
  };

  const handleOpenUpdateDirectory = async () => {
    try {
      const res = await window.hostDesktop.openUpdateDirectory();
      if (res.opened) {
        showToast('已在文件管理器中打开更新目录', 'neutral');
      } else {
        showToast(res.message ?? '无法打开更新目录', 'danger');
      }
    } catch (err) {
      showToast(formatUserVisibleError(err, '打开更新目录失败'), 'danger');
    }
  };

  const handleRetryCheckUpdates = async () => {
    if (updateRecoveryPending) return;
    setUpdateRecoveryPending('recheck');
    try {
      const next = await window.hostDesktop.checkForUpdates();
      setUpdateState(next);
      if (next.status === 'available' || next.status === 'downloaded') {
        setDismissedNoticeAt(updateState?.reconciledNotice?.observedAt ?? null);
        showToast(
          next.available ? `发现可用版本 v${next.available.version}` : '已获取最新版本信息',
          'success',
        );
      } else if (next.status === 'up_to_date') {
        setDismissedNoticeAt(updateState?.reconciledNotice?.observedAt ?? null);
        showToast(`当前已是最新版本（v${next.currentVersion}）`, 'success');
      } else if (next.status === 'error') {
        showToast(next.errorMessage ?? '检查更新失败，请稍后重试', 'danger');
      }
    } catch (err) {
      showToast(formatUserVisibleError(err, '检查更新失败'), 'danger');
    } finally {
      setUpdateRecoveryPending(null);
    }
  };

  const failureCode = installError ?? installation?.installFailureCode;
  const installRecovery =
    failureCode && busyAction !== 'install' && installation?.state !== 'configuring' ? (
      <HostInstallRecovery
        key={failureCode}
        code={failureCode}
        version={updateState?.currentVersion}
        expanded={Boolean(installError)}
      />
    ) : null;
  const selectedPeer =
    peers.find((p) => p.id === selectedPeerId || p.target.hostId === selectedPeerId) ?? null;
  const { localPeers, overviewGroups, discoveryGroups } = useMemo(
    () => buildComputerLists(peers, discovery.candidates),
    [peers, discovery.candidates],
  );
  const savedPeers = peers.filter((p) => p.discoveryStatus === 'saved' && !p.isLocalMachine);
  const currentNetworkMode = networkSnapshot?.config.networkMode ?? 'direct';
  const modeBadgeLabel =
    currentNetworkMode === 'relay'
      ? '纯中继模式'
      : currentNetworkMode === 'hybrid'
        ? '混合模式（直连 + 中继）'
        : '局域网直连模式';

  useEffect(() => {
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
    setContentScrolled(false);
  }, [tab]);

  const pageHeader = (() => {
    switch (tab) {
      case 'overview':
        return {
          title: '总览',
          subtitle:
            currentNetworkMode === 'relay'
              ? '管理本机 Host 与中继隔离房间内电脑上的 Codex、Antigravity 连接。'
              : currentNetworkMode === 'hybrid'
                ? '管理局域网和中继房间中的电脑。EasyWork 使用局域网直连。'
                : '管理本机和局域网电脑上的 Codex、Antigravity 与 EasyWork 连接。',
          actions: (
            <>
              {discovery.scanning ? (
                <button type="button" className="btn" onClick={() => void handleStopScan()}>
                  停止扫描
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleStartScan()}
                >
                  {currentNetworkMode === 'relay'
                    ? '刷新中继房间'
                    : currentNetworkMode === 'hybrid'
                      ? '扫描设备'
                      : '扫描局域网'}
                </button>
              )}
              <button type="button" className="btn" onClick={() => void refreshAll()}>
                刷新状态
              </button>
            </>
          ),
        };
      case 'service':
        return {
          title: '本机服务',
          subtitle: '独立管理本机监听与登录自启偏好、局域网/远程路线、上游运行时就绪度及脱敏诊断。',
          actions: (
            <button type="button" className="btn" onClick={() => void refreshAll()}>
              刷新状态
            </button>
          ),
        };
      case 'discovery':
        return {
          title: currentNetworkMode === 'direct' ? '局域网发现' : '跨网与局域网发现',
          subtitle:
            currentNetworkMode === 'relay'
              ? '仅从当前已配置的中继隔离房间拉取在线主机（不广播局域网 mDNS），首次配对须核对完整目标与证书指纹。'
              : currentNetworkMode === 'hybrid'
                ? '同时扫描局域网并拉取中继隔离房间在线主机，按完整目标合并路线（优先直连，中继自动兜底）。'
                : '发现局域网内的 Mac / Windows 电脑及其 Codex、Antigravity 和 EasyWork 客户端，或手动录入 HTTPS 地址核验。',
          actions: (
            <>
              <span className="pill pill-neutral">{modeBadgeLabel}</span>
              {discovery.scanning ? (
                <button type="button" className="btn" onClick={() => void handleStopScan()}>
                  停止扫描
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleStartScan()}
                >
                  {currentNetworkMode === 'relay' ? '刷新中继房间' : '开始扫描'}
                </button>
              )}
              <button type="button" className="btn" onClick={() => void refreshAll()}>
                刷新状态
              </button>
            </>
          ),
        };
      case 'schedules':
        return {
          title: '定时任务',
          subtitle:
            '统一管理本机与已配对电脑上的 Antigravity、Codex、EasyWork 后台定时任务，关窗不断、无需手动点击启动。',
          actions: null,
        };
      case 'authorization':
        return {
          title: '授权管理',
          subtitle:
            '生成与管理本机的永久 / 临时授权码、控制访问范围与到期时间，以及管理本机出入站设备授权。',
          actions: (
            <>
              <button type="button" className="btn" onClick={() => void refreshAll()}>
                刷新状态
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="open-create-grant-btn"
                disabled={!grants.supported}
                onClick={openGrantModal}
              >
                + 生成授权码
              </button>
            </>
          ),
        };
      case 'settings':
        return {
          title: '设置',
          subtitle:
            '管理全局协作偏好与各目标 Agent 终端的新建派单默认模型，配置自动同步给 agent-hub CLI 与定时任务。',
          actions: null,
        };
    }
  })();

  return (
    <div className={`app-shell${windowsChrome ? ' app-shell-windows' : ''}`}>
      {windowsChrome && <WindowsTitlebar />}
      <aside className="sidebar" aria-label="主导航">
        {!windowsChrome && <div className="sidebar-drag-region" />}
        <div className="sidebar-brand">
          <div className="sidebar-brand-row">
            <img
              src={agentHubBrandIcon}
              alt="Agent Hub"
              className="sidebar-brand-icon"
              width={28}
              height={28}
            />
            <div style={{ minWidth: 0 }}>
              <div className="sidebar-brand-title">Agent Hub Host</div>
              <div className="sidebar-brand-sub">桌面管理器</div>
            </div>
          </div>
        </div>

        <nav className="sidebar-nav">
          <button
            type="button"
            data-nav="overview"
            className={`nav-item ${tab === 'overview' ? 'active' : ''}`}
            onClick={() => setTab('overview')}
          >
            <span>总览</span>
            {overviewGroups.length > 0 && (
              <span className="nav-badge">{overviewGroups.length}</span>
            )}
          </button>
          <button
            type="button"
            data-nav="service"
            className={`nav-item ${tab === 'service' ? 'active' : ''}`}
            onClick={() => setTab('service')}
          >
            <span>本机服务</span>
          </button>
          <button
            type="button"
            data-nav="discovery"
            className={`nav-item ${tab === 'discovery' ? 'active' : ''}`}
            onClick={() => setTab('discovery')}
          >
            <span>
              {networkSnapshot?.config.networkMode &&
              networkSnapshot.config.networkMode !== 'direct'
                ? '设备发现'
                : '局域网发现'}
            </span>
            {discoveryGroups.length > 0 && (
              <span className="nav-badge">{discoveryGroups.length}</span>
            )}
          </button>
          <button
            type="button"
            data-nav="schedules"
            className={`nav-item ${tab === 'schedules' ? 'active' : ''}`}
            onClick={() => setTab('schedules')}
          >
            <span>定时任务</span>
            {scheduledTaskCount > 0 && <span className="nav-badge">{scheduledTaskCount}</span>}
          </button>
          <button
            type="button"
            data-nav="authorization"
            className={`nav-item ${tab === 'authorization' ? 'active' : ''}`}
            onClick={() => setTab('authorization')}
          >
            <span>授权管理</span>
            {inbound.bindings.filter((b) => !b.revoked).length > 0 && (
              <span className="nav-badge">{inbound.bindings.filter((b) => !b.revoked).length}</span>
            )}
          </button>
          <button
            type="button"
            data-nav="settings"
            className={`nav-item ${tab === 'settings' ? 'active' : ''}`}
            onClick={() => setTab('settings')}
          >
            <span>设置</span>
          </button>
        </nav>

        <div className="sidebar-footer">
          <SidebarUpdateControl
            updateState={updateState}
            focusUpdateRequest={focusUpdateRequest}
            showDownloadProgress={!windowsChrome}
            installPending={installUpdatePending}
            onCancelUpdate={() => void handleCancelUpdate()}
            onInstallUpdate={() => void handleInstallUpdate()}
            onOpenManualUrl={(url) => void handleOpenReleaseUrl(url)}
          />
          <div className="sidebar-divider" />
          <div className="sidebar-status-row">
            <span
              className={`dot ${
                !installation
                  ? 'dot-warn'
                  : installation.running
                    ? 'dot-success'
                    : installation.state === 'needs_attention'
                      ? 'dot-danger'
                      : 'dot-neutral'
              }`}
            />
            <span>
              {!installation
                ? '读取中'
                : installation.running
                  ? '监听中'
                  : installation.installed
                    ? '已停止'
                    : '未安装'}
            </span>
          </div>
          <div className="sidebar-status-meta">
            {installation?.hostName ?? '本机 Host'}
            {installation?.installed ? ` · :${installation.httpPort}` : ''}
            <br />
            关闭窗口保持后台运行
          </div>
        </div>
      </aside>

      <main className="main-area">
        {windowsChrome ? (
          <h1 className="sr-only">{pageHeader.title}</h1>
        ) : (
          <header className="page-header main-header" data-testid="main-header">
            <div className="main-header-copy">
              <h1 className="page-title">{pageHeader.title}</h1>
            </div>
            <div className="header-actions">{pageHeader.actions}</div>
          </header>
        )}

        <EarlyStartupUpdatePrompt
          updateState={updateState}
          dismissedVersion={dismissedEarlyUpdateVersion}
          installPending={installUpdatePending}
          hasActiveReconciledNotice={Boolean(
            updateState?.reconciledNotice &&
            dismissedNoticeAt !== updateState.reconciledNotice.observedAt,
          )}
          onDownloadAndInstall={handleEarlyDownloadAndInstall}
          onInstallUpdate={handleInstallUpdate}
          onCancelUpdate={handleCancelUpdate}
          onOpenManualUrl={handleOpenReleaseUrl}
          onDismissVersion={setDismissedEarlyUpdateVersion}
        />

        <div
          className={`main-surface${contentScrolled ? ' is-scrolled' : ''}${tab === 'schedules' ? ' main-surface-fullbleed' : ''}`}
        >
          {tab === 'schedules' ? (
            <ScheduledTasksPage onToast={showToast} onTaskCountChange={setScheduledTaskCount} />
          ) : (
            <div
              ref={contentScrollRef}
              className="content-scroll"
              onScroll={(event) => {
                const scrolled = event.currentTarget.scrollTop > 2;
                setContentScrolled((prev) => (prev === scrolled ? prev : scrolled));
              }}
            >
              {windowsChrome && pageHeader.actions ? (
                <div className="page-intro-bar" data-testid="windows-page-intro-bar">
                  <p className="page-intro">{pageHeader.subtitle}</p>
                  <div className="header-actions">{pageHeader.actions}</div>
                </div>
              ) : (
                <p className="page-intro">{pageHeader.subtitle}</p>
              )}
              {updateState?.reconciledNotice &&
                dismissedNoticeAt !== updateState.reconciledNotice.observedAt &&
                (() => {
                  const notice = updateState.reconciledNotice;
                  const isSucceeded = notice.outcome === 'succeeded';
                  const effectiveKind = isSucceeded
                    ? null
                    : (notice.recoveryKind ??
                      (notice.outcome === 'failed' ? 'retry-update' : 'interrupted-recovery'));
                  const title = isSucceeded
                    ? `桌面管理器已升级（v${notice.fromVersion} → v${notice.targetVersion}）`
                    : effectiveKind === 'cleanup-pending'
                      ? `新版本 v${notice.targetVersion} 已启动，待完成收尾清理`
                      : effectiveKind === 'metadata-invalid'
                        ? '更新记录异常，需要重置'
                        : effectiveKind === 'interrupted-recovery'
                          ? '上次更新需要恢复'
                          : '上次更新未能完成';
                  const description = isSucceeded
                    ? failureCode
                      ? '本机 Host 安装未完成，请在本机 Host 卡片中重试安装。'
                      : notice.message
                    : notice.reasonCode?.startsWith('WIN_')
                      ? notice.message
                      : effectiveKind === 'cleanup-pending'
                        ? '旧版本备份或暂存文件清理未完成，清理完成前暂无法继续后续更新。点击右侧「立即清理」即可自动处理。'
                        : effectiveKind === 'metadata-invalid'
                          ? `检测到更新记录损坏或路径校验未通过${notice.reasonCode ? `（${notice.reasonCode}）` : ''}，为保护本机文件未自动删除旧备份。点击右侧「重置更新记录」归档异常记录即可恢复正常更新。`
                          : effectiveKind === 'interrupted-recovery'
                            ? `上次从 v${notice.fromVersion} 更新至 v${notice.targetVersion} 中断或未完成终态确认，已保留原版本备份与状态。点击右侧「一键修复」自动核对并恢复。`
                            : `上次从 v${notice.fromVersion} 更新至 v${notice.targetVersion} 未完成，当前仍稳定运行 v${updateState.currentVersion}。点击右侧「重新检查更新」重试，或前往发布页手动安装。`;
                  const manualUrl =
                    updateState.available?.releasePageUrl ??
                    updateState.releasePageUrl ??
                    updateState.manualFallbackUrl;
                  const showResetAction =
                    effectiveKind === 'metadata-invalid' ||
                    Boolean(updateRecoveryFeedback?.canResetRecord);
                  const showOpenDirAction =
                    showResetAction || Boolean(updateRecoveryFeedback?.failed);
                  const showCopyPromptAction =
                    showResetAction ||
                    effectiveKind === 'retry-update' ||
                    Boolean(updateRecoveryFeedback?.failed);

                  return (
                    <div
                      data-banner="reconciled-notice"
                      className={`banner ${isSucceeded ? 'banner-success' : 'banner-warn'}`}
                    >
                      <div style={{ minWidth: 0 }}>
                        <strong>{title}</strong>
                        <div>{description}</div>
                        {updateRecoveryFeedback?.failed && (
                          <div style={{ marginTop: 4, fontWeight: 500 }}>
                            {updateRecoveryFeedback.message}
                          </div>
                        )}
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          gap: 6,
                          flexShrink: 0,
                          flexWrap: 'wrap',
                          alignItems: 'center',
                        }}
                      >
                        {!isSucceeded && effectiveKind === 'cleanup-pending' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            data-action="recover-update"
                            disabled={updateRecoveryPending !== null}
                            onClick={() => void handleRecoverPendingUpdate(false)}
                          >
                            {updateRecoveryPending === 'recover'
                              ? '正在清理…'
                              : updateRecoveryFeedback?.failed
                                ? '重试清理'
                                : '立即清理'}
                          </button>
                        )}
                        {!isSucceeded &&
                          effectiveKind === 'interrupted-recovery' &&
                          !showResetAction && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              data-action="recover-update"
                              disabled={updateRecoveryPending !== null}
                              onClick={() => void handleRecoverPendingUpdate(false)}
                            >
                              {updateRecoveryPending === 'recover'
                                ? '正在修复…'
                                : updateRecoveryFeedback?.failed
                                  ? '重试修复'
                                  : '一键修复'}
                            </button>
                          )}
                        {!isSucceeded && showResetAction && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            data-action="reset-update-record"
                            disabled={updateRecoveryPending !== null}
                            onClick={() => void handleRecoverPendingUpdate(true)}
                          >
                            {updateRecoveryPending === 'reset' ? '正在重置…' : '重置更新记录'}
                          </button>
                        )}
                        {!isSucceeded && effectiveKind === 'retry-update' && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              data-action="retry-check-update"
                              disabled={updateRecoveryPending !== null}
                              onClick={() => void handleRetryCheckUpdates()}
                            >
                              {updateRecoveryPending === 'recheck' ? '正在检查…' : '重新检查更新'}
                            </button>
                            {manualUrl && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                data-action="open-update-release"
                                onClick={() => void handleOpenReleaseUrl(manualUrl)}
                              >
                                前往发布页
                              </button>
                            )}
                          </>
                        )}
                        {!isSucceeded && showCopyPromptAction && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            data-action="copy-update-recovery-prompt"
                            disabled={updateRecoveryPending !== null}
                            onClick={() => void handleCopyUpdateRecoveryPrompt()}
                          >
                            {copiedRecoveryPrompt ? '已复制提示词' : '复制提示词给 Agent 处理'}
                          </button>
                        )}
                        {!isSucceeded && showOpenDirAction && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            data-action="open-update-dir"
                            disabled={updateRecoveryPending !== null}
                            onClick={() => void handleOpenUpdateDirectory()}
                          >
                            打开更新目录
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setDismissedNoticeAt(notice.observedAt)}
                        >
                          知道了
                        </button>
                      </div>
                    </div>
                  );
                })()}
              {!updateState?.reconciledNotice &&
                updateState?.status === 'error' &&
                (updateState.errorKind === 'environment' ||
                  updateState.errorKind === 'install' ||
                  updateState.errorKind === 'integrity') &&
                (() => {
                  const errKey = `${updateState.errorCode ?? 'ERR'}:${updateState.errorMessage ?? ''}`;
                  if (dismissedErrorKey === errKey) return null;
                  const manualUrl =
                    updateState.available?.releasePageUrl ??
                    updateState.releasePageUrl ??
                    updateState.manualFallbackUrl;
                  return (
                    <div data-banner="update-error-notice" className="banner banner-warn">
                      <div style={{ minWidth: 0 }}>
                        <strong>自动更新暂无法直接完成</strong>
                        <div>
                          {updateState.errorMessage ??
                            '当前环境或权限限制导致自动更新失败，可复制提示词交给 Agent 软件协助处理，或前往发布页手动安装。'}
                        </div>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          gap: 6,
                          flexShrink: 0,
                          flexWrap: 'wrap',
                          alignItems: 'center',
                        }}
                      >
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          data-action="copy-update-recovery-prompt"
                          onClick={() =>
                            void handleCopyUpdateRecoveryPrompt({
                              ...(updateState.errorMessage
                                ? { lastErrorMessage: updateState.errorMessage }
                                : {}),
                              ...(updateState.errorCode
                                ? { reasonCode: updateState.errorCode }
                                : {}),
                            })
                          }
                        >
                          {copiedRecoveryPrompt ? '已复制提示词' : '复制提示词给 Agent 处理'}
                        </button>
                        {manualUrl && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            data-action="open-update-release"
                            onClick={() => void handleOpenReleaseUrl(manualUrl)}
                          >
                            前往发布页
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setDismissedErrorKey(errKey)}
                        >
                          知道了
                        </button>
                      </div>
                    </div>
                  );
                })()}
              {tab === 'overview' && (
                <OverviewPage
                  installRecovery={installRecovery}
                  installation={installation}
                  networkSnapshot={networkSnapshot}
                  initialLoading={initialLoading}
                  discovery={discovery}
                  localPeers={localPeers}
                  groups={overviewGroups}
                  companion={companion}
                  agentInstallStates={agentInstallStates}
                  verifyStatuses={verifyStatuses}
                  checkingPeerIds={checkingPeerIds}
                  busyAction={busyAction}
                  onToggleListening={(enabled) => void handleToggleListening(enabled)}
                  onSelectPeer={handleSelectPeer}
                  onPeerAction={handlePeerAction}
                  onOpenInstall={() => void handleInstallHost()}
                  onOpenCreateGrant={openGrantModal}
                  onOpenAgentInstall={handleOpenAgentInstall}
                  onOpenAgentSetup={handleOpenAgentSetup}
                  onOpenInstalledAgentApp={(id) => void handleOpenInstalledAgentApp(id)}
                  onOpenPermissionGuide={() => setShowPermissionModal(true)}
                />
              )}

              {tab === 'service' && (
                <LocalServicePage
                  installRecovery={installRecovery}
                  installation={installation}
                  networkSnapshot={networkSnapshot}
                  diagnostics={diagnostics}
                  busyAction={busyAction}
                  onToggleListening={(enabled) => void handleToggleListening(enabled)}
                  onToggleAutostart={(enabled) => void handleToggleAutostart(enabled)}
                  onUpdateNetworkMode={handleUpdateNetworkMode}
                  onOpenInstall={() => void handleInstallHost()}
                  onUninstallHost={(purgeState) => void handleUninstallHost(purgeState)}
                  onOpenEasyWork={() => void handleOpenEasyWork()}
                  onOpenAntigravity={() => handleOpenAntigravity()}
                  onOpenAgentInstall={handleOpenAgentInstall}
                  onOpenAgentSetup={handleOpenAgentSetup}
                  onOpenInstalledAgentApp={(id) => void handleOpenInstalledAgentApp(id)}
                  onExportDiagnostics={() => void handleExportDiagnostics()}
                />
              )}

              {tab === 'discovery' && (
                <DiscoveryPage
                  discovery={discovery}
                  groups={discoveryGroups}
                  peers={peers}
                  verifyStatuses={verifyStatuses}
                  checkingPeerIds={checkingPeerIds}
                  onStartScan={() => void handleStartScan()}
                  onProbeManual={handleProbeManual}
                  onSelectPeer={handleSelectPeer}
                  onPeerAction={handlePeerAction}
                  onOpenPermissionGuide={() => setShowPermissionModal(true)}
                  onOpenLocalNetworkSettings={() => void handleOpenLocalNetworkSettings()}
                />
              )}

              {tab === 'authorization' && (
                <AuthorizationPage
                  inbound={inbound}
                  grants={grants}
                  savedPeers={savedPeers}
                  localPeers={localPeers}
                  verifyStatuses={verifyStatuses}
                  checkingPeerIds={checkingPeerIds}
                  onCopyGrant={window.hostDesktop.copyAccessGrant}
                  onRetrySync={retryHostSync}
                  onExtendGrant={handleExtendGrant}
                  onRevokeGrant={handleRevokeGrant}
                  onPruneGrants={handlePruneGrants}
                  onRevokeInbound={handleRevokeInbound}
                  onExtendInboundBinding={handleExtendInboundBinding}
                  onSetInboundAlias={handleSetInboundAlias}
                  onPeerAction={handlePeerAction}
                  onDisconnectPeer={(peerId) => void handleDisconnectPeer(peerId)}
                  onForgetPeer={(peerId) => void handleForgetPeer(peerId)}
                  onSelectPeer={handleSelectPeer}
                />
              )}

              {tab === 'settings' && <SettingsPage onToast={showToast} />}
            </div>
          )}
        </div>

        {toast && (
          <div className="app-toast" role="status" aria-live="polite">
            <span
              className={`pill ${
                toast.tone === 'danger'
                  ? 'pill-danger'
                  : toast.tone === 'neutral'
                    ? 'pill-neutral'
                    : 'pill-success'
              }`}
            >
              {toast.text}
            </span>
          </div>
        )}
      </main>

      {selectedPeer && (
        <HostDetailDrawer
          peer={selectedPeer}
          focusAgent={selectedPeerFocus}
          otherAgentConnected={(() => {
            const group = overviewGroups.find((g) => g.some((p) => p.id === selectedPeer.id)) ??
              discoveryGroups.find((g) => g.some((p) => p.id === selectedPeer.id)) ?? [
                selectedPeer,
              ];
            return group.some((other) => {
              if (other.id === selectedPeer.id) {
                return isPeerAgentLiveConnected(other, 'antigravity');
              }
              return (
                isPeerAgentLiveConnected(
                  other,
                  other.agentId === 'easywork' ? 'easywork' : 'codex',
                ) || isPeerAgentLiveConnected(other, 'antigravity')
              );
            });
          })()}
          checking={checkingPeerIds.has(selectedPeer.id)}
          verifyStatus={
            verifyStatuses[
              `${selectedPeer.id}:${
                selectedPeerFocus === 'antigravity'
                  ? 'antigravity'
                  : selectedPeer.agentId === 'easywork'
                    ? 'easywork'
                    : 'codex'
              }`
            ]
          }
          onClose={() => setSelectedPeerId(null)}
          onPeerAction={handlePeerAction}
          onDisconnect={(peerId) => void handleDisconnectPeer(peerId)}
          onForget={(peerId) => void handleForgetPeer(peerId)}
        />
      )}

      {pairingPeer && (
        <PairingModal
          peer={pairingPeer}
          localHostId={installation?.hostId ?? null}
          localReciprocalReady={Boolean(
            installation?.running &&
            installation?.localAdminAvailable &&
            grants.reciprocalSupported,
          )}
          onClose={() => setPairingPeer(null)}
          onSubmit={handlePairSubmit}
        />
      )}

      {showCreateGrantModal && (
        <CreateGrantModal
          installation={installation}
          reciprocalSupported={grants.reciprocalSupported === true && !grants.stale}
          syncNotice={grants.syncNotice}
          onRetrySync={grants.canRetrySync ? retryHostSync : undefined}
          onClose={() => setShowCreateGrantModal(false)}
          onCreate={handleCreateGrant}
          onCopy={handleCopyText}
        />
      )}

      {showPermissionModal && (
        <LocalNetworkPermissionModal
          scanning={discovery.scanning}
          onOpenSystemSettings={() => void handleOpenLocalNetworkSettings()}
          onRescan={() => void handleStartScan()}
          onOpenManualDiscovery={() => setTab('discovery')}
          onClose={() => setShowPermissionModal(false)}
        />
      )}

      {installModalAgent && agentInstallStates?.[installModalAgent] && (
        <AgentInstallModal
          agentId={installModalAgent}
          state={agentInstallStates[installModalAgent]}
          onResolve={(id) => void handleResolveAgentInstaller(id)}
          onStartInstall={(id) => void handleStartAgentInstall(id)}
          onCancelInstall={(id) => void handleCancelAgentInstall(id)}
          onOpenInstallerFile={(id) => void handleOpenAgentInstallerFile(id)}
          onOpenOfficialPage={(id) => void handleOpenAgentOfficialPage(id)}
          onRefreshInstallation={() => void refreshAll()}
          onProceedToSetup={(id) => handleOpenAgentSetup(id)}
          onClose={() => setInstallModalAgent(null)}
        />
      )}

      {setupModalAgent && (
        <AgentSetupModal
          agentId={setupModalAgent}
          onCopyPrompt={async (text) => {
            await handleCopyText(text);
            showToast('已复制配置提示词，请粘贴发送到对应客户端');
          }}
          onOpenInstalledAgentApp={(id) => handleOpenInstalledAgentApp(id)}
          onOpenAgentInstall={handleOpenAgentInstall}
          onSyncCompanion={() => handleSyncCompanion()}
          onOpenInstallHost={() => void handleInstallHost()}
          onRefreshAll={() => refreshAll()}
          onClose={() => setSetupModalAgent(null)}
        />
      )}
    </div>
  );
}
