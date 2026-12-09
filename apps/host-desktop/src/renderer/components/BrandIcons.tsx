import { useId } from 'react';
import type { PeerPlatform } from '../../shared/ipc-contract.js';

/** OpenAI / ChatGPT hexagonal blossom knot icon for Codex. */
export function CodexIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="brand-icon"
    >
      <rect width="24" height="24" rx="6" fill="#10A37F" />
      <g
        transform="translate(12 12) scale(0.76)"
        stroke="#FFFFFF"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M0 -8.2 C2.8 -8.2 4.8 -6.4 4.8 -3.8 L4.8 1.2 L0 4" />
        <path d="M7.1 -4.1 C8.5 -1.7 7.9 1.0 5.7 2.3 L1.3 4.8 L-3.5 2.0" />
        <path d="M7.1 4.1 C5.7 6.5 3.1 7.3 0.9 6.0 L-3.5 3.5 L-3.5 -2.0" />
        <path d="M0 8.2 C-2.8 8.2 -4.8 6.4 -4.8 3.8 L-4.8 -1.2 L0 -4" />
        <path d="M-7.1 4.1 C-8.5 1.7 -7.9 -1.0 -5.7 -2.3 L-1.3 -4.8 L3.5 -2.0" />
        <path d="M-7.1 -4.1 C-5.7 -6.5 -3.1 -7.3 -0.9 -6.0 L3.5 -3.5 L3.5 2.0" />
      </g>
    </svg>
  );
}

/** Iridescent Google Antigravity prism-A emblem matching the native desktop app icon. */
export function AntigravityIcon({ size = 18 }: { size?: number }) {
  const uid = useId();
  const gradId = `agy-grad-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="brand-icon"
    >
      <defs>
        <linearGradient id={gradId} x1="3" y1="20" x2="21" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="35%" stopColor="#34A853" />
          <stop offset="70%" stopColor="#FBBC05" />
          <stop offset="100%" stopColor="#EA4335" />
        </linearGradient>
      </defs>
      <rect
        x="0.75"
        y="0.75"
        width="22.5"
        height="22.5"
        rx="5.5"
        fill="#FFFFFF"
        stroke="rgba(0,0,0,0.1)"
        strokeWidth="1"
      />
      <path
        d="M5.6 18.2 C8.1 13.8 10.1 6.2 12 6.2 C13.9 6.2 15.9 13.8 18.4 18.2 C16.3 16.5 14.3 14.7 12 14.7 C9.7 14.7 7.7 16.5 5.6 18.2 Z"
        fill={`url(#${gradId})`}
      />
      <path
        d="M8.6 15.2 C10.0 13.8 11.0 13.2 12 13.2 C13.0 13.2 14.0 13.8 15.4 15.2"
        stroke="#FFFFFF"
        strokeOpacity="0.65"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** EasyWork host emblem. */
export function EasyWorkIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="brand-icon"
    >
      <rect width="24" height="24" rx="6" fill="#4F46E5" />
      <path
        d="M7.5 8h9M7.5 12h7.5M7.5 16h9"
        stroke="#FFFFFF"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <circle cx="17.2" cy="12" r="1.4" fill="#A5F3FC" />
    </svg>
  );
}

/** Compact OS logo mark: macOS Apple silhouette, Windows 4-pane grid, or Linux terminal. */
export function OsLogoIcon({
  platform,
  size = 13,
}: {
  platform?: PeerPlatform | string | undefined;
  size?: number;
}) {
  if (platform === 'darwin') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
        className="os-mini-icon"
      >
        <path d="M11.6 8.4c0-1.5 1.2-2.2 1.3-2.3-.7-1-1.8-1.2-2.2-1.2-.9-.1-1.8.6-2.3.6-.5 0-1.2-.5-1.9-.5-1 0-1.9.6-2.4 1.5-1 1.8-.3 4.4.7 5.8.5.7 1.1 1.5 1.8 1.4.7 0 1-.5 1.9-.5.9 0 1.1.5 1.9.5.8 0 1.3-.7 1.8-1.4.6-.8.8-1.6.8-1.6 0 0-1.4-.5-1.4-2.3zM10.1 3.8c.4-.5.7-1.2.6-1.9-.6 0-1.3.4-1.7.9-.4.4-.7 1.1-.6 1.8.7.1 1.3-.3 1.7-.8z" />
      </svg>
    );
  }
  if (platform === 'win32') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className="os-mini-icon"
      >
        <path d="M1.5 3.1 L7.4 2.2 V7.5 H1.5 Z" fill="#0078D4" />
        <path d="M8.3 2.1 L14.5 1.2 V7.5 H8.3 Z" fill="#0078D4" />
        <path d="M1.5 8.3 H7.4 V13.7 L1.5 12.8 Z" fill="#0078D4" />
        <path d="M8.3 8.3 H14.5 V14.7 L8.3 13.8 Z" fill="#0078D4" />
      </svg>
    );
  }
  if (platform === 'linux') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className="os-mini-icon"
      >
        <rect
          x="1.5"
          y="2.5"
          width="13"
          height="11"
          rx="2.2"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <path
          d="M4.5 6.3 L6.8 8.1 L4.5 9.9 M8.2 10 H11.2"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="os-mini-icon"
    >
      <rect
        x="1.8"
        y="2.6"
        width="12.4"
        height="8.4"
        rx="1.8"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <path
        d="M5.5 13.4 H10.5 M8 11 V13.4"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Visual computer silhouette tile with OS corner badge and optional live status indicator. */
export function ComputerDeviceAvatar({
  platform,
  online = false,
  size = 'md',
}: {
  platform?: PeerPlatform | string | undefined;
  online?: boolean;
  size?: 'md' | 'lg';
}) {
  const normalized: PeerPlatform =
    platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'unknown';
  const isLg = size === 'lg';
  const dim = isLg ? 44 : 36;
  const iconSize = isLg ? 24 : 20;

  return (
    <div
      className={`device-avatar device-avatar-${normalized} ${isLg ? 'device-avatar-lg' : ''}`}
      style={{ width: dim, height: dim }}
      aria-hidden="true"
    >
      {normalized === 'win32' ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none">
          <rect
            x="3.2"
            y="4.2"
            width="17.6"
            height="12"
            rx="2"
            fill="#FFFFFF"
            stroke="#0078D4"
            strokeWidth="1.6"
          />
          <path d="M1.8 18.2 H22.2" stroke="#0078D4" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M9.2 8.2 H11.6 V10.2 H9.2 Z" fill="#0078D4" />
          <path d="M12.3 8.2 H14.8 V10.2 H12.3 Z" fill="#0078D4" />
          <path d="M9.2 10.9 H11.6 V12.9 H9.2 Z" fill="#0078D4" />
          <path d="M12.3 10.9 H14.8 V12.9 H12.3 Z" fill="#0078D4" />
        </svg>
      ) : normalized === 'darwin' ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none">
          <rect
            x="3"
            y="3.8"
            width="18"
            height="12.5"
            rx="2.4"
            fill="#FFFFFF"
            stroke="#1D1D1F"
            strokeWidth="1.6"
          />
          <path
            d="M9.5 19.6 H14.5 M12 16.3 V19.6"
            stroke="#1D1D1F"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <circle
            cx="12"
            cy="10"
            r="2.2"
            fill="#0071E3"
            fillOpacity="0.18"
            stroke="#0071E3"
            strokeWidth="1.2"
          />
        </svg>
      ) : (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none">
          <rect
            x="3"
            y="4"
            width="18"
            height="12.4"
            rx="2.2"
            fill="#FFFFFF"
            stroke="#515154"
            strokeWidth="1.6"
          />
          <path
            d="M8.5 19.5 H15.5 M12 16.4 V19.5"
            stroke="#515154"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      )}
      <span className={`device-os-corner device-os-corner-${normalized}`}>
        <OsLogoIcon platform={normalized} size={isLg ? 11 : 10} />
      </span>
      {online && <span className="device-online-dot" />}
    </div>
  );
}

export function platformDisplayName(platform?: PeerPlatform | string | undefined): string {
  switch (platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return '电脑';
  }
}

export function OsPill({
  platform,
  arch,
}: {
  platform?: PeerPlatform | string | undefined;
  arch?: string | undefined;
}) {
  const normalized: PeerPlatform =
    platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'unknown';
  return (
    <span className={`os-pill os-pill-${normalized}`}>
      <OsLogoIcon platform={normalized} size={11} />
      <span>
        {platformDisplayName(normalized)}
        {arch ? ` · ${arch}` : ''}
      </span>
    </span>
  );
}

export function AgentBrandChip({
  kind,
  label,
  detail,
  active = true,
  onClick,
  title,
}: {
  kind: 'codex' | 'antigravity' | 'easywork';
  label: string;
  detail?: string | undefined;
  active?: boolean;
  onClick?: (() => void) | undefined;
  title?: string | undefined;
}) {
  const icon =
    kind === 'codex' ? (
      <CodexIcon size={15} />
    ) : kind === 'antigravity' ? (
      <AntigravityIcon size={15} />
    ) : (
      <EasyWorkIcon size={15} />
    );
  const cls = `agent-chip agent-chip-${kind} ${active ? 'is-active' : 'is-inactive'} ${onClick ? 'is-clickable' : ''}`;
  if (onClick) {
    return (
      <button type="button" className={cls} onClick={onClick} title={title}>
        {icon}
        <span className="agent-chip-label">{label}</span>
        {detail && <span className="agent-chip-detail">{detail}</span>}
      </button>
    );
  }
  return (
    <span className={cls} title={title}>
      {icon}
      <span className="agent-chip-label">{label}</span>
      {detail && <span className="agent-chip-detail">{detail}</span>}
    </span>
  );
}
