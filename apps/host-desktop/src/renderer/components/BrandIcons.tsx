import { useId } from 'react';
import type { PeerPlatform } from '../../shared/ipc-contract.js';

export type DeviceStatusTone = 'connected' | 'pending' | 'offline';

/**
 * Official-style Codex / ChatGPT icon: crisp white macOS squircle with the iconic
 * bold charcoal OpenAI 6-petal interwoven blossom knot.
 */
export function CodexIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className="brand-icon"
    >
      <rect
        x="0.75"
        y="0.75"
        width="26.5"
        height="26.5"
        rx="6.8"
        fill="#FFFFFF"
        stroke="rgba(15, 23, 42, 0.12)"
        strokeWidth="1"
      />
      <g transform="translate(4.04 4.04) scale(0.83)">
        <path
          fill="#1D212B"
          d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"
        />
      </g>
    </svg>
  );
}

/**
 * Official-style Antigravity icon: clean white macOS squircle with the smooth organic
 * fluid-arch "A" flowing from vivid sky blue legs through emerald green, warm gold apex,
 * and coral red shoulder.
 */
export function AntigravityIcon({ size = 18 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const baseGrad = `agy-base-${uid}`;
  const topGlow = `agy-top-${uid}`;
  const leftGlow = `agy-left-${uid}`;
  const rightGlow = `agy-right-${uid}`;
  const clipId = `agy-clip-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className="brand-icon"
    >
      <defs>
        <clipPath id={clipId}>
          <path d="M7.0 21.8 C5.5 21.8 5.6 20.1 6.7 18.8 C8.8 16.3 10.3 9.2 12.1 6.7 C13.0 5.5 15.0 5.5 15.9 6.7 C17.7 9.2 19.2 16.3 21.3 18.8 C22.4 20.1 22.5 21.8 21.0 21.8 C19.5 21.8 18.3 19.5 16.9 17.3 C15.8 15.5 15.0 14.5 14.0 14.5 C13.0 14.5 12.2 15.5 11.1 17.3 C9.7 19.5 8.5 21.8 7.0 21.8 Z" />
        </clipPath>
        <linearGradient id={baseGrad} x1="14" y1="6" x2="14" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F59E0B" />
          <stop offset="45%" stopColor="#3B82F6" />
          <stop offset="100%" stopColor="#2563EB" />
        </linearGradient>
        <radialGradient id={leftGlow} cx="34%" cy="38%" r="48%">
          <stop offset="0%" stopColor="#34A853" stopOpacity="0.95" />
          <stop offset="65%" stopColor="#22C55E" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#3B82F6" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={rightGlow} cx="68%" cy="32%" r="46%">
          <stop offset="0%" stopColor="#EF4444" stopOpacity="0.98" />
          <stop offset="60%" stopColor="#F97316" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#3B82F6" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={topGlow} cx="50%" cy="22%" r="36%">
          <stop offset="0%" stopColor="#FBBF24" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#F59E0B" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect
        x="0.75"
        y="0.75"
        width="26.5"
        height="26.5"
        rx="6.8"
        fill="#FFFFFF"
        stroke="rgba(15, 23, 42, 0.12)"
        strokeWidth="1"
      />
      <g clipPath={`url(#${clipId})`}>
        <rect x="4" y="4" width="20" height="20" fill={`url(#${baseGrad})`} />
        <rect x="4" y="4" width="20" height="20" fill={`url(#${leftGlow})`} />
        <rect x="4" y="4" width="20" height="20" fill={`url(#${rightGlow})`} />
        <rect x="4" y="4" width="20" height="20" fill={`url(#${topGlow})`} />
      </g>
    </svg>
  );
}

/**
 * Official-style EasyWork icon: soft lavender-to-ice-cyan macOS squircle featuring the
 * 3D layered cyan-to-electric-blue tilted sphere with glowing 4-point star cutout.
 */
export function EasyWorkIcon({ size = 18 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const bgGrad = `ew-bg-${uid}`;
  const mainGrad = `ew-main-${uid}`;
  const ribGrad = `ew-rib-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className="brand-icon"
    >
      <defs>
        <linearGradient id={bgGrad} x1="2" y1="2" x2="26" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ECEEFF" />
          <stop offset="52%" stopColor="#E6F5FF" />
          <stop offset="100%" stopColor="#CBEFFF" />
        </linearGradient>
        <linearGradient id={mainGrad} x1="6" y1="7" x2="22" y2="19" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00F0FF" />
          <stop offset="55%" stopColor="#00A6FF" />
          <stop offset="100%" stopColor="#0066FF" />
        </linearGradient>
        <linearGradient id={ribGrad} x1="5" y1="12" x2="20" y2="23" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00E8FF" />
          <stop offset="100%" stopColor="#0072FF" />
        </linearGradient>
      </defs>
      <rect
        x="0.75"
        y="0.75"
        width="26.5"
        height="26.5"
        rx="6.8"
        fill={`url(#${bgGrad})`}
        stroke="rgba(0, 114, 255, 0.16)"
        strokeWidth="1"
      />
      {/* Bottom 2 layered 3D orbital ribbons */}
      <path
        d="M6.4 16.4 C7.7 20.0 11.4 22.3 15.8 22.0 C12.4 20.8 9.2 18.6 7.5 15.8 Z"
        fill={`url(#${ribGrad})`}
      />
      <path
        d="M5.6 12.8 C7.3 17.4 12.1 20.5 18.5 20.1 C19.5 20.0 20.4 19.7 21.1 19.3 C15.2 19.3 9.7 16.5 6.8 11.7 Z"
        fill={`url(#${ribGrad})`}
      />
      {/* Main tilted upper disc */}
      <ellipse
        cx="14.7"
        cy="12.1"
        rx="8.4"
        ry="5.2"
        transform="rotate(26 14.7 12.1)"
        fill={`url(#${mainGrad})`}
      />
      {/* Signature 4-point glowing star cutout */}
      <path
        d="M15.6 7.4 C15.5 9.9 16.6 11.4 19.6 12.3 C16.4 12.4 14.9 13.6 14.0 16.5 C13.9 13.7 12.7 12.4 9.8 11.5 C12.8 11.4 14.3 10.1 15.6 7.4 Z"
        fill="#FFFFFF"
      />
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

/**
 * Dimensional Apple/hardware-inspired computer avatar with OS corner badge
 * and an accurate 3-state connection indicator dot (connected / pending / offline).
 */
export function ComputerDeviceAvatar({
  platform,
  statusTone = 'offline',
  size = 'md',
}: {
  platform?: PeerPlatform | string | undefined;
  statusTone?: DeviceStatusTone;
  size?: 'md' | 'lg';
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const normalized: PeerPlatform =
    platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'unknown';
  const isLg = size === 'lg';
  const dim = isLg ? 44 : 38;
  const svgSize = isLg ? 32 : 28;

  const macScreenGrad = `mac-scr-${uid}`;
  const macGlowGrad = `mac-glow-${uid}`;
  const macAluGrad = `mac-alu-${uid}`;
  const winScreenGrad = `win-scr-${uid}`;
  const winBloomGrad = `win-bloom-${uid}`;
  const winDeckGrad = `win-deck-${uid}`;

  return (
    <div
      className={`device-avatar device-avatar-${normalized} ${isLg ? 'device-avatar-lg' : ''}`}
      style={{ width: dim, height: dim }}
      aria-hidden="true"
    >
      {normalized === 'darwin' ? (
        <svg width={svgSize} height={svgSize} viewBox="0 0 32 32" fill="none">
          <defs>
            <linearGradient
              id={macScreenGrad}
              x1="4"
              y1="5"
              x2="28"
              y2="21"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#1B2338" />
              <stop offset="55%" stopColor="#263968" />
              <stop offset="100%" stopColor="#4338CA" />
            </linearGradient>
            <radialGradient id={macGlowGrad} cx="72%" cy="28%" r="58%">
              <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.65" />
              <stop offset="55%" stopColor="#818CF8" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#1B2338" stopOpacity="0" />
            </radialGradient>
            <linearGradient
              id={macAluGrad}
              x1="4"
              y1="20"
              x2="28"
              y2="28"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#E5E9F0" />
              <stop offset="50%" stopColor="#CFD6E3" />
              <stop offset="100%" stopColor="#B8C2D4" />
            </linearGradient>
          </defs>
          {/* Outer display bezel */}
          <rect
            x="3.2"
            y="4.2"
            width="25.6"
            height="17.8"
            rx="3.2"
            fill="#1D2230"
            stroke="#CBD5E1"
            strokeWidth="0.9"
          />
          {/* Rich glass display */}
          <rect
            x="4.6"
            y="5.6"
            width="22.8"
            height="13.8"
            rx="1.9"
            fill={`url(#${macScreenGrad})`}
          />
          <rect x="4.6" y="5.6" width="22.8" height="13.8" rx="1.9" fill={`url(#${macGlowGrad})`} />
          {/* Specular glass reflection */}
          <path d="M5.5 6.4 H18.5 L11.5 18.6 H5.5 Z" fill="#FFFFFF" fillOpacity="0.09" />
          {/* Subtle floating window dots on screen */}
          <circle cx="7.4" cy="8.1" r="0.8" fill="#FB7185" />
          <circle cx="9.6" cy="8.1" r="0.8" fill="#FBBF24" />
          <circle cx="11.8" cy="8.1" r="0.8" fill="#34D399" />
          {/* Aluminum chin */}
          <path
            d="M3.2 19.6 H28.8 V20.6 C28.8 21.8 27.9 22.6 26.7 22.6 H5.3 C4.1 22.6 3.2 21.8 3.2 20.6 Z"
            fill={`url(#${macAluGrad})`}
          />
          {/* Sculpted aluminum stand */}
          <path d="M13.6 22.6 H18.4 L19.2 26.4 H12.8 Z" fill={`url(#${macAluGrad})`} />
          <rect x="10.4" y="26.1" width="11.2" height="1.5" rx="0.75" fill="#94A3B8" />
        </svg>
      ) : normalized === 'win32' ? (
        <svg width={svgSize} height={svgSize} viewBox="0 0 32 32" fill="none">
          <defs>
            <linearGradient
              id={winScreenGrad}
              x1="4"
              y1="5"
              x2="27"
              y2="21"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#0A3B7A" />
              <stop offset="55%" stopColor="#0E63C5" />
              <stop offset="100%" stopColor="#22B8F0" />
            </linearGradient>
            <radialGradient id={winBloomGrad} cx="50%" cy="52%" r="52%">
              <stop offset="0%" stopColor="#93E5FF" stopOpacity="0.58" />
              <stop offset="100%" stopColor="#0A3B7A" stopOpacity="0" />
            </radialGradient>
            <linearGradient
              id={winDeckGrad}
              x1="2"
              y1="22"
              x2="30"
              y2="26"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#64748B" />
              <stop offset="50%" stopColor="#CBD5E1" />
              <stop offset="100%" stopColor="#64748B" />
            </linearGradient>
          </defs>
          {/* Laptop lid */}
          <rect
            x="4.2"
            y="5.2"
            width="23.6"
            height="16.4"
            rx="2.6"
            fill="#1E293B"
            stroke="#94A3B8"
            strokeWidth="0.85"
          />
          {/* Windows 11 Bloom display */}
          <rect x="5.5" y="6.5" width="21" height="13.8" rx="1.5" fill={`url(#${winScreenGrad})`} />
          <rect x="5.5" y="6.5" width="21" height="13.8" rx="1.5" fill={`url(#${winBloomGrad})`} />
          {/* Luminous 4-pane center mark */}
          <g fill="#FFFFFF" fillOpacity="0.88">
            <rect x="12.5" y="10.2" width="3.1" height="2.8" rx="0.4" />
            <rect x="16.3" y="10.2" width="3.1" height="2.8" rx="0.4" />
            <rect x="12.5" y="13.7" width="3.1" height="2.8" rx="0.4" />
            <rect x="16.3" y="13.7" width="3.1" height="2.8" rx="0.4" />
          </g>
          {/* Laptop base deck */}
          <path
            d="M2.2 22.0 H29.8 C29.8 23.6 28.5 24.8 26.8 24.8 H5.2 C3.5 24.8 2.2 23.6 2.2 22.0 Z"
            fill={`url(#${winDeckGrad})`}
          />
          <rect x="13.2" y="22.4" width="5.6" height="0.9" rx="0.45" fill="#475569" />
        </svg>
      ) : (
        <svg width={svgSize} height={svgSize} viewBox="0 0 32 32" fill="none">
          <rect
            x="3.5"
            y="4.8"
            width="25"
            height="17.2"
            rx="2.8"
            fill="#18181B"
            stroke="#A1A1AA"
            strokeWidth="0.9"
          />
          <rect x="5" y="6.3" width="22" height="14.2" rx="1.6" fill="#27272A" />
          <path
            d="M8.5 11.2 L11.5 13.4 L8.5 15.6 M13.2 15.6 H18.2"
            stroke="#34D399"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M13.5 22.2 H18.5 L19.2 25.8 H12.8 Z" fill="#A1A1AA" />
          <rect x="10.5" y="25.6" width="11" height="1.5" rx="0.75" fill="#71717A" />
        </svg>
      )}
      <span className={`device-os-corner device-os-corner-${normalized}`}>
        <OsLogoIcon platform={normalized} size={isLg ? 11 : 10} />
      </span>
      <span className={`device-status-dot device-status-dot-${statusTone}`} />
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
