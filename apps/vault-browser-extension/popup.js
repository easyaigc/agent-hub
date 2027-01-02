const app = document.getElementById('app');
const pill = document.getElementById('status-pill');

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function render() {
  const status = await chrome.runtime.sendMessage({ type: 'popup:status' });
  if (!status?.ok || !status.ping?.ok) {
    pill.textContent = '桌面端未连接';
    pill.className = 'pill err';
    app.innerHTML = `<div class="card">
      <div style="font-weight:600">未连接到 Agent Hub Host Manager</div>
      <div class="sub" style="margin-top:4px">请先启动桌面管理器，并在「设置 → 密码箱」点击「注册 / 修复浏览器通道」。</div>
    </div>`;
    return;
  }

  if (!status.paired) {
    pill.textContent = '待配对';
    pill.className = 'pill';
    app.innerHTML = `<div class="card">
      <div style="font-weight:600">与桌面端密码箱双向配对</div>
      <div class="sub" style="margin:4px 0 8px">在桌面端「设置 → 密码箱」点击「生成 6 位配对码」后输入下方：</div>
      <input id="pair-code" type="text" maxlength="6" placeholder="输入 6 位配对码" />
      <div id="pair-err" class="sub" style="color:#b42318;margin-top:4px"></div>
      <button id="pair-btn" class="primary" style="width:100%;margin-top:8px">完成加密配对</button>
    </div>`;
    document.getElementById('pair-btn').onclick = async () => {
      const code = document.getElementById('pair-code').value;
      const res = await chrome.runtime.sendMessage({ type: 'popup:pair', code });
      if (res?.ok) render();
      else document.getElementById('pair-err').textContent = res?.message || '配对失败';
    };
    return;
  }

  if (status.ping.locked) {
    pill.textContent = '已锁定';
    pill.className = 'pill';
    app.innerHTML = `<div class="card">
      <div style="font-weight:600">密码箱已锁定</div>
      <div class="sub" style="margin-top:4px">请在 Agent Hub Host Manager 桌面端解锁密码箱后重新打开此弹窗。</div>
    </div>`;
    return;
  }

  pill.textContent = '已连接';
  pill.className = 'pill ok';
  const q = await chrome.runtime.sendMessage({ type: 'popup:queryActiveTab' });
  const list = [...(q?.exactMatches || []), ...(q?.recommendedMatches || [])];
  const itemsHtml =
    list.length === 0
      ? '<div class="sub">当前站点暂无已保存账号。</div>'
      : list
          .map(
            (it) => `<div class="row">
        <div style="min-width:0">
          <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(it.title)}</div>
          <div class="sub">${esc(it.username || '无用户名')}</div>
        </div>
        <button class="primary" data-fill="${esc(it.id)}" data-totp="${it.hasTotp ? '1' : '0'}">回填</button>
      </div>`,
          )
          .join('');

  app.innerHTML = `
    <div class="card">
      <div class="sub" style="margin-bottom:6px">当前站点：${esc(q?.origin || '不支持的页面')}</div>
      ${itemsHtml}
    </div>
    <div style="display:flex;gap:6px">
      <button id="gen-btn" style="flex:1">⚡ 生成强密码并复制</button>
      <button id="unpair-btn">断开配对</button>
    </div>
    <div id="pop-msg" class="sub"></div>
  `;

  app.querySelectorAll('[data-fill]').forEach((btn) => {
    btn.onclick = async () => {
      const r = await chrome.runtime.sendMessage({
        type: 'popup:fillTab',
        tabId: q.tabId,
        itemId: btn.getAttribute('data-fill'),
        includeTotp: btn.getAttribute('data-totp') === '1',
      });
      document.getElementById('pop-msg').textContent = r?.ok
        ? '已自动回填当前页面'
        : r?.errorCode || '回填失败';
      if (r?.ok) window.close();
    };
  });

  document.getElementById('gen-btn').onclick = async () => {
    const r = await chrome.runtime.sendMessage({ type: 'popup:generate' });
    if (r?.ok && r.password) {
      await navigator.clipboard.writeText(r.password);
      document.getElementById('pop-msg').textContent = '已生成 20 位强密码并复制到剪贴板';
    }
  };
  document.getElementById('unpair-btn').onclick = async () => {
    await chrome.runtime.sendMessage({ type: 'popup:unpair' });
    render();
  };
}

void render();
