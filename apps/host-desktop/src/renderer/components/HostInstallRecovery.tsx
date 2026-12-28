import { useState } from 'react';
import { hostInstallRecovery } from '../../shared/host-install.js';

export function HostInstallRecovery({
  code,
  version,
  expanded,
}: {
  code: string;
  version: string | undefined;
  expanded: boolean;
}) {
  const recovery = hostInstallRecovery(window.hostDesktop.platform, version, code);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  async function copyPrompt() {
    try {
      const result = await window.hostDesktop.copyTextToClipboard(recovery.prompt);
      setCopyState(result.copied ? 'copied' : 'failed');
    } catch {
      setCopyState('failed');
    }
  }
  return (
    <section className="banner banner-warn host-install-recovery" aria-label="Host 安装帮助">
      <div role="status">
        <strong>本机 Host 安装未完成</strong>（{recovery.code}）<div>{recovery.detail}</div>
      </div>
      <div className="host-install-actions">
        <span>
          仍无法安装时，复制提示词，粘贴到本机 Codex、Antigravity 或 EasyWork 对话中发送。
        </span>
        <button
          type="button"
          className="btn btn-sm"
          data-action="copy-host-install-prompt"
          onClick={() => void copyPrompt()}
        >
          {copyState === 'copied' ? '已复制提示词' : '复制提示词给 Agent 处理'}
        </button>
      </div>
      <details open={expanded || copyState === 'failed'}>
        <summary>
          {copyState === 'failed' ? '复制失败，请手动选中并复制下方提示词' : '查看修复提示词'}
        </summary>
        <pre className="setup-prompt-pre">{recovery.prompt}</pre>
      </details>
    </section>
  );
}
