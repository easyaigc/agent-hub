import { StrictMode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { HostDesktopApi } from '../shared/ipc-contract.js';
import { App } from './App.js';
import { UpdateRescueBoundary } from './components/UpdateRescueBoundary.js';
import './styles.css';

declare global {
  interface Window {
    hostDesktop: HostDesktopApi;
  }
}

// This only reports a painted shell. App owns the independent post-bootstrap
// confirmation for the updater; a boundary unmount cancels this signal.
function PaintedApp() {
  useLayoutEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => window.hostDesktop.reportRendererSurface('app'));
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return <App />;
}

// Drive thin global scrollbars via explicit DOM classes so Chromium reliably repaints
// scrollbar layers on pointer enter/leave and active scroll without ghosting.
const scrollFadeTimers = new WeakMap<Element, number>();
let hoveredScrollContainer: Element | null = null;

function isScrollableElement(el: Element): boolean {
  const style = window.getComputedStyle(el);
  const canScrollY =
    (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
    el.scrollHeight > el.clientHeight + 1;
  const canScrollX =
    (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
    el.scrollWidth > el.clientWidth + 1;
  return canScrollY || canScrollX;
}

function findScrollableAncestor(start: EventTarget | null): Element | null {
  let node: Node | null = start instanceof Node ? start : null;
  while (node) {
    if (node instanceof Element && isScrollableElement(node)) {
      return node;
    }
    node = node.parentNode;
  }
  return null;
}

function onHoveredContainerLeave(): void {
  setHoveredScrollContainer(null);
}

function setHoveredScrollContainer(next: Element | null): void {
  if (hoveredScrollContainer === next) return;
  if (hoveredScrollContainer) {
    hoveredScrollContainer.removeEventListener('mouseleave', onHoveredContainerLeave);
    hoveredScrollContainer.classList.remove('is-scrollbar-visible');
  }
  hoveredScrollContainer = next;
  if (hoveredScrollContainer) {
    hoveredScrollContainer.classList.add('is-scrollbar-visible');
    hoveredScrollContainer.addEventListener('mouseleave', onHoveredContainerLeave);
  }
}

document.addEventListener(
  'mousemove',
  (event) => {
    setHoveredScrollContainer(findScrollableAncestor(event.target));
  },
  { capture: true, passive: true },
);

document.addEventListener(
  'pointerleave',
  () => {
    setHoveredScrollContainer(null);
  },
  { passive: true },
);

document.documentElement.addEventListener(
  'mouseleave',
  () => {
    setHoveredScrollContainer(null);
  },
  { passive: true },
);

window.addEventListener(
  'blur',
  () => {
    setHoveredScrollContainer(null);
  },
  { passive: true },
);

document.addEventListener(
  'scroll',
  (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    target.classList.add('is-scrolling');
    const prev = scrollFadeTimers.get(target);
    if (prev !== undefined) window.clearTimeout(prev);
    scrollFadeTimers.set(
      target,
      window.setTimeout(() => {
        target.classList.remove('is-scrolling');
        scrollFadeTimers.delete(target);
      }, 700),
    );
  },
  { capture: true, passive: true },
);

const root = document.getElementById('root');
if (root) {
  createRoot(root, {
    onUncaughtError: () => window.hostDesktop?.reportRendererSurface('failed'),
  }).render(
    <StrictMode>
      <UpdateRescueBoundary>
        <PaintedApp />
      </UpdateRescueBoundary>
    </StrictMode>,
  );
} else {
  window.hostDesktop?.reportRendererSurface('failed');
}
