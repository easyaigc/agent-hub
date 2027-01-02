import { useEffect, useId, useRef, type FormEvent, type ReactNode } from 'react';

export type AppDialogSize = 'sm' | 'md' | 'lg';

interface AppDialogProps {
  title: string;
  subtitle?: string | undefined;
  size?: AppDialogSize | undefined;
  busy?: boolean | undefined;
  error?: string | null | undefined;
  onClose: () => void;
  /** When set, wraps header/body/error/footer inside a `<form>` so Enter submits naturally. */
  onSubmit?: ((event: FormEvent<HTMLFormElement>) => void) | undefined;
  footerLeft?: ReactNode;
  footerActions?: ReactNode;
  /** Close when clicking the dim backdrop outside the dialog card (default true when not busy). */
  closeOnBackdrop?: boolean | undefined;
  testId?: string | undefined;
  children: ReactNode;
}

/**
 * Unified Desktop Manager modal dialog standard:
 * - Native `<dialog>` top layer (`showModal()`), always centered via `margin: auto`
 * - Consistent viewport safe boundaries (`calc(100vw - 48px)`, `calc(100vh - 64px)`)
 * - Fixed header with standardized title typography and borderless icon-only close button
 * - Dedicated scrollable body (`overflow-y: auto; overscroll-behavior: contain`) — never scrolls header/footer
 * - Pinned alert strip for validation errors and sticky footer so action buttons are always in viewport
 */
export function AppDialog({
  title,
  subtitle,
  size = 'md',
  busy = false,
  error,
  onClose,
  onSubmit,
  footerLeft,
  footerActions,
  closeOnBackdrop = true,
  testId,
  children,
}: AppDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const subtitleId = useId();

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!el.open) {
      el.showModal();
    }
    return () => {
      if (el.open) el.close();
    };
  }, []);

  const content = (
    <>
      <div className="app-dialog-header">
        <div className="app-dialog-heading">
          <h2 id={titleId} className="app-dialog-title">
            {title}
          </h2>
          {subtitle && (
            <p id={subtitleId} className="app-dialog-subtitle">
              {subtitle}
            </p>
          )}
        </div>
        <button
          type="button"
          className="app-dialog-close"
          aria-label="关闭"
          title="关闭"
          disabled={busy}
          onClick={onClose}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="m4 4 8 8M4 12l8-8" />
          </svg>
        </button>
      </div>

      <div className="app-dialog-body">{children}</div>

      {error && (
        <div className="app-dialog-error" role="alert">
          {error}
        </div>
      )}

      {(footerLeft || footerActions) && (
        <div className="app-dialog-footer">
          {footerLeft && <div className="app-dialog-footer-left">{footerLeft}</div>}
          {footerActions && <div className="app-dialog-footer-actions">{footerActions}</div>}
        </div>
      )}
    </>
  );

  return (
    <dialog
      ref={dialogRef}
      className={`app-dialog app-dialog--${size}`}
      aria-labelledby={titleId}
      aria-describedby={subtitle ? subtitleId : undefined}
      data-testid={testId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (!closeOnBackdrop || busy) return;
        if (event.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      {onSubmit ? (
        <form className="app-dialog-surface" onSubmit={onSubmit} noValidate>
          {content}
        </form>
      ) : (
        <div className="app-dialog-surface">{content}</div>
      )}
    </dialog>
  );
}
