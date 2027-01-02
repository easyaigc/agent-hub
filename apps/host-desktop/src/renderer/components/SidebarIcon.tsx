const icons = {
  overview: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.6" />
      <rect x="14" y="3" width="7" height="7" rx="1.6" />
      <rect x="3" y="14" width="7" height="7" rx="1.6" />
      <rect x="14" y="14" width="7" height="7" rx="1.6" />
    </>
  ),
  service: (
    <>
      <rect x="2.4" y="3.6" width="19.2" height="13.3" rx="2.3" />
      <path d="M12 17v3.5M8.5 20.5h7" />
    </>
  ),
  discovery: (
    <>
      <path d="M20.7 8.2A9.5 9.5 0 1 1 15.8 3.3M17.5 11a5.6 5.6 0 1 1-4.5-4.5M12 12l8.3-8.3" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  schedules: (
    <>
      <circle cx="12" cy="12" r="9.4" />
      <path d="M12 6.6v5.8l3.9 2.2" />
    </>
  ),
  events: (
    <>
      <path d="M13 2 4.5 13.5H12L11 22l8.5-11.5H12L13 2Z" />
    </>
  ),
  toolbox: (
    <>
      <path d="M3 10a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8Z" />
      <path d="M8 8V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M3 13h18M10 13v2h4v-2" />
    </>
  ),
  fileTransfer: (
    <>
      <path d="M12 15.5V4.5m0 0-4 4m4-4 4 4" />
      <path d="M4 16.5v1.2A2.3 2.3 0 0 0 6.3 20h11.4a2.3 2.3 0 0 0 2.3-2.3v-1.2" />
    </>
  ),
  passwordVault: (
    <>
      <rect x="4" y="11" width="16" height="10" rx="2.2" />
      <path d="M7.5 11V7.5a4.5 4.5 0 0 1 9 0V11" />
      <circle cx="12" cy="16" r="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  pin: (
    <>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </>
  ),
  authorization: (
    <>
      <path d="M12 2.1C9.8 3.8 6.7 4.9 3.9 5.5v5.7c0 5 3.7 8.7 8.1 10.6 4.4-1.9 8.1-5.6 8.1-10.6V5.5C17.4 4.9 14.1 3.8 12 2.1Z" />
      <path d="m8.6 11.9 2.3 2.3 4.8-5" />
    </>
  ),
  settings: (
    <>
      <path d="M10 2.5h4l.65 2.35 2.14 1.22 2.37-.58 1.98 3.47-1.68 1.8v2.48l1.68 1.8-1.98 3.47-2.37-.58-2.14 1.22L14 21.5h-4l-.65-2.35-2.14-1.22-2.37.58-1.98-3.47 1.68-1.8v-2.48l-1.68-1.8 1.98-3.47 2.37.58 2.14-1.22Z" />
      <circle cx="12" cy="12" r="3.4" />
    </>
  ),
  tag: (
    <>
      <path d="M3 4.4c0-.8.6-1.4 1.4-1.4h7.3c.6 0 1.1.2 1.5.6l8 8a1.9 1.9 0 0 1 0 2.7l-6.9 6.9a1.9 1.9 0 0 1-2.7 0l-8-8a2.2 2.2 0 0 1-.6-1.5Z" />
      <circle cx="8" cy="8" r="1.2" />
    </>
  ),
  back: <path d="M20 12H4m7-7-7 7 7 7" />,
  next: <path d="m9 5 7 7-7 7" />,
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="7.5" />
      <path d="m16 16 5 5" />
    </>
  ),
  updates: (
    <>
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 16.6V7.4m-4 4 4-4 4 4" />
    </>
  ),
  models: <path d="m12 2 9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5" />,
  rules: <path d="M10 6h10M10 12h10M10 18h10M3 6l1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2" />,
};

export function SidebarIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      className="sidebar-icon"
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {icons[name]}
    </svg>
  );
}
