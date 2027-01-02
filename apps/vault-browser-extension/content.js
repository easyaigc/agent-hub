// Agent Hub Password Vault Content Script
// - Runs ONLY in top-level window (never auto-fills cross-origin iframes)
// - Renders inline autofill dropdown & save prompt inside Closed Shadow DOM
// - Uses native HTMLInputElement value setter + input/change events for React/Vue compatibility

(() => {
  if (window !== window.top) return;

  const nativeValueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;

  function isVisibleInput(el) {
    if (!el || el.disabled || el.readOnly) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 20 && rect.height >= 14;
  }

  function setControlledValue(input, value) {
    if (!input || typeof value !== 'string') return;
    input.focus();
    if (nativeValueSetter) {
      nativeValueSetter.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  function findCredentialInputs(anchorInput) {
    const scope = anchorInput?.form || document;
    const inputs = [...scope.querySelectorAll('input')].filter(isVisibleInput);
    const passwordInput =
      inputs.find((el) => el.type === 'password') ||
      [...document.querySelectorAll('input[type="password"]')].find(isVisibleInput) ||
      null;

    const usernameInput =
      inputs.find((el) => {
        if (el === passwordInput) return false;
        const t = (el.type || 'text').toLowerCase();
        if (!['text', 'email', 'tel'].includes(t)) return false;
        const ac = (el.autocomplete || '').toLowerCase();
        const hint = `${el.name} ${el.id} ${el.placeholder}`.toLowerCase();
        return (
          ac.includes('username') ||
          ac.includes('email') ||
          /(user|email|account|login|phone|账号|邮箱|用户名)/.test(hint)
        );
      }) ||
      inputs.find(
        (el) =>
          el !== passwordInput && ['text', 'email'].includes((el.type || 'text').toLowerCase()),
      ) ||
      null;

    const totpInput =
      inputs.find((el) => {
        if (el === passwordInput || el === usernameInput) return false;
        const ac = (el.autocomplete || '').toLowerCase();
        const hint = `${el.name} ${el.id} ${el.placeholder}`.toLowerCase();
        return ac === 'one-time-code' || /(totp|otp|2fa|code|验证码)/.test(hint);
      }) || null;

    return { usernameInput, passwordInput, totpInput };
  }

  // Closed Shadow DOM host for inline dropdown + save prompt
  let shadowHost = null;
  let shadowRoot = null;
  let activeMenuAnchor = null;

  function ensureShadowOverlay() {
    if (shadowRoot) return shadowRoot;
    shadowHost = document.createElement('div');
    shadowHost.style.position = 'fixed';
    shadowHost.style.inset = '0';
    shadowHost.style.pointerEvents = 'none';
    shadowHost.style.zIndex = '2147483647';
    document.documentElement.appendChild(shadowHost);
    shadowRoot = shadowHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .ah-pop { position: fixed; pointer-events: auto; background: #fff; color: #1d1d1f; border: 1px solid rgba(0,0,0,0.14); border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,0.18); font: 12.5px/1.4 -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif; width: 280px; overflow: hidden; }
      .ah-head { padding: 7px 10px; background: #f5f5f7; border-bottom: 1px solid rgba(0,0,0,0.08); font-size: 11.5px; color: #6e6e73; display: flex; justify-content: space-between; align-items: center; }
      .ah-item { width: 100%; border: none; background: #fff; text-align: left; padding: 8px 10px; cursor: pointer; display: block; border-bottom: 1px solid rgba(0,0,0,0.05); }
      .ah-item:hover { background: #eef6ff; }
      .ah-title { font-weight: 600; color: #1d1d1f; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ah-sub { font-size: 11.5px; color: #6e6e73; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ah-save { position: fixed; top: 14px; right: 14px; pointer-events: auto; width: 320px; background: #fff; color: #1d1d1f; border: 1px solid rgba(0,0,0,0.14); border-radius: 12px; box-shadow: 0 14px 36px rgba(0,0,0,0.2); padding: 12px; font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif; }
      .ah-btns { display: flex; justify-content: flex-end; gap: 6px; margin-top: 10px; }
      .ah-btn { border: 1px solid rgba(0,0,0,0.15); background: #fff; border-radius: 7px; padding: 5px 10px; cursor: pointer; font-size: 12px; }
      .ah-btn.primary { background: #0071e3; color: #fff; border-color: #0071e3; font-weight: 600; }
    `;
    shadowRoot.appendChild(style);
    return shadowRoot;
  }

  function closeDropdown() {
    if (!shadowRoot) return;
    shadowRoot.querySelectorAll('.ah-pop').forEach((n) => n.remove());
    activeMenuAnchor = null;
  }

  async function openInlineDropdown(anchor) {
    closeDropdown();
    activeMenuAnchor = anchor;
    const res = await chrome.runtime.sendMessage({ type: 'content:query' });
    if (!res || !res.ok) return;
    const entries = [...(res.exactMatches || []), ...(res.recommendedMatches || [])];
    if (entries.length === 0) return;

    const root = ensureShadowOverlay();
    const rect = anchor.getBoundingClientRect();
    const pop = document.createElement('div');
    pop.className = 'ah-pop';
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - 290, rect.left))}px`;
    pop.style.top = `${Math.min(window.innerHeight - 160, rect.bottom + 6)}px`;

    const head = document.createElement('div');
    head.className = 'ah-head';
    head.textContent = `Agent Hub 密码箱 · ${entries.length} 条匹配`;
    pop.appendChild(head);

    for (const entry of entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ah-item';
      const t = document.createElement('div');
      t.className = 'ah-title';
      t.textContent = entry.title;
      const s = document.createElement('div');
      s.className = 'ah-sub';
      s.textContent = entry.username || '点击回填密码';
      btn.appendChild(t);
      btn.appendChild(s);
      btn.addEventListener('click', async () => {
        closeDropdown();
        const creds = await chrome.runtime.sendMessage({
          type: 'content:fill',
          itemId: entry.id,
          includeTotp: Boolean(entry.hasTotp),
        });
        if (!creds || !creds.ok) return;
        const fields = findCredentialInputs(anchor);
        if (fields.usernameInput && creds.username)
          setControlledValue(fields.usernameInput, creds.username);
        if (fields.passwordInput && creds.password)
          setControlledValue(fields.passwordInput, creds.password);
        if (fields.totpInput && creds.totpCode)
          setControlledValue(fields.totpInput, creds.totpCode);
      });
      pop.appendChild(btn);
    }
    root.appendChild(pop);
  }

  function showSavePrompt(username, password) {
    const root = ensureShadowOverlay();
    root.querySelectorAll('.ah-save').forEach((n) => n.remove());
    const card = document.createElement('div');
    card.className = 'ah-save';
    const title = document.createElement('div');
    title.style.fontWeight = '600';
    title.textContent = '保存到 Agent Hub 密码箱？';
    const sub = document.createElement('div');
    sub.style.color = '#6e6e73';
    sub.style.marginTop = '4px';
    sub.textContent = `${location.hostname}${username ? ` · ${username}` : ''}`;
    const btns = document.createElement('div');
    btns.className = 'ah-btns';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ah-btn';
    cancelBtn.textContent = '暂不';
    cancelBtn.onclick = () => card.remove();
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ah-btn primary';
    saveBtn.textContent = '保存';
    saveBtn.onclick = async () => {
      await chrome.runtime.sendMessage({
        type: 'content:save',
        title: document.title || location.hostname,
        username,
        password,
      });
      card.remove();
    };
    btns.appendChild(cancelBtn);
    btns.appendChild(saveBtn);
    card.appendChild(title);
    card.appendChild(sub);
    card.appendChild(btns);
    root.appendChild(card);
  }

  // Trigger inline menu on explicit focus/click into password or username input
  document.addEventListener('focusin', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (!isVisibleInput(target)) return;
    if (
      target.type === 'password' ||
      target.autocomplete === 'username' ||
      target.type === 'email'
    ) {
      void openInlineDropdown(target);
    }
  });

  document.addEventListener('mousedown', (ev) => {
    if (activeMenuAnchor && ev.target !== activeMenuAnchor && ev.target !== shadowHost) {
      closeDropdown();
    }
  });

  // Detect form submission to offer saving new/updated credentials
  document.addEventListener(
    'submit',
    (ev) => {
      const form = ev.target;
      if (!(form instanceof HTMLFormElement)) return;
      const fields = findCredentialInputs(form.querySelector('input[type="password"]'));
      if (fields.passwordInput && fields.passwordInput.value) {
        const u = fields.usernameInput ? fields.usernameInput.value.trim() : '';
        const p = fields.passwordInput.value;
        showSavePrompt(u, p);
      }
    },
    true,
  );

  // Accept explicit popup-triggered credential fill
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'content:applyCredentials') {
      const fields = findCredentialInputs(null);
      if (fields.usernameInput && msg.username)
        setControlledValue(fields.usernameInput, msg.username);
      if (fields.passwordInput && msg.password)
        setControlledValue(fields.passwordInput, msg.password);
      if (fields.totpInput && msg.totpCode) setControlledValue(fields.totpInput, msg.totpCode);
      sendResponse({ ok: true });
    }
  });
})();
