import { useState } from 'react';
import type {
  CreateAccessGrantInputDto,
  HostAccessGrantAgent,
  HostAccessGrantCreatedDto,
  HostAccessGrantDirection,
  HostAccessGrantType,
  LocalInstallationDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { AntigravityIcon, CodexIcon } from './BrandIcons.js';

interface Props {
  installation: LocalInstallationDto | null;
  reciprocalSupported?: boolean;
  syncNotice?: string | undefined;
  onRetrySync?: (() => Promise<void>) | undefined;
  onClose: () => void;
  onCreate: (input: CreateAccessGrantInputDto) => Promise<HostAccessGrantCreatedDto>;
  onCopy: (text: string) => Promise<void>;
}

type ExpiryPreset = '30m' | '2h' | '24h' | '7d' | 'custom';
type DeviceLimitMode = 'unlimited' | 'single' | 'custom';

function toLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function presetDurationMs(preset: Exclude<ExpiryPreset, 'custom'>): number {
  switch (preset) {
    case '30m':
      return 30 * 60 * 1000;
    case '2h':
      return 2 * 60 * 60 * 1000;
    case '24h':
      return 24 * 60 * 60 * 1000;
    case '7d':
      return 7 * 24 * 60 * 60 * 1000;
  }
}

export function formatGrantDateTime(iso: string | null | undefined): string {
  if (!iso) return '永久有效';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString([], {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRemainingDuration(
  iso: string | null | undefined,
  nowMs = Date.now(),
): {
  text: string;
  soon: boolean;
  expired: boolean;
} {
  if (!iso) return { text: '永久有效', soon: false, expired: false };
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return { text: iso, soon: false, expired: false };
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return { text: '已到期', soon: false, expired: true };
  const totalMin = Math.ceil(diffMs / 60_000);
  const soon = diffMs <= 15 * 60 * 1000;
  if (totalMin < 60) return { text: `剩 ${totalMin} 分钟`, soon, expired: false };
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 48) {
    return {
      text: remMin > 0 ? `剩 ${totalHours} 小时 ${remMin} 分` : `剩 ${totalHours} 小时`,
      soon,
      expired: false,
    };
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return {
    text: remHours > 0 ? `剩 ${days} 天 ${remHours} 小时` : `剩 ${days} 天`,
    soon: false,
    expired: false,
  };
}

export function CreateGrantModal({
  installation,
  reciprocalSupported = false,
  syncNotice,
  onRetrySync,
  onClose,
  onCreate,
  onCopy,
}: Props) {
  const [grantType, setGrantType] = useState<HostAccessGrantType>('temporary');
  const [selection, setDirection] = useState<HostAccessGrantDirection>();
  const direction = selection ?? (reciprocalSupported ? 'bidirectional' : 'unidirectional');
  const [syncing, setSyncing] = useState(false);
  const [allowCodex, setAllowCodex] = useState(true);
  const [allowAntigravity, setAllowAntigravity] = useState(true);
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('24h');
  const [customExpiry, setCustomExpiry] = useState(() =>
    toLocalDateTimeInput(Date.now() + 24 * 60 * 60 * 1000),
  );
  const [deviceLimitMode, setDeviceLimitMode] = useState<DeviceLimitMode>('unlimited');
  const [customMaxDevices, setCustomMaxDevices] = useState('5');
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<HostAccessGrantCreatedDto | null>(null);
  const [revealCode, setRevealCode] = useState(true);
  const [copiedWhich, setCopiedWhich] = useState<'code' | 'bundle' | null>(null);

  const handleSelectGrantType = (nextType: HostAccessGrantType) => {
    setGrantType(nextType);
    setDeviceLimitMode(nextType === 'temporary' ? 'unlimited' : 'single');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const allowedAgents: HostAccessGrantAgent[] = [];
    if (allowCodex) allowedAgents.push('codex');
    if (allowAntigravity) allowedAgents.push('antigravity');
    if (allowedAgents.length === 0) {
      setError('请至少选择一个客户端范围（Codex 或 Antigravity）');
      return;
    }

    let accessExpiresAt: string | null = null;
    if (grantType === 'temporary') {
      if (expiryPreset === 'custom') {
        const parsedMs = Date.parse(customExpiry);
        if (!Number.isFinite(parsedMs) || parsedMs <= Date.now() + 30_000) {
          setError('自定义到期时间必须晚于当前时间');
          return;
        }
        accessExpiresAt = new Date(parsedMs).toISOString();
      } else {
        accessExpiresAt = new Date(Date.now() + presetDurationMs(expiryPreset)).toISOString();
      }
    }

    let maxClaims: number | null;
    if (deviceLimitMode === 'unlimited') {
      maxClaims = null;
    } else if (deviceLimitMode === 'single') {
      maxClaims = 1;
    } else {
      const n = Number(customMaxDevices);
      if (!Number.isInteger(n) || n < 1 || n > 128) {
        setError('设备数量上限请填写 1 ~ 128 之间的整数');
        return;
      }
      maxClaims = n;
    }

    setSubmitting(true);
    try {
      const effectiveDirection: HostAccessGrantDirection = reciprocalSupported
        ? direction
        : 'unidirectional';
      const res = await onCreate({
        grantType,
        allowedAgents,
        ...(reciprocalSupported ? { direction: effectiveDirection } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
        accessExpiresAt,
        maxClaims,
      });
      setCreated(res);
    } catch (err) {
      setError(formatUserVisibleError(err, '生成授权码失败'));
    } finally {
      setSubmitting(false);
    }
  };

  const buildShareBundle = (result: HostAccessGrantCreatedDto): string => {
    const scopeLabel = result.grant.allowedAgents
      .map((a) => (a === 'codex' ? 'Codex' : 'Antigravity'))
      .join(' + ');
    const endpoints = installation?.httpsEndpoints ?? [];
    const primaryEndpoint = endpoints[0];
    const extraEndpoints = endpoints.slice(1, 3);
    const fp = installation?.discoveryFingerprint;
    const directionLabel =
      result.grant.direction === 'bidirectional'
        ? '双向授权（配对后自动互通，权限与有效期保持一致）'
        : '单向授权（仅对方访问本机）';
    const lines = [
      `Agent Hub ${result.grant.grantType === 'temporary' ? '临时授权' : '永久授权'}`,
      `电脑：${installation?.hostName ?? '本机 Host'}`,
      ...(primaryEndpoint ? [`地址：${primaryEndpoint}`] : []),
      ...(extraEndpoints.length > 0 ? [`备用地址：${extraEndpoints.join(' / ')}`] : []),
      ...(fp ? [`指纹前 8 位：${fp.slice(0, 8).toUpperCase()}`] : []),
      `授权方向：${directionLabel}`,
      `授权范围：${scopeLabel}`,
      `有效期：${
        result.grant.grantType === 'temporary'
          ? `${formatGrantDateTime(result.grant.accessExpiresAt)} 到期`
          : '永久有效'
      }`,
      `授权码：${result.code}`,
    ];
    return lines.join('\n');
  };

  const triggerCopy = async (kind: 'code' | 'bundle') => {
    if (!created) return;
    const text = kind === 'code' ? created.code : buildShareBundle(created);
    await onCopy(text);
    setCopiedWhich(kind);
    setTimeout(() => {
      setCopiedWhich((prev) => (prev === kind ? null : prev));
    }, 2200);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ width: 520 }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="modal-scroll">
          {!created ? (
            <>
              <h2 className="modal-title">生成本机授权码</h2>
              <p className="modal-desc">
                生成独立授权码发给他人配对本机，不暴露主管理密钥；临时授权到期自动失效并即时断开连接。
              </p>

              {error && (
                <div className="banner banner-danger" style={{ marginBottom: 12 }}>
                  <div>{error}</div>
                </div>
              )}

              <form onSubmit={(e) => void handleSubmit(e)}>
                <div className="form-field">
                  <label className="form-label">授权方向</label>
                  <div className="segmented-control">
                    <button
                      type="button"
                      data-testid="grant-direction-bidirectional"
                      className={`segmented-btn ${direction === 'bidirectional' && reciprocalSupported ? 'active' : ''}`}
                      disabled={!reciprocalSupported}
                      onClick={() => setDirection('bidirectional')}
                    >
                      双向授权（默认）
                    </button>
                    <button
                      type="button"
                      data-testid="grant-direction-unidirectional"
                      className={`segmented-btn ${direction === 'unidirectional' || !reciprocalSupported ? 'active' : ''}`}
                      onClick={() => setDirection('unidirectional')}
                    >
                      单向授权
                    </button>
                  </div>
                  <div className="form-hint">
                    {!reciprocalSupported
                      ? (syncNotice ?? '当前 Host 尚未确认支持双向授权。旧版可继续生成单向授权码。')
                      : direction === 'bidirectional'
                        ? '对端电脑使用此授权码配对时将同步建立双向连接（权限与有效期保持一致）；手机端或未运行 Host 的设备会自动处理为仅单向连接。'
                        : '仅允许对方访问本机，不建立反向连接（对方无法被本机反向发消息）。'}
                    {!reciprocalSupported && onRetrySync && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={syncing || submitting}
                        onClick={async () => {
                          setSyncing(true);
                          setError('');
                          try {
                            await onRetrySync();
                          } catch {
                            setError('同步未完成，请按提示检查本机服务后重试。');
                          } finally {
                            setSyncing(false);
                          }
                        }}
                      >
                        {syncing ? '正在同步…' : '重试同步 Host'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="form-field">
                  <label className="form-label">授权类型</label>
                  <div className="segmented-control">
                    <button
                      type="button"
                      className={`segmented-btn ${grantType === 'temporary' ? 'active' : ''}`}
                      onClick={() => handleSelectGrantType('temporary')}
                    >
                      临时授权
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${grantType === 'permanent' ? 'active' : ''}`}
                      onClick={() => handleSelectGrantType('permanent')}
                    >
                      永久授权
                    </button>
                  </div>
                </div>

                <div className="form-field">
                  <label className="form-label">允许访问的客户端</label>
                  <div className="scope-picker-grid">
                    <label className={`scope-option-card ${allowCodex ? 'is-selected' : ''}`}>
                      <input
                        type="checkbox"
                        checked={allowCodex}
                        onChange={(e) => setAllowCodex(e.target.checked)}
                      />
                      <CodexIcon size={18} />
                      <span>Codex</span>
                    </label>
                    <label className={`scope-option-card ${allowAntigravity ? 'is-selected' : ''}`}>
                      <input
                        type="checkbox"
                        checked={allowAntigravity}
                        onChange={(e) => setAllowAntigravity(e.target.checked)}
                      />
                      <AntigravityIcon size={18} />
                      <span>Antigravity</span>
                    </label>
                  </div>
                </div>

                {grantType === 'temporary' && (
                  <div className="form-field">
                    <label className="form-label">有效期（到期后自动禁止访问）</label>
                    <div className="preset-pill-row">
                      {(
                        [
                          ['30m', '30 分钟'],
                          ['2h', '2 小时'],
                          ['24h', '24 小时'],
                          ['7d', '7 天'],
                          ['custom', '自定义'],
                        ] as const
                      ).map(([key, text]) => (
                        <button
                          key={key}
                          type="button"
                          className={`btn btn-sm ${expiryPreset === key ? 'btn-primary' : ''}`}
                          onClick={() => setExpiryPreset(key)}
                        >
                          {text}
                        </button>
                      ))}
                    </div>
                    {expiryPreset === 'custom' && (
                      <input
                        type="datetime-local"
                        className="input"
                        style={{ width: '100%', marginTop: 8 }}
                        value={customExpiry}
                        onChange={(e) => setCustomExpiry(e.target.value)}
                        required
                      />
                    )}
                  </div>
                )}

                <div className="form-field">
                  <label className="form-label">可绑定设备数</label>
                  <div className="preset-pill-row">
                    <button
                      type="button"
                      className={`btn btn-sm ${deviceLimitMode === 'unlimited' ? 'btn-primary' : ''}`}
                      onClick={() => setDeviceLimitMode('unlimited')}
                    >
                      不限设备（多设备共用）
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${deviceLimitMode === 'single' ? 'btn-primary' : ''}`}
                      onClick={() => setDeviceLimitMode('single')}
                    >
                      仅限 1 台
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${deviceLimitMode === 'custom' ? 'btn-primary' : ''}`}
                      onClick={() => setDeviceLimitMode('custom')}
                    >
                      自定义数量
                    </button>
                  </div>
                  {deviceLimitMode === 'custom' && (
                    <input
                      type="number"
                      min={1}
                      max={128}
                      className="input"
                      style={{ width: 140, marginTop: 8 }}
                      value={customMaxDevices}
                      onChange={(e) => setCustomMaxDevices(e.target.value)}
                      required
                    />
                  )}
                  <div className="form-hint">
                    {grantType === 'temporary'
                      ? '多台设备可使用同一个临时授权码配对；到期或停用后全部关联设备同步失效。'
                      : '永久授权码默认 24 小时内可领取配对，配对后设备凭据永久有效（随时可单独撤销）。'}
                  </div>
                </div>

                <div className="form-field">
                  <label className="form-label" htmlFor="grant-label">
                    备注名称（可选）
                  </label>
                  <input
                    id="grant-label"
                    className="input"
                    style={{ width: '100%' }}
                    maxLength={80}
                    placeholder="例如：给张三临时联调 Codex"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </div>

                <div className="modal-footer">
                  <button type="button" className="btn" onClick={onClose} disabled={submitting}>
                    取消
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={submitting || syncing}
                  >
                    {submitting ? '正在生成...' : '生成授权码'}
                  </button>
                </div>
              </form>
            </>
          ) : (
            <>
              <h2 className="modal-title">授权码已生成</h2>
              <p className="modal-desc">
                {created.codeSaved
                  ? '已在本机加密保存。有效期内可在「授权管理」再次复制，列表中不显示明文。'
                  : '本机安全存储不可用，关闭后无法恢复。请现在复制授权码。'}
              </p>

              <div className="grant-code-box">
                <div className="grant-code-header">
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span
                      className={`pill ${
                        created.grant.direction === 'bidirectional' ? 'pill-info' : 'pill-neutral'
                      }`}
                    >
                      {created.grant.direction === 'bidirectional' ? '双向授权' : '单向授权'}
                    </span>
                    <span
                      className={`pill ${
                        created.grant.grantType === 'temporary' ? 'pill-warn' : 'pill-success'
                      }`}
                    >
                      {created.grant.grantType === 'temporary' ? '临时授权' : '永久授权'}
                    </span>
                    {created.grant.allowedAgents.map((agent) => (
                      <span key={agent} className="pill pill-neutral">
                        {agent === 'codex' ? 'Codex' : 'Antigravity'}
                      </span>
                    ))}
                    <span className="pill pill-neutral">
                      {created.grant.maxClaims === null
                        ? '多设备共用'
                        : `最多 ${created.grant.maxClaims} 台`}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setRevealCode((v) => !v)}
                  >
                    {revealCode ? '隐藏' : '显示'}
                  </button>
                </div>
                <div className="grant-code-value mono" data-testid="created-grant-code">
                  {revealCode ? created.code : `${created.grant.codePrefix}${'•'.repeat(24)}`}
                </div>
                <div className="cell-sub" style={{ marginTop: 6 }}>
                  {created.grant.grantType === 'temporary'
                    ? `有效期至：${formatGrantDateTime(created.grant.accessExpiresAt)}（到期自动断开全部连接）`
                    : '配对后永久有效，可随时在「授权管理」撤销'}
                </div>
              </div>

              <div className="modal-footer" style={{ marginTop: 18 }}>
                <button type="button" className="btn" onClick={onClose}>
                  完成
                </button>
                <button
                  type="button"
                  className={copiedWhich === 'bundle' ? 'btn btn-verify-ok' : 'btn'}
                  onClick={() => void triggerCopy('bundle')}
                >
                  {copiedWhich === 'bundle' ? '已复制配对信息 ✓' : '复制完整配对信息'}
                </button>
                <button
                  type="button"
                  className={copiedWhich === 'code' ? 'btn btn-verify-ok' : 'btn btn-primary'}
                  onClick={() => void triggerCopy('code')}
                >
                  {copiedWhich === 'code' ? '已复制授权码 ✓' : '复制授权码'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
