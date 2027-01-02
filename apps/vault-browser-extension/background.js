// Agent Hub Password Vault MV3 Background Service Worker
// Communicates strictly via Native Messaging (never localhost HTTP) using X25519 + HKDF + AES-256-GCM.

const NM_HOST = 'com.bcai.agenthub.vault';
const STORAGE_KEY = 'agentHubVaultPairingV1';

function toBase64(bytes) {
  let bin = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}

function fromBase64(b64) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

function sendNative(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(NM_HOST, message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message || 'Native messaging failed'));
        return;
      }
      resolve(response || { ok: false, errorCode: 'EMPTY_RESPONSE' });
    });
  });
}

async function loadPairing() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return data[STORAGE_KEY] || null;
}

async function savePairing(pairing) {
  await chrome.storage.local.set({ [STORAGE_KEY]: pairing });
}

async function clearPairing() {
  await chrome.storage.local.remove(STORAGE_KEY);
}

async function pairWithCode(pairingCode) {
  const code = String(pairingCode || '').trim();
  if (!/^\d{6}$/.test(code)) {
    throw new Error('请输入 6 位数字配对码');
  }
  const kp = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const clientSpki = await crypto.subtle.exportKey('spki', kp.publicKey);
  const resp = await sendNative({
    action: 'pair',
    pairingCode: code,
    clientPublicKeySpkiBase64: toBase64(clientSpki),
    browserName: navigator.userAgent.includes('Edg/')
      ? 'Microsoft Edge'
      : navigator.userAgent.includes('Firefox')
        ? 'Firefox'
        : 'Chromium Browser',
  });
  if (!resp || !resp.ok) {
    throw new Error(resp?.message || resp?.errorCode || '配对失败');
  }
  const serverPub = await crypto.subtle.importKey(
    'spki',
    fromBase64(resp.serverPublicKeySpkiBase64),
    { name: 'X25519' },
    false,
    [],
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'X25519', public: serverPub },
    kp.privateKey,
    256,
  );
  const hkdfKey = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveBits']);
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode(code),
      info: new TextEncoder().encode('agent-hub-vault-nm-pair-v1'),
    },
    hkdfKey,
    256,
  );
  const pairing = {
    clientId: resp.clientId,
    sharedKeyBase64: toBase64(derivedBits),
    nonce: 0,
  };
  await savePairing(pairing);
  return { ok: true, clientId: resp.clientId };
}

async function sendEncryptedOp(innerPayload) {
  const pairing = await loadPairing();
  if (!pairing) {
    return { ok: false, errorCode: 'NOT_PAIRED' };
  }
  const key = await crypto.subtle.importKey(
    'raw',
    fromBase64(pairing.sharedKeyBase64),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
  const nonce = (pairing.nonce || 0) + 1;
  pairing.nonce = nonce;
  await savePairing(pairing);

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`${pairing.clientId}|${nonce}`);
  const plain = new TextEncoder().encode(JSON.stringify(innerPayload));
  const encryptedBuf = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      key,
      plain,
    ),
  );
  const ciphertext = encryptedBuf.slice(0, encryptedBuf.length - 16);
  const tag = encryptedBuf.slice(encryptedBuf.length - 16);

  const resp = await sendNative({
    action: 'encrypted',
    clientId: pairing.clientId,
    nonce,
    iv: toBase64(iv),
    tag: toBase64(tag),
    ciphertext: toBase64(ciphertext),
  });

  if (!resp || !resp.ok) {
    if (resp?.errorCode === 'PAIRING_REVOKED') {
      await clearPairing();
    }
    return resp || { ok: false, errorCode: 'BRIDGE_ERROR' };
  }
  if (!resp.encrypted) return resp;

  const respIv = fromBase64(resp.iv);
  const respCipher = fromBase64(resp.ciphertext);
  const respTag = fromBase64(resp.tag);
  const combined = new Uint8Array(respCipher.length + respTag.length);
  combined.set(respCipher, 0);
  combined.set(respTag, respCipher.length);
  const respAad = new TextEncoder().encode(`${pairing.clientId}|resp|${nonce}`);
  const plainResp = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: respIv, additionalData: respAad, tagLength: 128 },
    key,
    combined,
  );
  return JSON.parse(new TextDecoder().decode(plainResp));
}

function resolveTrustedOrigin(sender) {
  // Never trust content-script claimed origin; derive strictly from browser sender metadata and enforce top-frame!
  if (!sender || sender.frameId !== 0) return null;
  const rawUrl = sender.origin || sender.url || sender.tab?.url;
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:') return u.origin.toLowerCase();
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
      return u.origin.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === 'popup:status') {
        const pairing = await loadPairing();
        const ping = await sendNative({ action: 'ping' }).catch((e) => ({
          ok: false,
          errorCode: 'DESKTOP_NOT_RUNNING',
          message: e.message,
        }));
        sendResponse({ ok: true, paired: Boolean(pairing), ping });
        return;
      }
      if (message?.type === 'popup:pair') {
        const res = await pairWithCode(message.code);
        sendResponse(res);
        return;
      }
      if (message?.type === 'popup:unpair') {
        await clearPairing();
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === 'popup:generate') {
        const res = await sendEncryptedOp({ op: 'generate' });
        sendResponse(res);
        return;
      }
      if (message?.type === 'popup:queryActiveTab') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.url) {
          sendResponse({ ok: false, errorCode: 'NO_ACTIVE_TAB' });
          return;
        }
        const origin = new URL(tab.url).origin.toLowerCase();
        const res = await sendEncryptedOp({ op: 'query', origin });
        sendResponse({ ...res, tabId: tab.id, origin });
        return;
      }
      if (message?.type === 'popup:fillTab') {
        const tabId = Number(message.tabId);
        const tab = await chrome.tabs.get(tabId);
        if (!tab?.url) {
          sendResponse({ ok: false, errorCode: 'TAB_GONE' });
          return;
        }
        const origin = new URL(tab.url).origin.toLowerCase();
        const creds = await sendEncryptedOp({
          op: 'fill',
          itemId: String(message.itemId || ''),
          origin,
          includeTotp: Boolean(message.includeTotp),
        });
        if (!creds.ok) {
          sendResponse(creds);
          return;
        }
        await chrome.tabs.sendMessage(tabId, {
          type: 'content:applyCredentials',
          username: creds.username,
          password: creds.password,
          totpCode: creds.totpCode,
        });
        sendResponse({ ok: true });
        return;
      }

      // Content-script messages strictly require verified top-frame origin
      const trustedOrigin = resolveTrustedOrigin(sender);
      if (!trustedOrigin) {
        sendResponse({ ok: false, errorCode: 'UNTRUSTED_FRAME_OR_ORIGIN' });
        return;
      }

      if (message?.type === 'content:query') {
        const res = await sendEncryptedOp({ op: 'query', origin: trustedOrigin });
        sendResponse(res);
        return;
      }
      if (message?.type === 'content:fill') {
        const res = await sendEncryptedOp({
          op: 'fill',
          itemId: String(message.itemId || ''),
          origin: trustedOrigin,
          includeTotp: Boolean(message.includeTotp),
        });
        sendResponse(res);
        return;
      }
      if (message?.type === 'content:save') {
        const res = await sendEncryptedOp({
          op: 'save',
          origin: trustedOrigin,
          title: String(message.title || '').slice(0, 120),
          username: String(message.username || ''),
          password: String(message.password || ''),
        });
        sendResponse(res);
        return;
      }
      if (message?.type === 'content:generate') {
        const res = await sendEncryptedOp({ op: 'generate' });
        sendResponse(res);
        return;
      }
      sendResponse({ ok: false, errorCode: 'UNKNOWN_MESSAGE' });
    } catch (err) {
      sendResponse({ ok: false, errorCode: 'RUNTIME_ERROR', message: err?.message || String(err) });
    }
  })();
  return true;
});
