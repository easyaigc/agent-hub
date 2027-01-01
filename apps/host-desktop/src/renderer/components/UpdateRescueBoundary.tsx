import { Component, useLayoutEffect, useRef, type ReactNode } from 'react';
import { mountRescueView } from '../../shared/rescue-view.js';
import icon from '../assets/agent-hub-icon.png';

function RescueScreen() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const api = window.hostDesktop;
    const draw = mountRescueView(ref.current!, icon, api.rescueAction);
    const off = api.onRescueView((view) => {
      try {
        draw(view);
      } catch {
        api.reportRendererSurface('failed');
      }
    });
    api.reportRendererSurface('rescue');
    return off;
  }, []);
  return <div ref={ref} className="rescue-screen" data-testid="renderer-update-rescue-boundary" />;
}

export class UpdateRescueBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? <RescueScreen /> : this.props.children;
  }
}
