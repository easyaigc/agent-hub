import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '..');
const vaultCorePath = join(repoRoot, 'apps/host-desktop/dist/main/vault-core/index.js');
const vaultCoreUrl = pathToFileURL(vaultCorePath).href;
const toolboxRegistryUrl = pathToFileURL(
  join(repoRoot, 'apps/host-desktop/dist/shared/toolbox-registry.js'),
).href;
const redactionUrl = pathToFileURL(
  join(repoRoot, 'apps/host-desktop/dist/shared/redaction.js'),
).href;
const nmServerUrl = pathToFileURL(
  join(repoRoot, 'apps/host-desktop/dist/main/vault-nm-server.js'),
).href;
const trayIconUrl = pathToFileURL(join(repoRoot, 'apps/host-desktop/dist/main/tray-icon.js')).href;
const localAppsUrl = pathToFileURL(
  join(repoRoot, 'apps/host-desktop/dist/main/local-apps.js'),
).href;
const vaultTypesUrl = pathToFileURL(
  join(repoRoot, 'apps/host-desktop/dist/shared/vault-types.js'),
).href;

const vaultCore = await import(vaultCoreUrl);
const toolboxRegistry = await import(toolboxRegistryUrl);
const redaction = await import(redactionUrl);
const {
  CHROMIUM_ALLOWED_EXTENSION_IDS,
  CHROMIUM_EXTENSION_ID,
  CHROMIUM_STORE_EXTENSION_ID,
  VaultNativeMessagingServer,
} = await import(nmServerUrl);
const { buildTrayIconPngBuffer } = await import(trayIconUrl);
const {
  inspectPickedLocalAppPath,
  isSelectableWindowsExeName,
  listInstalledLocalApps,
  parseMacInfoPlistXml,
} = await import(localAppsUrl);
const { formatQuickFillShortcutLabel } = await import(vaultTypesUrl);

function encodeNativeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function decodeNativeFrame(buf) {
  assert.ok(buf.length >= 4, 'Native frame must be at least 4 bytes');
  const len = buf.readUInt32LE(0);
  assert.equal(buf.length, 4 + len, 'Frame byte length mismatch');
  return JSON.parse(buf.subarray(4).toString('utf8'));
}

describe('Password Vault Core & Security Invariants', () => {
  it('encrypts/decrypts with scrypt + AES-256-GCM and rejects tampering & bad KDF params', async () => {
    const kdf = vaultCore.createDefaultKdfParams();
    const key = await vaultCore.deriveVaultKey('Correct-Horse-Battery-99!', kdf);
    const payload = {
      schemaVersion: 1,
      vaultId: 'vault-test-12345678',
      createdAt: '2027-01-02T00:00:00.000Z',
      updatedAt: '2027-01-02T00:00:00.000Z',
      settings: { ...vaultCore.DEFAULT_VAULT_SETTINGS },
      items: [],
    };
    const env = vaultCore.encryptVaultPayloadWithKey({
      payload,
      vaultKey: key,
      kdf,
      revision: 1,
    });
    const decrypted = vaultCore.decryptVaultEnvelopeWithKey(env, key);
    assert.equal(decrypted.vaultId, payload.vaultId);
    vaultCore.wipeBuffer(key);

    // Wrong password rejected
    await assert.rejects(
      () => vaultCore.decryptVaultEnvelopeWithPassword(env, 'Wrong-Password!'),
      (err) => err?.code === 'AUTH_FAILED',
    );

    // Header AAD tampering (revision changed) rejected
    const tamperedHeader = { ...env, revision: 2 };
    await assert.rejects(
      () => vaultCore.decryptVaultEnvelopeWithPassword(tamperedHeader, 'Correct-Horse-Battery-99!'),
      (err) => err?.code === 'AUTH_FAILED',
    );

    // Auth tag tampering rejected
    const badTag = Buffer.from(env.tag, 'base64');
    badTag[0] ^= 0xff;
    await assert.rejects(
      () =>
        vaultCore.decryptVaultEnvelopeWithPassword(
          { ...env, tag: badTag.toString('base64') },
          'Correct-Horse-Battery-99!',
        ),
      (err) => err?.code === 'AUTH_FAILED',
    );

    // DoS KDF params rejected before derivation
    assert.throws(
      () => vaultCore.validateKdfParams({ ...kdf, N: 1 << 20 }),
      (err) => err?.code === 'INVALID_KDF_PARAMS',
    );
  });

  it('runs scrypt KDF + AES-256-GCM inside real Electron 45 runtime', () => {
    const electronBin =
      process.env.HOST_DESKTOP_ELECTRON_BIN ||
      (process.platform === 'win32'
        ? join(repoRoot, 'apps/host-desktop/node_modules/electron/dist/electron.exe')
        : join(
            repoRoot,
            'apps/host-desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
          ));
    if (!existsSync(electronBin)) return;

    const script = `
      import(${JSON.stringify(vaultCoreUrl)}).then(async (vc) => {
        const kdf = vc.createDefaultKdfParams();
        const key = await vc.deriveVaultKey('Electron45-Vault-Pass!2027', kdf);
        const env = vc.encryptVaultPayloadWithKey({
          payload: {
            schemaVersion: 1,
            vaultId: 'electron-vault-0001',
            createdAt: '2027-01-02T00:00:00.000Z',
            updatedAt: '2027-01-02T00:00:00.000Z',
            settings: { ...vc.DEFAULT_VAULT_SETTINGS },
            items: [],
          },
          vaultKey: key,
          kdf,
          revision: 1,
        });
        const out = await vc.decryptVaultEnvelopeWithPassword(env, 'Electron45-Vault-Pass!2027');
        console.log(JSON.stringify({ ok: true, vaultId: out.payload.vaultId, node: process.versions.node }));
      });
    `;
    const stdout = execFileSync(electronBin, ['--input-type=module', '-e', script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    const lastLine = stdout.trim().split(/\r?\n/).pop() ?? '';
    const parsed = JSON.parse(lastLine);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.vaultId, 'electron-vault-0001');
  });

  it('generates rule-compliant CSPRNG passwords & passphrases and scores strength', () => {
    const pwd = vaultCore.generateRandomPassword({
      length: 24,
      uppercase: true,
      lowercase: true,
      digits: true,
      symbols: true,
      excludeAmbiguous: true,
    });
    assert.equal(pwd.length, 24);
    assert.match(pwd, /[A-Z]/);
    assert.match(pwd, /[a-z]/);
    assert.match(pwd, /[0-9]/);
    assert.match(pwd, /[!@#$%^&*\-_=+?]/);
    assert.doesNotMatch(pwd, /[0O1lI]/);

    assert.throws(() =>
      vaultCore.generateRandomPassword({
        length: 16,
        uppercase: false,
        lowercase: false,
        digits: false,
        symbols: false,
        excludeAmbiguous: false,
      }),
    );

    const phrase = vaultCore.generatePassphrase({
      wordCount: 4,
      separator: '-',
      capitalize: true,
      includeNumber: true,
    });
    assert.equal(phrase.split('-').length, 5);

    const weakScore = vaultCore.estimatePasswordStrength('12345678');
    const strongScore = vaultCore.estimatePasswordStrength(pwd);
    assert.ok(weakScore.score <= 1);
    assert.ok(strongScore.score >= 3);
  });

  it('matches RFC 6238 SHA-1 TOTP test vector and parses otpauth:// URIs', () => {
    // RFC 6238 test secret = ASCII "12345678901234567890" -> Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    // At T = 59s, RFC 6238 8-digit SHA-1 value is 94287082 -> 6-digit is 287082
    const t59 = vaultCore.generateTotpCode(secret, 59_000);
    assert.equal(t59.code, '287082');
    assert.equal(t59.remainingSeconds, 1);

    const uriRes = vaultCore.generateTotpCode(
      `otpauth://totp/GitHub:dev@bcai.cn?secret=${secret}&digits=8&period=30&algorithm=SHA1`,
      59_000,
    );
    assert.equal(uriRes.code, '94287082');
    assert.equal(uriRes.issuer, 'GitHub');
  });

  it('enforces exact HTTPS origin, private-domain PSL isolation, and excludes soft-deleted entries', () => {
    const baseItem = (overrides) => ({
      id: 'id-1',
      category: 'web',
      title: 'Test',
      favorite: false,
      username: 'u',
      password: 'Strong#Password!2027',
      urls: [],
      apps: [],
      autoTypeSequence: vaultCore.DEFAULT_AUTO_TYPE_SEQUENCE,
      notes: '',
      tags: [],
      passwordHistory: [],
      createdAt: '2027-01-02T00:00:00.000Z',
      updatedAt: '2027-01-02T00:00:00.000Z',
      ...overrides,
    });

    const items = [
      baseItem({ id: 'gh', urls: [{ url: 'https://github.com/login', matchMode: 'origin' }] }),
      baseItem({ id: 'ghio-a', urls: [{ url: 'https://alice.github.io', matchMode: 'origin' }] }),
      baseItem({
        id: 'deleted-gh',
        urls: [{ url: 'https://github.com', matchMode: 'origin' }],
        deletedAt: '2027-01-02T00:00:00.000Z',
      }),
      baseItem({
        id: 'navicat',
        category: 'app',
        apps: [
          {
            platform: 'darwin',
            appIdentifier: 'com.premiumsoft.NavicatPremium',
            displayName: 'Navicat',
          },
        ],
      }),
    ];

    // Exact HTTPS origin match (excludes soft-deleted)
    const m1 = vaultCore.matchVaultItemsForOrigin(items, 'https://github.com');
    assert.deepEqual(
      m1.exactMatches.map((i) => i.id),
      ['gh'],
    );
    // HTTP downgrade rejected
    const mHttp = vaultCore.matchVaultItemsForOrigin(items, 'http://github.com');
    assert.equal(mHttp, null);
    // Phishing domain rejected
    const mPhish = vaultCore.matchVaultItemsForOrigin(items, 'https://evil-github.com');
    assert.equal(mPhish.exactMatches.length, 0);
    assert.equal(mPhish.recommendedMatches.length, 0);
    // Private-domain PSL isolation: bob.github.io MUST NOT match alice.github.io
    const mPrivate = vaultCore.matchVaultItemsForOrigin(items, 'https://bob.github.io');
    assert.equal(mPrivate.exactMatches.length, 0);
    assert.equal(mPrivate.recommendedMatches.length, 0);
    // Subdomain recommendation
    const mSub = vaultCore.matchVaultItemsForOrigin(items, 'https://gist.github.com');
    assert.equal(mSub.exactMatches.length, 0);
    assert.deepEqual(
      mSub.recommendedMatches.map((i) => i.id),
      ['gh'],
    );
    // App match
    const appMatches = vaultCore.matchVaultItemsForApp(items, {
      platform: 'darwin',
      pid: 123,
      appIdentifier: 'com.premiumsoft.NavicatPremium',
      appName: 'Navicat',
      windowTitle: 'Connect',
    });
    assert.deepEqual(
      appMatches.map((i) => i.id),
      ['navicat'],
    );
  });

  it('imports Chrome CSV and Bitwarden JSON cleanly and redacts vault secrets', () => {
    const csv =
      'name,url,username,password,note\nGitHub,https://github.com,alice,P@ssw0rd!2027,work\n';
    const imported = vaultCore.importVaultData(csv, 'auto');
    assert.equal(imported.detectedFormat, 'chrome-csv');
    assert.equal(imported.items.length, 1);
    assert.equal(imported.items[0].username, 'alice');

    const bwJson = JSON.stringify({
      items: [
        {
          name: 'Aliyun',
          login: {
            username: 'ops@bcai.cn',
            password: 'Bw#Password!99',
            totp: 'JBSWY3DPEHPK3PXP',
            uris: [{ uri: 'https://signin.aliyun.com' }],
          },
        },
      ],
    });
    const bw = vaultCore.importVaultData(bwJson, 'auto');
    assert.equal(bw.detectedFormat, 'bitwarden-json');
    assert.equal(bw.items.length, 1);
    assert.equal(bw.items[0].totpSecret, 'JBSWY3DPEHPK3PXP');

    // Redaction check (preserve https://, strip otpauth:// & secret keys)
    const redacted = redaction.redactDiagnosticText(
      'https://github.com failed otpauth://totp/x?secret=JBSWY3DPEHPK3PXP masterPassword=SuperSecret123',
    );
    assert.ok(redacted.includes('https://github.com'));
    assert.ok(!redacted.includes('JBSWY3DPEHPK3PXP'));
    assert.ok(!redacted.includes('SuperSecret123'));

    // Toolbox registry check
    assert.equal(toolboxRegistry.isKnownDesktopToolId('file-transfer'), true);
    assert.equal(toolboxRegistry.isKnownDesktopToolId('password-vault'), true);
    assert.equal(toolboxRegistry.DESKTOP_TOOL_REGISTRY.length, 2);

    // Native Messaging Chromium allowlist covers both Chrome Web Store release ID and local dev ID
    assert.equal(CHROMIUM_STORE_EXTENSION_ID, 'ncdepjagiakoakailnjebncjbnllaola');
    assert.equal(CHROMIUM_EXTENSION_ID, 'cglipaoenkclilegbcgbjfehmeknfjia');
    assert.deepEqual(
      [...CHROMIUM_ALLOWED_EXTENSION_IDS],
      ['ncdepjagiakoakailnjebncjbnllaola', 'cglipaoenkclilegbcgbjfehmeknfjia'],
    );
  });

  it('completes real end-to-end X25519 Native Messaging pairing, fill, replay-block & revoke through compiled proxy', async () => {
    const proxyBin =
      process.platform === 'win32'
        ? join(repoRoot, 'apps/host-desktop/dist/windows-native/agent-hub-vault-nm-proxy.exe')
        : join(repoRoot, 'apps/host-desktop/dist/native/agent-hub-vault-nm-proxy');
    if (!existsSync(proxyBin)) return;

    const tmpDir = mkdtempSync(join(tmpdir(), 'ah-vault-nm-test-'));
    const envVar =
      process.platform === 'win32'
        ? { AGENT_HUB_VAULT_NM_PIPE: `\\\\.\\pipe\\agent-hub-vault-nm-test-${Date.now()}` }
        : { AGENT_HUB_VAULT_NM_SOCKET: join(tmpDir, 'vault-nm.sock') };
    const prevPipe = process.env.AGENT_HUB_VAULT_NM_PIPE;
    const prevSocket = process.env.AGENT_HUB_VAULT_NM_SOCKET;
    if (process.platform === 'win32') {
      process.env.AGENT_HUB_VAULT_NM_PIPE = envVar.AGENT_HUB_VAULT_NM_PIPE;
    } else {
      process.env.AGENT_HUB_VAULT_NM_SOCKET = envVar.AGENT_HUB_VAULT_NM_SOCKET;
    }

    const server = new VaultNativeMessagingServer(tmpDir, {
      getLockStatus: () => ({ initialized: true, locked: false }),
      queryForOrigin: (origin) =>
        origin === 'https://github.com'
          ? {
              normalizedOrigin: origin,
              exactMatches: [
                { id: 'gh-1', title: 'GitHub', username: 'dev@bcai.cn', hasTotp: false },
              ],
              recommendedMatches: [],
            }
          : { normalizedOrigin: origin, exactMatches: [], recommendedMatches: [] },
      requestFillCredentials: ({ itemId, origin }) =>
        itemId === 'gh-1' && origin === 'https://github.com'
          ? { ok: true, username: 'dev@bcai.cn', password: 'Vault#TestPassword!99' }
          : { ok: false, errorCode: 'ORIGIN_MISMATCH' },
      saveFromBrowser: async () => ({ ok: true, itemId: 'saved-1', updated: false }),
      generateStrongPassword: () => 'Generated#Strong!2027',
    });

    const callProxy = (msgObj) =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(proxyBin, [], {
          env: { ...process.env, ...envVar },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const chunks = [];
        const errChunks = [];
        child.stdout.on('data', (c) => chunks.push(c));
        child.stderr.on('data', (c) => errChunks.push(c));
        child.on('error', rejectPromise);
        child.on('close', (code) => {
          try {
            assert.equal(
              code,
              0,
              `proxy exited with ${code}: ${Buffer.concat(errChunks).toString('utf8')}`,
            );
            resolvePromise(decodeNativeFrame(Buffer.concat(chunks)));
          } catch (e) {
            rejectPromise(e);
          }
        });
        child.stdin.write(encodeNativeFrame(msgObj));
        child.stdin.end();
      });

    try {
      await server.start();
      // 1. Ping
      const ping = await callProxy({ action: 'ping' });
      assert.equal(ping.ok, true);
      assert.equal(ping.locked, false);

      // 2. X25519 Pairing with 6-digit code
      const { code } = server.createPairingCode();
      const { publicKey: clientPub, privateKey: clientPriv } = generateKeyPairSync('x25519');
      const pairResp = await callProxy({
        action: 'pair',
        pairingCode: code,
        clientPublicKeySpkiBase64: clientPub
          .export({ format: 'der', type: 'spki' })
          .toString('base64'),
        browserName: 'Chrome Test',
      });
      assert.equal(pairResp.ok, true);
      const clientId = pairResp.clientId;
      const serverPub = createPublicKey({
        key: Buffer.from(pairResp.serverPublicKeySpkiBase64, 'base64'),
        format: 'der',
        type: 'spki',
      });
      const secret = diffieHellman({ privateKey: clientPriv, publicKey: serverPub });
      const sharedKey = Buffer.from(
        hkdfSync(
          'sha256',
          secret,
          Buffer.from(code, 'utf8'),
          Buffer.from('agent-hub-vault-nm-pair-v1', 'utf8'),
          32,
        ),
      );

      const callEncrypted = async (nonce, inner) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', sharedKey, iv);
        cipher.setAAD(Buffer.from(`${clientId}|${nonce}`, 'utf8'));
        const ct = Buffer.concat([cipher.update(JSON.stringify(inner), 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        const outerResp = await callProxy({
          action: 'encrypted',
          clientId,
          nonce,
          iv: iv.toString('base64'),
          tag: tag.toString('base64'),
          ciphertext: ct.toString('base64'),
        });
        if (!outerResp.ok || !outerResp.encrypted) return outerResp;
        const dec = createDecipheriv('aes-256-gcm', sharedKey, Buffer.from(outerResp.iv, 'base64'));
        dec.setAAD(Buffer.from(`${clientId}|resp|${nonce}`, 'utf8'));
        dec.setAuthTag(Buffer.from(outerResp.tag, 'base64'));
        const plain = Buffer.concat([
          dec.update(Buffer.from(outerResp.ciphertext, 'base64')),
          dec.final(),
        ]);
        return JSON.parse(plain.toString('utf8'));
      };

      // 3. Query + Fill valid origin
      const q = await callEncrypted(1, { op: 'query', origin: 'https://github.com' });
      assert.equal(q.ok, true);
      assert.equal(q.exactMatches.length, 1);

      const fillOk = await callEncrypted(2, {
        op: 'fill',
        itemId: 'gh-1',
        origin: 'https://github.com',
      });
      assert.equal(fillOk.ok, true);
      assert.equal(fillOk.password, 'Vault#TestPassword!99');

      // 4. Cross-origin fill rejected
      const fillBad = await callEncrypted(3, {
        op: 'fill',
        itemId: 'gh-1',
        origin: 'https://evil-github.com',
      });
      assert.equal(fillBad.ok, false);
      assert.equal(fillBad.errorCode, 'ORIGIN_MISMATCH');

      // 5. Replay attack rejected
      const replay = await callEncrypted(3, { op: 'query', origin: 'https://github.com' });
      assert.equal(replay.ok, false);
      assert.equal(replay.errorCode, 'REPLAY_DETECTED');

      // 6. Revocation blocks subsequent calls
      server.revokeClient(clientId);
      const afterRevoke = await callEncrypted(4, { op: 'query', origin: 'https://github.com' });
      assert.equal(afterRevoke.ok, false);
      assert.equal(afterRevoke.errorCode, 'PAIRING_REVOKED');
    } finally {
      await server.stop();
      if (process.platform === 'win32') {
        if (prevPipe === undefined) delete process.env.AGENT_HUB_VAULT_NM_PIPE;
        else process.env.AGENT_HUB_VAULT_NM_PIPE = prevPipe;
      } else {
        if (prevSocket === undefined) delete process.env.AGENT_HUB_VAULT_NM_SOCKET;
        else process.env.AGENT_HUB_VAULT_NM_SOCKET = prevSocket;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('generates valid 1x and 2x PNG tray icons that decode cleanly', () => {
    const png1x = buildTrayIconPngBuffer(18, [0, 0, 0]);
    const png2x = buildTrayIconPngBuffer(36, [0, 0, 0]);
    const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    assert.ok(png1x.subarray(0, 8).equals(PNG_SIG), '1x tray icon must have PNG header');
    assert.ok(png2x.subarray(0, 8).equals(PNG_SIG), '2x tray icon must have PNG header');
    assert.equal(png1x.readUInt32BE(16), 18);
    assert.equal(png1x.readUInt32BE(20), 18);
    assert.equal(png2x.readUInt32BE(16), 36);
    assert.equal(png2x.readUInt32BE(20), 36);
  });

  it('parses macOS Info.plist and inspects picked local desktop applications', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0"><dict>
        <key>CFBundleIdentifier</key><string>com.example.DemoApp</string>
        <key>CFBundleDisplayName</key><string>Demo &amp; Co</string>
      </dict></plist>`;
    const parsed = parseMacInfoPlistXml(xml);
    assert.equal(parsed.bundleId, 'com.example.DemoApp');
    assert.equal(parsed.displayName, 'Demo & Co');

    assert.equal(isSelectableWindowsExeName('Navicat.exe'), true);
    assert.equal(isSelectableWindowsExeName('unins000.exe'), false);
    assert.equal(isSelectableWindowsExeName('Update.exe'), false);
    assert.equal(isSelectableWindowsExeName('readme.txt'), false);

    const tmpDir = mkdtempSync(join(tmpdir(), 'ah-local-app-test-'));
    try {
      const fakeApp = join(tmpDir, 'My Studio.app');
      mkdirSync(join(fakeApp, 'Contents'), { recursive: true });
      writeFileSync(join(fakeApp, 'Contents', 'Info.plist'), xml, 'utf8');

      const macPicked = await inspectPickedLocalAppPath(fakeApp, { platform: 'darwin' });
      assert.deepEqual(macPicked, {
        platform: 'darwin',
        appIdentifier: 'com.example.DemoApp',
        displayName: 'My Studio',
        appPath: fakeApp,
      });

      const winPicked = await inspectPickedLocalAppPath('C:\\Tools\\Shortcut.lnk', {
        platform: 'win32',
        readShortcutLink: () => ({ target: 'C:\\Program Files\\Navicat\\Navicat.exe' }),
      });
      assert.equal(winPicked?.platform, 'win32');
      assert.equal(winPicked?.appIdentifier, 'Navicat.exe');
      assert.equal(winPicked?.displayName, 'Navicat');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    if (process.platform === 'darwin') {
      const installed = await listInstalledLocalApps({ forceRefresh: true });
      assert.ok(installed.length > 0, 'Should discover installed macOS applications');
      assert.ok(
        installed.every((a) => a.appIdentifier.length > 0 && a.displayName.length > 0),
        'Every discovered app must include displayName and appIdentifier',
      );
    }
  });

  it('formats Quick Fill shortcut labels concisely for macOS and Windows', () => {
    assert.equal(formatQuickFillShortcutLabel('CommandOrControl+Shift+\\', 'darwin'), '⌘⇧\\');
    assert.equal(formatQuickFillShortcutLabel('CommandOrControl+Alt+K', 'darwin'), '⌘⌥K');
    assert.equal(
      formatQuickFillShortcutLabel('CommandOrControl+Shift+\\', 'win32'),
      'Ctrl+Shift+\\',
    );
    assert.equal(formatQuickFillShortcutLabel('', 'darwin'), '⌘⇧\\');
  });
});
