import { useState } from 'react';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { formatGrantDateTime } from './CreateGrantModal.js';

interface Props {
  title: string;
  subtitle: string;
  currentExpiresAt: string | null | undefined;
  onClose: () => void;
  onConfirm: (nextExpiresAtIso: string) => Promise<void>;
}

type ExtendPreset = '30m' | '2h' | '24h' | '7d' | 'custom';

function toLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function computeNextExpiryIso(
  preset: ExtendPreset,
  currentExpiresAt: string | null | undefined,
  customValue: string,
): string | null {
  if (preset === 'custom') {
    const ms = Date.parse(customValue);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const nowMs = Date.now();
  const baseMs =
    currentExpiresAt && Number.isFinite(Date.parse(currentExpiresAt))
      ? Math.max(nowMs, Date.parse(currentExpiresAt))
      : nowMs;
  const delta =
    preset === '30m'
      ? 30 * 60 * 1000
      : preset === '2h'
        ? 2 * 60 * 60 * 1000
        : preset === '24h'
          ? 24 * 60 * 60 * 1000
          : 7 * 24 * 60 * 60 * 1000;
  return new Date(baseMs + delta).toISOString();
}

export function ExtendExpiryModal({
  title,
  subtitle,
  currentExpiresAt,
  onClose,
  onConfirm,
}: Props) {
  const [preset, setPreset] = useState<ExtendPreset>('24h');
  const [customValue, setCustomValue] = useState(() => {
    const baseMs =
      currentExpiresAt && Number.isFinite(Date.parse(currentExpiresAt))
        ? Math.max(Date.now(), Date.parse(currentExpiresAt))
        : Date.now();
    return toLocalDateTimeInput(baseMs + 24 * 60 * 60 * 1000);
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const previewIso = computeNextExpiryIso(preset, currentExpiresAt, customValue);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!previewIso || Date.parse(previewIso) <= Date.now() + 30_000) {
      setError('新的到期时间必须晚于当前时间');
      return;
    }
    setSubmitting(true);
    try {
      await onConfirm(previewIso);
      onClose();
    } catch (err) {
      setError(formatUserVisibleError(err, '延期失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ width: 460 }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="modal-scroll">
          <h2 className="modal-title">{title}</h2>
          <p className="modal-desc">{subtitle}</p>

          {error && (
            <div className="banner banner-danger" style={{ marginBottom: 12 }}>
              <div>{error}</div>
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)}>
            <div className="form-field">
              <label className="form-label">当前到期时间</label>
              <div className="card" style={{ padding: '8px 10px', marginBottom: 0 }}>
                <span className="cell-primary">{formatGrantDateTime(currentExpiresAt)}</span>
              </div>
            </div>

            <div className="form-field">
              <label className="form-label">延长时长 / 新截止时间</label>
              <div className="preset-pill-row">
                {(
                  [
                    ['30m', '+30 分钟'],
                    ['2h', '+2 小时'],
                    ['24h', '+24 小时'],
                    ['7d', '+7 天'],
                    ['custom', '自定义'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`btn btn-sm ${preset === key ? 'btn-primary' : ''}`}
                    onClick={() => setPreset(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {preset === 'custom' && (
                <input
                  type="datetime-local"
                  className="input"
                  style={{ width: '100%', marginTop: 8 }}
                  value={customValue}
                  onChange={(e) => setCustomValue(e.target.value)}
                  required
                />
              )}
              {previewIso && (
                <div className="form-hint">
                  延期后到期时间：<strong>{formatGrantDateTime(previewIso)}</strong>
                </div>
              )}
            </div>

            <div className="modal-footer">
              <button type="button" className="btn" onClick={onClose} disabled={submitting}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? '正在保存...' : '确认延期'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
