/// <reference lib="dom" />
import type { RescueAction, RescueView } from './ipc-contract.js';

// Same small, dependency-free surface for the React boundary and sandbox preload.
// Keep native disclosure state and keyboard focus across progress events.
export function mountRescueView(
  root: HTMLElement,
  icon: string,
  send: (action: RescueAction) => void,
) {
  const node = <K extends keyof HTMLElementTagNameMap>(
    parent: HTMLElement,
    tag: K,
    cls: string,
    text = '',
  ) => {
    const child = document.createElement(tag);
    child.className = 'rescue-' + cls;
    child.textContent = text;
    parent.append(child);
    return child;
  };
  function button(parent: HTMLElement, action: RescueAction, label: string, cls: string) {
    const b = node(parent, 'button', cls, label);
    b.type = 'button';
    b.dataset.rescueAction = action;
    b.onclick = () => send(action);
    return b;
  }
  root.replaceChildren();
  const card = node(root, 'section', 'card');
  const header = node(card, 'header', 'hero');
  const brand = node(header, 'div', 'brand');
  const image = node(brand, 'img', 'icon');
  image.alt = '';
  image.src = icon;
  node(brand, 'span', 'warning', '!').setAttribute('aria-hidden', 'true');
  const heading = node(header, 'h1', 'title', '管理器遇到问题');
  const guidance = node(header, 'p', 'desc');
  const safe = node(card, 'div', 'safe', '独立 Host 后台服务与设备配对不受影响');
  const shield = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  shield.setAttribute('viewBox', '0 0 24 24');
  shield.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(shield.namespaceURI, 'path');
  path.setAttribute(
    'd',
    'M12 2 3.5 5.5V11c0 5 4 9 8.5 11 4.5-2 8.5-6 8.5-11V5.5L12 2ZM8 12l3 3 5-6',
  );
  shield.append(path);
  safe.prepend(shield);
  const panel = node(card, 'section', 'update-panel');
  panel.setAttribute('aria-label', '救援更新');
  const row = node(panel, 'div', 'row');
  const status = node(row, 'strong', 'status', '正在检查更新…');
  status.setAttribute('role', 'status');
  const release = button(row, 'release', '查看发布页 ↗', 'link');
  release.dataset.testid = 'rescue-open-release';
  const desc = node(panel, 'div', 'description');
  const meter = node(panel, 'progress', 'progress');
  meter.max = 100;
  meter.hidden = true;
  meter.setAttribute('aria-label', '救援更新进度');
  const tools = node(card, 'div', 'tools');
  const details = node(tools, 'details', 'details');
  node(details, 'summary', 'summary', '技术详情');
  const diagnostic = node(details, 'pre', 'diagnostic');
  const shortcuts = node(tools, 'div', 'shortcuts');
  button(shortcuts, 'copy', '复制诊断', 'link');
  button(shortcuts, 'directory', '打开更新目录', 'link');
  const feedback = node(card, 'div', 'feedback');
  feedback.setAttribute('role', 'status');
  const actions = node(card, 'footer', 'actions');
  let previous = '';
  return (view: RescueView) => {
    heading.textContent = view.heading;
    guidance.textContent = view.guidance;
    panel.dataset.tone = view.tone;
    if (status.textContent !== view.status) status.textContent = view.status;
    desc.textContent = view.description;
    meter.hidden = view.progress === undefined;
    if (view.progress == null) meter.removeAttribute('value');
    else meter.value = view.progress;
    release.textContent = view.releaseLabel + ' ↗';
    release.hidden = view.actions.some((a) => a.id === 'release');
    diagnostic.textContent = view.diagnostic;
    if (feedback.textContent !== view.feedback) feedback.textContent = view.feedback;
    const signature = JSON.stringify(view.actions);
    if (previous === signature) return;
    previous = signature;
    const focused = actions.contains(document.activeElement);
    actions.replaceChildren();
    for (const action of view.actions) {
      const b = button(actions, action.id, action.label, action.primary ? 'primary' : 'secondary');
      if (action.id === 'check') b.dataset.testid = 'rescue-recheck-update';
      if (action.id === 'reload') b.dataset.testid = 'rescue-reload-ui';
      if (action.id === 'download' || action.id === 'install')
        b.dataset.testid = 'rescue-update-install';
    }
    if (focused) (actions.querySelector('button') ?? release).focus({ preventScroll: true });
  };
}
