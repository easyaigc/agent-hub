interface Props {
  scanning: boolean;
  onOpenSystemSettings: () => void;
  onRescan: () => void;
  onOpenManualDiscovery: () => void;
  onClose: () => void;
}

export function LocalNetworkPermissionModal({
  scanning,
  onOpenSystemSettings,
  onRescan,
  onOpenManualDiscovery,
  onClose,
}: Props) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-network-permission-title"
      >
        <div className="modal-scroll">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <span className="pill pill-warn">需要系统授权</span>
          </div>
          <h2 id="local-network-permission-title" className="modal-title">
            开启 macOS「本地网络」权限
          </h2>
          <p className="modal-desc">
            已检测到局域网内其他电脑的 Host 广播，但当前访问被 macOS
            本地网络权限拦截，导致无法探测并核验其他电脑。
          </p>

          <div className="permission-steps">
            <div className="permission-step">
              <span className="permission-step-num">1</span>
              <div>
                <div className="permission-step-title">打开系统设置中的「本地网络」</div>
                <div className="permission-step-desc">
                  点击下方按钮直达「系统设置 → 隐私与安全性 → 本地网络」。
                </div>
              </div>
            </div>
            <div className="permission-step">
              <span className="permission-step-num">2</span>
              <div>
                <div className="permission-step-title">开启 Agent Hub Host Manager 开关</div>
                <div className="permission-step-desc">
                  打开右侧开关后回到本窗口，点击「已开启，重新扫描」即可发现局域网内的
                  Codex、Antigravity 与 EasyWork 主机。
                </div>
              </div>
            </div>
          </div>

          <div className="form-hint" style={{ marginTop: 10 }}>
            提示：如当前为未正式签名的本地开发预览包，在系统设置开启后若仍受限，可退出重开应用，或先前往「局域网发现」手动输入
            HTTPS 地址连接。
          </div>

          <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                onClose();
                onOpenManualDiscovery();
              }}
            >
              手动输入地址
            </button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn" onClick={onClose}>
                稍后
              </button>
              <button
                type="button"
                className="btn"
                disabled={scanning}
                onClick={() => {
                  onClose();
                  onRescan();
                }}
              >
                {scanning ? '扫描中…' : '已开启，重新扫描'}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-action="open-local-network-settings"
                onClick={onOpenSystemSettings}
              >
                打开系统设置
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
