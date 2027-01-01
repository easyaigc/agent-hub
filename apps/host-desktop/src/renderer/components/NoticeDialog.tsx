import { createPortal } from 'react-dom';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import icon from '../assets/agent-hub-icon.png';

interface Props {
  title: string;
  children: ReactNode;
  actions?: ReactNode;
  onDismiss?: () => void;
  badge?: string;
  closable?: boolean;
  testId?: string;
}

// Native top layer keeps the content geometry and scroll position intact. Only show
// one notice at a time, including when a user is already editing in another modal.
export function NoticeDialog({
  title,
  children,
  actions,
  onDismiss,
  badge,
  closable = true,
  testId,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [dismissed, setDismissed] = useState(false);
  const close = () => {
    if (!closable) return;
    if (onDismiss) onDismiss();
    else setDismissed(true);
  };
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const show = () => {
      if (document.querySelector('dialog[open], .modal-backdrop')) return;
      observer.disconnect();
      dialog.showModal();
    };
    const observer = new MutationObserver(show);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    show();
    return () => {
      observer.disconnect();
      dialog.close();
    };
  }, [dismissed]);

  if (dismissed) return null;
  return createPortal(
    <dialog
      ref={ref}
      className="notice-dialog"
      data-platform={window.hostDesktop.platform}
      aria-labelledby={heading}
      aria-modal="true"
      data-testid={testId}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        const controls = event.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled), a[href], summary, input:not(:disabled), select:not(:disabled)',
        );
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (!first || !last) return;
        if (
          !event.currentTarget.contains(document.activeElement) ||
          document.activeElement === event.currentTarget ||
          (event.shiftKey ? document.activeElement === first : document.activeElement === last)
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }}
    >
      <div className="notice-head">
        <img src={icon} alt="" width={42} height={42} />
        {badge && <span>{badge}</span>}
        {closable && (
          <button type="button" className="notice-close" aria-label="关闭" onClick={close}>
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="m4 4 8 8M4 12l8-8" />
            </svg>
          </button>
        )}
      </div>
      <h2 id={heading}>{title}</h2>
      <div className="notice-body">{children}</div>
      {(actions || closable) && (
        <div className="notice-actions">
          {actions ?? (
            <button type="button" className="btn btn-primary" onClick={close}>
              知道了
            </button>
          )}
        </div>
      )}
    </dialog>,
    document.body,
  );
}
