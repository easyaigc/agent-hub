import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type {
  EnqueueFileTransferSkippedDto,
  FileTransferSnapshotDto,
  OutgoingFileTransferItemDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { NoticeDialog } from './NoticeDialog.js';
import { SidebarIcon } from './SidebarIcon.js';

interface FileTransferToolProps {
  peers: readonly PeerComputerDto[];
  snapshot: FileTransferSnapshotDto | null;
  pinned?: boolean;
  onTogglePin?: () => void;
  onSnapshotChange: (next: FileTransferSnapshotDto) => void;
  onBackToToolbox: () => void;
  onOpenSettings: () => void;
  onOpenDiscovery: () => void;
  onCopyText: (text: string) => Promise<void>;
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ts).toLocaleString();
}

function peerTransportTag(peer: PeerComputerDto): string {
  if (peer.connectionStatus !== 'connected') return '离线';
  const activeRoute = peer.routes.find((r) => r.active);
  if (activeRoute?.kind === 'lan') return '局域网直连';
  if (activeRoute?.kind === 'tailscale') return 'Tailscale';
  if (peer.relayRoute?.active) return '中继通道';
  return '在线';
}

function statusMeta(item: OutgoingFileTransferItemDto): {
  label: string;
  tone: 'active' | 'success' | 'warn' | 'neutral';
} {
  switch (item.status) {
    case 'queued':
      return { label: '排队中', tone: 'active' };
    case 'hashing':
      return { label: '校验准备中', tone: 'active' };
    case 'preparing':
      return { label: '连接接收端', tone: 'active' };
    case 'uploading':
      return {
        label:
          item.protocol === 'legacy-file-transfer-v1'
            ? '上传中（旧版 Host 整文件直传）'
            : `上传中 ${item.progress}%`,
        tone: 'active',
      };
    case 'verifying':
      return { label: '远端校验发布中', tone: 'active' };
    case 'completed':
      return { label: '已送达', tone: 'success' };
    case 'interrupted':
    case 'outcome-unknown':
      return { label: '已中断（可续传）', tone: 'warn' };
    case 'failed':
      return { label: '发送失败', tone: 'warn' };
    case 'cancelled':
      return { label: '已取消', tone: 'neutral' };
  }
}

export function FileTransferTool({
  peers,
  snapshot,
  pinned = false,
  onTogglePin,
  onSnapshotChange,
  onBackToToolbox,
  onOpenSettings,
  onOpenDiscovery,
  onCopyText,
  onToast,
}: FileTransferToolProps) {
  const isMac = window.hostDesktop.platform === 'darwin';
  const pasteShortcutLabel = isMac ? '⌘V' : 'Ctrl+V';
  const revealButtonLabel = isMac ? '在访达中显示' : '在文件夹中显示';

  const { transferablePeers, authorizedHostCount } = useMemo(() => {
    const authorizedHostIds = new Set<string>();
    const onlineByHostId = new Map<string, PeerComputerDto>();
    for (const p of peers) {
      if (p.isLocalMachine) continue;
      if (p.agentId !== 'codex') continue;
      if (p.authorizationStatus !== 'authorized') continue;
      authorizedHostIds.add(p.target.hostId);
      if (p.connectionStatus !== 'connected') continue;
      if (!onlineByHostId.has(p.target.hostId)) {
        onlineByHostId.set(p.target.hostId, p);
      }
    }
    const onlinePeers = [...onlineByHostId.values()].sort((a, b) =>
      (a.alias || a.name).localeCompare(b.alias || b.name),
    );
    return {
      transferablePeers: onlinePeers,
      authorizedHostCount: authorizedHostIds.size,
    };
  }, [peers]);

  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<'sent' | 'received'>('sent');
  const [dragOverZone, setDragOverZone] = useState(false);
  const [dragOverPeerId, setDragOverPeerId] = useState<string | null>(null);
  const [pasteFlash, setPasteFlash] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<{
    title: string;
    message?: string;
    skipped?: readonly EnqueueFileTransferSkippedDto[];
  } | null>(null);
  const pasteLockRef = useRef(false);

  // Pick smart default target: last used online -> first online
  useEffect(() => {
    if (transferablePeers.length === 0) {
      if (selectedPeerId !== null) setSelectedPeerId(null);
      return;
    }
    if (selectedPeerId && transferablePeers.some((p) => p.id === selectedPeerId)) {
      return;
    }
    const lastId = snapshot?.lastPeerId;
    const lastOnline = lastId ? transferablePeers.find((p) => p.id === lastId) : undefined;
    const chosen = lastOnline ?? transferablePeers[0]!;
    setSelectedPeerId(chosen.id);
  }, [transferablePeers, selectedPeerId, snapshot?.lastPeerId]);

  const selectedPeer =
    transferablePeers.find((p) => p.id === selectedPeerId) ?? transferablePeers[0] ?? null;

  const refreshSnapshot = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true);
      try {
        const next = await window.hostDesktop.getFileTransferSnapshot();
        onSnapshotChange(next);
      } catch (err) {
        if (!silent) {
          onToast(formatUserVisibleError(err, '刷新文件互传状态失败'), 'danger');
        }
      } finally {
        if (!silent) setRefreshing(false);
      }
    },
    [onSnapshotChange, onToast],
  );

  useEffect(() => {
    void refreshSnapshot(true);
  }, [refreshSnapshot]);

  const handleSendPaths = useCallback(
    async (peer: PeerComputerDto | null, filePaths: readonly string[], sourceLabel: string) => {
      if (!peer) {
        setNotice(
          authorizedHostCount > 0
            ? {
                title: '当前暂无在线目标电脑',
                message: '已配对的电脑当前均离线，请确认目标电脑已开启监听后再发送。',
              }
            : {
                title: '尚未配对目标电脑',
                message: '请先在「局域网发现」中配对其他电脑，再拖入或粘贴文件发送。',
              },
        );
        return;
      }
      if (filePaths.length === 0) return;
      try {
        const res = await window.hostDesktop.enqueueFileTransfers({
          peerId: peer.id,
          filePaths,
        });
        onSnapshotChange(res.snapshot);
        setSelectedPeerId(peer.id);
        if (res.enqueuedCount > 0) {
          setSubTab('sent');
          onToast(
            `已通过${sourceLabel}向「${peer.alias || peer.name}」发送 ${res.enqueuedCount} 个文件`,
            'neutral',
          );
        }
        if (res.skipped.length > 0) {
          setNotice({
            title:
              res.enqueuedCount > 0 ? '部分项目已跳过，其余文件正在发送' : '所选项目暂时无法发送',
            skipped: res.skipped,
          });
        }
      } catch (err) {
        setNotice({
          title: '无法开始发送',
          message: formatUserVisibleError(err, '启动文件传输失败，请检查目标电脑连接后重试。'),
        });
      }
    },
    [authorizedHostCount, onSnapshotChange, onToast],
  );

  const handlePasteFromClipboard = useCallback(
    async (peerOverride?: PeerComputerDto | null) => {
      if (pasteLockRef.current) return;
      const target = peerOverride ?? selectedPeer;
      if (!target) {
        setNotice(
          authorizedHostCount > 0
            ? {
                title: '当前暂无在线目标电脑',
                message: '已配对的电脑当前均离线，请确认目标电脑已开启监听后再粘贴发送。',
              }
            : {
                title: '尚未配对目标电脑',
                message: '请先在「局域网发现」中配对其他电脑，再粘贴文件发送。',
              },
        );
        return;
      }
      pasteLockRef.current = true;
      try {
        const res = await window.hostDesktop.enqueueClipboardFileTransfers({ peerId: target.id });
        onSnapshotChange(res.snapshot);
        if (res.clipboardEmpty) {
          onToast('剪贴板中没有可发送的文件或图片', 'neutral');
          return;
        }
        if (res.enqueuedCount > 0) {
          setSubTab('sent');
          setPasteFlash(true);
          setTimeout(() => setPasteFlash(false), 420);
          onToast(
            `已粘贴${res.sourceLabel || '剪贴板内容'}，正在发送 ${res.enqueuedCount} 个文件至「${target.alias || target.name}」`,
            'neutral',
          );
        }
        if (res.skipped.length > 0) {
          setNotice({
            title:
              res.enqueuedCount > 0
                ? '部分剪贴板项目已跳过，其余文件正在发送'
                : '剪贴板中的项目暂时无法发送',
            skipped: res.skipped,
          });
        }
      } catch (err) {
        setNotice({
          title: '粘贴发送失败',
          message: formatUserVisibleError(err, '读取剪贴板或发送文件失败'),
        });
      } finally {
        pasteLockRef.current = false;
      }
    },
    [authorizedHostCount, selectedPeer, onSnapshotChange, onToast],
  );

  // Global Cmd+V / Ctrl+V paste shortcut while File Transfer tool is open
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'v') return;
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        (document.activeElement as HTMLElement | null)?.isContentEditable
      ) {
        return;
      }
      if (notice) return;
      event.preventDefault();
      void handlePasteFromClipboard();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMac, handlePasteFromClipboard, notice]);

  const extractDroppedPaths = (event: DragEvent): string[] => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    const paths: string[] = [];
    for (const file of files) {
      try {
        const p = window.hostDesktop.getPathForDroppedFile(file);
        if (p && p.trim()) paths.push(p.trim());
      } catch {
        /* Ignore items without local file path. */
      }
    }
    return paths;
  };

  const handleDropOnZone = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOverZone(false);
    const paths = extractDroppedPaths(event);
    if (paths.length === 0) {
      onToast('未检测到本地文件，请从文件管理器直接拖入文件', 'neutral');
      return;
    }
    void handleSendPaths(selectedPeer, paths, '拖入');
  };

  const handleDropOnPeer = (event: DragEvent, peer: PeerComputerDto) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOverPeerId(null);
    const paths = extractDroppedPaths(event);
    if (paths.length === 0) return;
    void handleSendPaths(peer, paths, '拖入');
  };

  const handlePickFiles = async () => {
    if (!selectedPeer) {
      setNotice(
        authorizedHostCount > 0
          ? {
              title: '当前暂无在线目标电脑',
              message: '已配对的电脑当前均离线，请确认目标电脑已开启监听后再选择文件发送。',
            }
          : {
              title: '尚未配对目标电脑',
              message: '请先在「局域网发现」中配对其他电脑后再选择文件发送。',
            },
      );
      return;
    }
    try {
      const picked = await window.hostDesktop.pickLocalFilesForTransfer();
      if (!picked.canceled && picked.filePaths.length > 0) {
        await handleSendPaths(selectedPeer, picked.filePaths, '选择文件');
      }
    } catch (err) {
      onToast(formatUserVisibleError(err, '打开文件选择器失败'), 'danger');
    }
  };

  const handleResume = async (item: OutgoingFileTransferItemDto) => {
    try {
      const next = await window.hostDesktop.resumeFileTransfer({
        operationId: item.operationId,
        peerId: item.peerId,
      });
      onSnapshotChange(next);
      onToast(`正在继续发送「${item.name}」`, 'neutral');
    } catch (err) {
      onToast(formatUserVisibleError(err, '继续传输失败'), 'danger');
    }
  };

  const handleCancel = async (item: OutgoingFileTransferItemDto) => {
    try {
      const next = await window.hostDesktop.cancelFileTransfer({
        operationId: item.operationId,
        peerId: item.peerId,
      });
      onSnapshotChange(next);
      onToast(`已取消「${item.name}」`, 'neutral');
    } catch (err) {
      onToast(formatUserVisibleError(err, '取消传输失败'), 'danger');
    }
  };

  const handleDismiss = async (item: OutgoingFileTransferItemDto) => {
    try {
      const next = await window.hostDesktop.dismissFileTransferRecord(item.operationId);
      onSnapshotChange(next);
    } catch (err) {
      onToast(formatUserVisibleError(err, '移除记录失败'), 'danger');
    }
  };

  const handleOpenPath = async (targetPath: string, revealInFolder = false) => {
    try {
      const res = await window.hostDesktop.openLocalTransferPath({ targetPath, revealInFolder });
      if (!res.opened && res.message) {
        onToast(res.message, 'neutral');
      }
    } catch (err) {
      onToast(formatUserVisibleError(err, '无法打开路径'), 'danger');
    }
  };

  const outgoing = snapshot?.outgoing ?? [];
  const received = snapshot?.received ?? [];
  const saveDir = snapshot?.settings.effectiveDirectory ?? '';

  return (
    <div className="file-transfer-page" data-page="file-transfer">
      <div className="ft-breadcrumb-bar ft-single-line-bar">
        <div className="ft-breadcrumb ft-single-line-left">
          <button
            type="button"
            className="btn btn-sm"
            data-action="back-to-toolbox"
            onClick={onBackToToolbox}
          >
            ← 工具箱
          </button>
          <span
            className="ft-header-desc"
            title="选择已配对电脑，拖入或复制粘贴文件与截图直接发送，并查看本机收到的文件。"
          >
            选择已配对电脑，拖入或复制粘贴文件与截图直接发送，并查看本机收到的文件。
          </span>
        </div>
        <div className="ft-top-actions ft-single-line-actions">
          {onTogglePin && (
            <button
              type="button"
              className={`btn btn-sm${pinned ? ' btn-primary' : ''}`}
              data-action="toggle-pin-file-transfer"
              aria-pressed={pinned}
              onClick={onTogglePin}
            >
              {pinned ? '已固定到首页' : '固定到首页'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            disabled={refreshing}
            onClick={() => void refreshSnapshot(false)}
          >
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>

      {/* Send Card */}
      <div className="card ft-send-card">
        <div className="ft-peer-row">
          {transferablePeers.length === 0 ? (
            <div className="ft-peer-empty">
              <span>
                {authorizedHostCount > 0
                  ? '当前暂无在线电脑，请确认已配对电脑在线并开启监听'
                  : '暂无已配对的可接收电脑'}
              </span>
              <button type="button" className="btn btn-sm btn-primary" onClick={onOpenDiscovery}>
                {authorizedHostCount > 0 ? '查看设备状态' : '去发现并配对'}
              </button>
            </div>
          ) : (
            <div className="ft-peer-pills" role="radiogroup" aria-label="选择接收文件的目标电脑">
              {transferablePeers.map((peer) => {
                const isSelected = selectedPeer?.id === peer.id;
                const label = peer.alias || peer.name;
                return (
                  <button
                    key={peer.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    data-peer-target={peer.id}
                    className={`ft-peer-pill${isSelected ? ' is-selected' : ''}${
                      dragOverPeerId === peer.id ? ' is-drag-over' : ''
                    }`}
                    onClick={() => setSelectedPeerId(peer.id)}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOverPeerId(peer.id);
                    }}
                    onDragLeave={() =>
                      setDragOverPeerId((prev) => (prev === peer.id ? null : prev))
                    }
                    onDrop={(e) => handleDropOnPeer(e, peer)}
                  >
                    <span className="dot dot-success" />
                    <span>{label}</span>
                    <span className="ft-peer-pill-meta">{peerTransportTag(peer)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div
          className={`ft-dropzone${dragOverZone ? ' is-drag-over' : ''}${
            pasteFlash ? ' is-paste-flash' : ''
          }${!selectedPeer ? ' is-disabled' : ''}`}
          data-testid="file-transfer-dropzone"
          tabIndex={0}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragOverZone) setDragOverZone(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragOverZone(false);
            }
          }}
          onDrop={handleDropOnZone}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            void handlePickFiles();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              void handlePickFiles();
            }
          }}
        >
          <div className="ft-dropzone-icon" aria-hidden="true">
            <SidebarIcon name="fileTransfer" />
          </div>
          <div className="ft-dropzone-title">
            {selectedPeer
              ? `拖入文件，或按 ${pasteShortcutLabel} 粘贴发送至「${selectedPeer.alias || selectedPeer.name}」`
              : authorizedHostCount > 0
                ? '当前没有在线的已配对电脑，请确认对方已开启监听'
                : '请先配对一台电脑后开始互传文件'}
          </div>
          <div className="ft-dropzone-sub">
            支持多文件拖拽 · 支持复制文件或截图直接粘贴 · 分块校验与断点续传，不限单文件大小
          </div>
          <div className="ft-dropzone-actions">
            <button
              type="button"
              className="btn btn-primary"
              data-action="pick-transfer-files"
              disabled={!selectedPeer}
              onClick={() => void handlePickFiles()}
            >
              选择本地文件…
            </button>
            <button
              type="button"
              className="btn"
              data-action="paste-transfer-files"
              disabled={!selectedPeer}
              onClick={() => void handlePasteFromClipboard()}
            >
              粘贴剪贴板文件（{pasteShortcutLabel}）
            </button>
          </div>
        </div>
      </div>

      {/* History & Received Card */}
      <div className="card ft-records-card">
        <div className="ft-records-header">
          <div className="ft-subtabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'sent'}
              data-subtab="sent"
              className={`ft-subtab${subTab === 'sent' ? ' is-active' : ''}`}
              onClick={() => setSubTab('sent')}
            >
              发送记录 ({outgoing.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'received'}
              data-subtab="received"
              className={`ft-subtab${subTab === 'received' ? ' is-active' : ''}`}
              onClick={() => setSubTab('received')}
            >
              本机已接收 ({received.length})
            </button>
          </div>
          <div className="ft-dir-inline" title={saveDir || undefined}>
            <span className="ft-dir-label">本机保存至：</span>
            <code>{saveDir || '默认下载目录'}</code>
            {saveDir && (
              <button
                type="button"
                className="btn btn-sm ft-dir-action-btn"
                data-action="open-transfer-dir"
                onClick={() => void handleOpenPath(saveDir, false)}
              >
                打开
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm ft-dir-action-btn"
              data-action="open-transfer-settings"
              onClick={onOpenSettings}
            >
              设置
            </button>
          </div>
        </div>

        {subTab === 'sent' ? (
          outgoing.length === 0 ? (
            <div className="empty-state">
              暂无发送记录。将本地文件拖入上方区域，或复制文件/截图后按 {pasteShortcutLabel}{' '}
              即可直接发送。
            </div>
          ) : (
            <div className="ft-list" data-testid="file-transfer-sent-list">
              {outgoing.map((item) => {
                const meta = statusMeta(item);
                const isActive =
                  item.status === 'queued' ||
                  item.status === 'hashing' ||
                  item.status === 'preparing' ||
                  item.status === 'uploading' ||
                  item.status === 'verifying';
                return (
                  <div
                    key={item.operationId}
                    className="ft-row"
                    data-transfer-id={item.operationId}
                  >
                    <div className="ft-row-main">
                      <div className="ft-row-top">
                        <span
                          className={`dot dot-${meta.tone === 'active' ? 'warn' : meta.tone}`}
                        />
                        <span className="ft-row-name" title={item.name}>
                          {item.name}
                        </span>
                        <span className="ft-row-meta">{formatBytes(item.sizeBytes)}</span>
                        <span className="ft-row-arrow">→</span>
                        <span className="ft-row-peer">{item.peerName}</span>
                        {item.transportLabel && (
                          <span className="pill pill-neutral">{item.transportLabel}</span>
                        )}
                        <span className="ft-row-time">{formatRelativeTime(item.updatedAt)}</span>
                      </div>

                      {isActive && (
                        <div className="ft-progress-block">
                          <div className="progress-track">
                            <div
                              className="progress-fill"
                              style={{
                                width: `${
                                  item.status === 'queued' || item.status === 'hashing'
                                    ? 4
                                    : Math.max(4, item.progress)
                                }%`,
                              }}
                            />
                          </div>
                          <div className="ft-progress-caption">
                            <span>
                              {meta.label}
                              {item.status === 'uploading' &&
                              item.protocol === 'resumable-upload-v1'
                                ? ` · ${formatBytes(item.sentBytes)} / ${formatBytes(item.sizeBytes)}`
                                : ''}
                            </span>
                            {item.bytesPerSecond > 0 && (
                              <span className="ft-speed">{formatBytes(item.bytesPerSecond)}/s</span>
                            )}
                          </div>
                        </div>
                      )}

                      {item.status === 'completed' && item.destinationPath && (
                        <div className="ft-row-detail" title={item.destinationPath}>
                          已送达 <code>{item.destinationPath}</code>
                        </div>
                      )}

                      {!isActive && item.status !== 'completed' && (
                        <div className={`ft-row-detail${meta.tone === 'warn' ? ' is-warn' : ''}`}>
                          {item.error || meta.label}
                          {item.canResume && item.sentBytes > 0
                            ? `（已传 ${formatBytes(item.sentBytes)}，保留断点）`
                            : ''}
                        </div>
                      )}
                    </div>

                    <div className="ft-row-actions">
                      {isActive ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleCancel(item)}
                        >
                          取消
                        </button>
                      ) : item.status === 'completed' ? (
                        <>
                          {item.destinationPath && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                void onCopyText(item.destinationPath!).then(() =>
                                  onToast('已复制对方保存路径'),
                                );
                              }}
                            >
                              复制路径
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleDismiss(item)}
                          >
                            移除
                          </button>
                        </>
                      ) : (
                        <>
                          {item.canResume && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={() => void handleResume(item)}
                            >
                              继续传输
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleDismiss(item)}
                          >
                            移除
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : !snapshot?.receivedSupported ? (
          <div className="empty-state">
            {snapshot?.settings.hostRunning
              ? '当前运行中的本机 Host 版本暂未开放已接收文件列表，升级本机 Host 后即可查看。'
              : '本机 Host 当前未运行，启动监听后可查看已接收的文件记录。'}
          </div>
        ) : received.length === 0 ? (
          <div className="empty-state">
            本机暂未收到其他电脑或手机发来的文件。收到的文件会自动保存到 {saveDir || '默认下载目录'}
            。
          </div>
        ) : (
          <div className="ft-list" data-testid="file-transfer-received-list">
            {received.map((item) => (
              <div key={item.id} className="ft-row" data-received-id={item.id}>
                <div className="ft-row-main">
                  <div className="ft-row-top">
                    <span className={`dot ${item.fileExists ? 'dot-success' : 'dot-neutral'}`} />
                    <span className="ft-row-name" title={item.name}>
                      {item.name}
                    </span>
                    <span className="ft-row-meta">{formatBytes(item.sizeBytes)}</span>
                    <span className="pill pill-neutral">
                      {item.sourceAgent === 'antigravity' ? 'Antigravity 通道' : 'Host 通道'}
                    </span>
                    {!item.fileExists && <span className="pill pill-warn">文件已移走或删除</span>}
                    <span className="ft-row-time">{formatRelativeTime(item.createdAt)}</span>
                  </div>
                  <div className="ft-row-detail" title={item.destinationPath}>
                    保存于 <code>{item.destinationPath}</code>
                  </div>
                </div>
                <div className="ft-row-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!item.fileExists}
                    onClick={() => void handleOpenPath(item.destinationPath, true)}
                  >
                    {revealButtonLabel}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void onCopyText(item.destinationPath).then(() =>
                        onToast('已复制本机文件路径'),
                      );
                    }}
                  >
                    复制路径
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {notice && (
        <NoticeDialog
          title={notice.title}
          onDismiss={() => setNotice(null)}
          testId="file-transfer-notice-dialog"
        >
          {notice.message && <p style={{ margin: '0 0 8px' }}>{notice.message}</p>}
          {notice.skipped && notice.skipped.length > 0 && (
            <ul className="ft-skipped-list">
              {notice.skipped.map((entry, idx) => (
                <li key={`${entry.name}-${idx}`}>
                  <strong>{entry.name}</strong>：{entry.reason}
                </li>
              ))}
            </ul>
          )}
        </NoticeDialog>
      )}
    </div>
  );
}
