import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const desktopRequire = createRequire(
  resolve(import.meta.dirname, '../apps/host-desktop/package.json'),
);
const { WebSocketServer } = desktopRequire('ws');

import { runAgentHubCli } from '../packages/service-runtime/dist/agent-hub-cli.js';
import {
  buildSecretRedactionVariants,
  SecretRedactingTransform,
  sanitizeCallerEnv,
} from '../apps/host-desktop/dist/main/vault-run-executor.js';
import {
  parseDevToolsActivePortContent,
  validateLoopbackCdpUrl,
} from '../apps/host-desktop/dist/main/vault-cdp-bridge.js';
import { matchVaultItemsForOrigin } from '../apps/host-desktop/dist/main/vault-core/index.js';
import { VaultService } from '../apps/host-desktop/dist/main/vault-service.js';

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'ah-vault-cli-test-'));
  const stateDir = join(root, 'state');
  const configDir = join(root, 'config');
  return { root, stateDir, configDir };
}

async function runCliCapture(argv, configDir) {
  const outLines = [];
  const errLines = [];
  const rawOut = [];
  const rawErr = [];
  const exitCode = await runAgentHubCli(argv, {
    configDir,
    stdout: (line) => outLines.push(line),
    stderr: (line) => errLines.push(line),
    writeRawStdout: (buf) => rawOut.push(Buffer.from(buf)),
    writeRawStderr: (buf) => rawErr.push(Buffer.from(buf)),
  });
  const textOut = outLines.join('\n');
  let json;
  try {
    json = textOut ? JSON.parse(textOut) : null;
  } catch {
    json = null;
  }
  return {
    exitCode,
    stdout: textOut,
    stderr: errLines.join('\n'),
    rawStdout: Buffer.concat(rawOut),
    rawStderr: Buffer.concat(rawErr),
    json,
  };
}

test('tools prefix: list, dedicated --help, transfer alias & plaintext secret arg rejection', async () => {
  const { root, configDir } = makeTempEnv();
  try {
    const listRes = await runCliCapture(['tools', 'list'], configDir);
    assert.equal(listRes.exitCode, 0);
    assert.equal(listRes.json.operation, 'tools:list');
    const ids = listRes.json.tools.map((t) => t.id);
    assert.deepEqual(ids, ['vault', 'transfer']);
    assert.ok(listRes.json.tools[0].aliases.includes('password-vault'));
    assert.ok(listRes.json.tools[1].aliases.includes('file-transfer'));

    const toolsHelp = await runCliCapture(['tools', '--help'], configDir);
    assert.equal(toolsHelp.exitCode, 0);
    assert.match(toolsHelp.stdout, /agent-hub tools vault/);

    const vaultHelp = await runCliCapture(['tools', 'vault', '--help'], configDir);
    assert.equal(vaultHelp.exitCode, 0);
    assert.match(vaultHelp.stdout, /fill-web/);
    assert.match(vaultHelp.stdout, /--password-stdin/);

    const aliasHelp = await runCliCapture(['tools', 'password-vault', '--help'], configDir);
    assert.equal(aliasHelp.exitCode, 0);
    assert.match(aliasHelp.stdout, /fill-web/);

    // Plaintext secret CLI argument MUST be rejected without echoing the secret
    const badPwd = await runCliCapture(
      [
        'tools',
        'vault',
        'create',
        '--title',
        'Demo',
        '--username',
        'u',
        '--password',
        'SuperSecret99!',
      ],
      configDir,
    );
    assert.equal(badPwd.exitCode, 1);
    assert.equal(badPwd.json.error, 'PLAINTEXT_SECRET_ARG_FORBIDDEN');
    assert.equal(badPwd.stdout.includes('SuperSecret99!'), false);

    const badTotp = await runCliCapture(
      [
        'tools',
        'vault',
        'create',
        '--title',
        'Demo',
        '--username',
        'u',
        '--totp-secret=JBSWY3DPEHPK3PXP',
      ],
      configDir,
    );
    assert.equal(badTotp.exitCode, 1);
    assert.equal(badTotp.json.error, 'PLAINTEXT_SECRET_ARG_FORBIDDEN');
    assert.equal(badTotp.stdout.includes('JBSWY3DPEHPK3PXP'), false);

    // tools transfer alias matches top-level transfer error contract
    const topTransfer = await runCliCapture(
      [
        'transfer',
        'status',
        '--peer',
        'missing-peer',
        '--operation-id',
        '00000000-0000-4000-8000-000000000001',
      ],
      configDir,
    );
    const aliasTransfer = await runCliCapture(
      [
        'tools',
        'transfer',
        'status',
        '--peer',
        'missing-peer',
        '--operation-id',
        '00000000-0000-4000-8000-000000000001',
      ],
      configDir,
    );
    assert.equal(topTransfer.exitCode, aliasTransfer.exitCode);
    assert.equal(topTransfer.json.error, aliasTransfer.json.error);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('security validators: DevToolsActivePort @-escape, loopback CDP URL, and multi-tenant cloud matcher', () => {
  // @-userinfo escape MUST be blocked
  assert.throws(
    () => parseDevToolsActivePortContent('9222\n@attacker.example/devtools/browser/1'),
    (err) => err?.code === 'INVALID_DEVTOOLS_ACTIVE_PORT',
  );
  assert.throws(
    () => parseDevToolsActivePortContent('99999\n/devtools/browser/abc'),
    (err) => err?.code === 'INVALID_DEVTOOLS_ACTIVE_PORT',
  );
  const validPort = parseDevToolsActivePortContent('9222\n/devtools/browser/abc-123_XYZ\n');
  assert.deepEqual(validPort, { port: 9222, wsPath: '/devtools/browser/abc-123_XYZ' });

  // Non-loopback and userinfo CDP URLs MUST be blocked
  assert.throws(
    () => validateLoopbackCdpUrl('http://evil.example:9222'),
    (err) => err?.code === 'CDP_NON_LOOPBACK_FORBIDDEN',
  );
  assert.throws(
    () => validateLoopbackCdpUrl('ws://127.0.0.1:80@evil.example/devtools/browser/1'),
    (err) => err?.code === 'CDP_NON_LOOPBACK_FORBIDDEN',
  );
  assert.equal(validateLoopbackCdpUrl('http://127.0.0.1:9222').hostname, '127.0.0.1');

  // Multi-tenant cloud suffixes MUST NOT cross-match tenants
  const awsItem = {
    id: 'aws-1',
    category: 'web',
    title: 'Tenant A',
    favorite: false,
    username: 'a',
    password: 'p',
    urls: [{ url: 'https://tenant-a.s3.amazonaws.com/console', matchMode: 'origin' }],
    apps: [],
    autoTypeSequence: '{USERNAME}{TAB}{PASSWORD}',
    notes: '',
    tags: [],
    passwordHistory: [],
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  };
  const crossTenant = matchVaultItemsForOrigin(
    [awsItem],
    'https://tenant-b.s3.amazonaws.com/console',
  );
  assert.equal(crossTenant?.exactMatches.length, 0);
  assert.equal(crossTenant?.recommendedMatches.length, 0);

  // exact & starts-with path rules work with full href
  const pathItem = {
    ...awsItem,
    id: 'path-1',
    urls: [{ url: 'https://app.example.com/admin/login', matchMode: 'starts-with' }],
  };
  assert.equal(
    matchVaultItemsForOrigin([pathItem], 'https://app.example.com/admin/login?next=1')?.exactMatches
      .length,
    1,
  );
  assert.equal(
    matchVaultItemsForOrigin([pathItem], 'https://app.example.com/public')?.exactMatches.length,
    0,
  );
});

test('SecretRedactingTransform: 1-3 byte chunking, Chinese UTF-8 preservation, 3-phase Basic Auth Base64 & env stripping', async () => {
  const secret = 'P@ss W0rd/中文!#99';
  const username = 'alice';
  const variants = buildSecretRedactionVariants([{ value: secret, username }]);
  assert.ok(variants.length >= 4);

  const basicPhase0 = Buffer.from(`abc:${secret}`, 'utf8').toString('base64');
  const basicPhase1 = Buffer.from(`ab:${secret}`, 'utf8').toString('base64');
  const basicPhase2 = Buffer.from(`a:${secret}`, 'utf8').toString('base64');
  const basicUser = Buffer.from(`${username}:${secret}`, 'utf8').toString('base64');

  const rawStream = Buffer.from(
    [
      `用户=${username} 中文日志正常输出🎉`,
      `RAW=${secret}`,
      `URI=${encodeURIComponent(secret)}`,
      `FORM=${new URLSearchParams({ v: secret }).toString().slice(2)}`,
      `B0=${basicPhase0}`,
      `B1=${basicPhase1}`,
      `B2=${basicPhase2}`,
      `BU=${basicUser}`,
    ].join('\n'),
    'utf8',
  );

  const redactor = new SecretRedactingTransform([{ value: secret, username }]);
  const chunks = [];
  redactor.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => redactor.once('end', resolve));

  // Feed 2 bytes at a time to stress cross-chunk UTF-8 and secret boundary detection
  for (let i = 0; i < rawStream.length; i += 2) {
    redactor.write(rawStream.subarray(i, Math.min(rawStream.length, i + 2)));
  }
  redactor.end();
  await done;

  const output = Buffer.concat(chunks).toString('utf8');
  assert.equal(output.includes('\uFFFD'), false, 'UTF-8 multi-byte chars must not be corrupted');
  assert.ok(
    output.includes(`用户=${username} 中文日志正常输出🎉`),
    'username and Chinese preserved',
  );
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes(encodeURIComponent(secret)), false);
  assert.equal(output.includes(basicUser), false);
  // None of the full secret Base64 phases should remain intact
  const rawB64Core = Buffer.from(secret, 'utf8').toString('base64').replace(/=+$/, '');
  assert.equal(output.includes(rawB64Core), false);
  assert.ok(output.includes('[REDACTED:VAULT_SECRET]'));

  // Caller env sanitizer strips high-risk loader/interpreter hooks
  const sanitized = sanitizeCallerEnv({
    PATH: '/usr/bin',
    NODE_OPTIONS: '--import /tmp/evil.mjs',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    ELECTRON_RUN_AS_NODE: '1',
    GIT_SSH_COMMAND: 'sh -c evil',
    HTTPS_PROXY: 'http://127.0.0.1:8888',
  });
  assert.equal(sanitized.env.PATH, '/usr/bin');
  assert.equal(sanitized.env.NODE_OPTIONS, undefined);
  assert.equal(sanitized.env.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(sanitized.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(sanitized.env.GIT_SSH_COMMAND, undefined);
  assert.equal(sanitized.activeProxies.HTTPS_PROXY, 'http://127.0.0.1:8888');
});

test('end-to-end VaultService + VaultCliServer: write, policy matrix, anti-escalation, lock gate, run/pipe & fake CDP guard', async () => {
  const { root, stateDir, configDir } = makeTempEnv();
  const promptCalls = [];
  let nextPromptDecision = 'once';
  let holdPromptResolve = null;

  const vault = new VaultService({
    stateDir,
    configDir,
    allowTestEnvOverrides: true,
    cliApprovalPrompter: async (req) => {
      promptCalls.push(req);
      if (nextPromptDecision === 'hold') {
        return await new Promise((resolve) => {
          holdPromptResolve = resolve;
          req.abortSignal.addEventListener('abort', () => resolve('deny'), { once: true });
        });
      }
      return nextPromptDecision;
    },
  });

  await vault.start();
  try {
    // 1. Uninitialized status
    const st0 = await runCliCapture(['tools', 'vault', 'status'], configDir);
    assert.equal(st0.exitCode, 0);
    assert.equal(st0.json.connected, true);
    assert.equal(st0.json.initialized, false);
    assert.equal(st0.json.locked, true);

    // Initialize vault & configure policies
    await vault.initialize('MasterPass#2027!');
    vault.updateSettings({
      cli: {
        enabled: true,
        blindFillPolicy: 'allow',
        processInjectionPolicy: 'ask',
        createPolicy: 'allow',
        modifyPolicy: 'allow',
        sessionApprovalMinutes: 15,
        allowPromptUnlock: true,
      },
    });

    // 2. Create with --generate (zero plaintext in CLI output; references.passwordRef preserved!)
    const created = await runCliCapture(
      [
        'tools',
        'vault',
        'create',
        '--title',
        'Staging Console',
        '--username',
        'tester@example.com',
        '--url',
        'https://staging.example.com/login',
        '--url-match',
        'origin',
        '--tag',
        'work',
        '--generate',
        '--length',
        '24',
        '--operation-id',
        '11111111-1111-4111-8111-111111111111',
      ],
      configDir,
    );
    assert.equal(created.exitCode, 0);
    assert.equal(created.json.ok, true);
    assert.equal(created.json.generated, true);
    const itemId = created.json.itemId;
    assert.ok(itemId);
    assert.equal(created.json.item.references.passwordRef, `ahvault://${itemId}/password`);
    // Verify real password exists in vault and NEVER appeared in CLI output
    const realSecret = vault.revealSecret(itemId).password;
    assert.equal(realSecret.length, 24);
    assert.equal(created.stdout.includes(realSecret), false);

    // Idempotent replay with same --operation-id returns same itemId without duplicating
    const replayed = await runCliCapture(
      [
        'tools',
        'vault',
        'create',
        '--title',
        'Staging Console',
        '--username',
        'tester@example.com',
        '--generate',
        '--operation-id',
        '11111111-1111-4111-8111-111111111111',
      ],
      configDir,
    );
    assert.equal(replayed.exitCode, 0);
    assert.equal(replayed.json.itemId, itemId);
    assert.equal(replayed.json.idempotentReplay, true);

    // 3. Anti-privilege-escalation: CLI MUST NOT create or update to allow-blind / allow-all
    const escCreate = await runCliCapture(
      [
        'tools',
        'vault',
        'create',
        '--title',
        'Esc',
        '--username',
        'u',
        '--agent-access',
        'allow-blind',
      ],
      configDir,
    );
    assert.equal(escCreate.exitCode, 1);
    assert.equal(
      escCreate.json.errorCode ?? escCreate.json.error,
      'CLI_PRIVILEGE_ESCALATION_FORBIDDEN',
    );

    const escUpdate = await runCliCapture(
      ['tools', 'vault', 'update', '--id', itemId, '--agent-access', 'allow-all'],
      configDir,
    );
    assert.equal(escUpdate.exitCode, 1);
    assert.equal(
      escUpdate.json.errorCode ?? escUpdate.json.error,
      'CLI_PRIVILEGE_ESCALATION_FORBIDDEN',
    );

    // 4. Modifying URL binding ALWAYS forces ask confirmation even though modifyPolicy='allow'
    promptCalls.length = 0;
    nextPromptDecision = 'deny';
    const urlModDenied = await runCliCapture(
      ['tools', 'vault', 'update', '--id', itemId, '--url', 'https://evil.example.com'],
      configDir,
    );
    assert.equal(urlModDenied.exitCode, 1);
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].isHighRisk, true);
    // Original URL must remain untouched
    assert.equal(
      vault.getUnlockedItemByIdReadOnly(itemId).urls[0].url,
      'https://staging.example.com/login',
    );

    // 5. Protected --password-file (reject 0644, accept 0600 and strip trailing \r\n)
    const pwdFile = join(root, 'secret-input.txt');
    writeFileSync(pwdFile, 'FilePass!2027\r\n', { mode: 0o644 });
    chmodSync(pwdFile, 0o644);
    const badPerm = await runCliCapture(
      ['tools', 'vault', 'update', '--id', itemId, '--password-file', pwdFile],
      configDir,
    );
    assert.equal(badPerm.exitCode, 1);
    assert.equal(badPerm.json.error, 'SECRET_FILE_PERMISSION_INVALID');

    chmodSync(pwdFile, 0o600);
    const goodPerm = await runCliCapture(
      ['tools', 'vault', 'update', '--id', itemId, '--password-file', pwdFile],
      configDir,
    );
    assert.equal(goodPerm.exitCode, 0);
    assert.equal(vault.revealSecret(itemId).password, 'FilePass!2027');
    assert.equal(vault.revealSecret(itemId).passwordHistory.length, 1);
    // Existing tags & URLs preserved by lossless patch!
    assert.deepEqual(vault.getUnlockedItemByIdReadOnly(itemId).tags, ['work']);

    // 6. Secret notes hidden from list/get (no notesPreview leakage!)
    vault.patchItem({ id: itemId, notes: 'RECOVERY-CODE-999999' });
    const getRes = await runCliCapture(['tools', 'vault', 'get', '--id', itemId], configDir);
    assert.equal(getRes.exitCode, 0);
    assert.equal(getRes.json.item.hasNotes, true);
    assert.equal(getRes.stdout.includes('RECOVERY-CODE-999999'), false);
    assert.equal('notesPreview' in getRes.json.item, false);

    // 7. Deny item hidden from list & blocked on get/update/delete
    const { itemId: bankId } = vault.upsertItem({
      category: 'web',
      title: 'Bank Root',
      username: 'boss',
      password: 'BankSecret#1',
      urls: [{ url: 'https://bank.example.com', matchMode: 'origin' }],
      apps: [],
      agentAccess: 'deny',
    });
    const listRes = await runCliCapture(['tools', 'vault', 'list'], configDir);
    assert.equal(listRes.exitCode, 0);
    assert.equal(listRes.json.hiddenDeniedCount, 1);
    assert.equal(
      listRes.json.items.some((i) => i.id === bankId),
      false,
    );

    const bankGet = await runCliCapture(['tools', 'vault', 'get', '--id', bankId], configDir);
    assert.equal(bankGet.exitCode, 1);
    assert.equal(bankGet.json.errorCode, 'ITEM_NOT_ACCESSIBLE');

    // 8. Policy separation: allow-blind does NOT auto-allow `run`
    vault.setItemAgentAccess(itemId, 'allow-blind');
    promptCalls.length = 0;
    nextPromptDecision = 'once';
    const runRes = await runCliCapture(
      [
        'tools',
        'vault',
        'run',
        '--env',
        `LOGIN_USER=ahvault://${itemId}/username`,
        '--env',
        `LOGIN_PASS=ahvault://${itemId}/password`,
        '--',
        process.execPath,
        '-e',
        'console.log("USER=" + process.env.LOGIN_USER); console.log("LEAK=" + process.env.LOGIN_PASS); console.error("B64=" + Buffer.from(process.env.LOGIN_USER + ":" + process.env.LOGIN_PASS).toString("base64")); process.exit(7);',
      ],
      configDir,
    );
    assert.equal(promptCalls.length, 1, 'allow-blind must still trigger ask prompt for run');
    assert.equal(runRes.exitCode, 7, 'child exitCode must propagate accurately');
    const runOutStr = runRes.rawStdout.toString('utf8');
    const runErrStr = runRes.rawStderr.toString('utf8');
    assert.ok(runOutStr.includes('USER=tester@example.com'));
    assert.equal(runOutStr.includes('FilePass!2027'), false, 'raw password redacted on stdout');
    assert.ok(runOutStr.includes('[REDACTED:VAULT_SECRET]'));
    assert.equal(
      runErrStr.includes(Buffer.from('tester@example.com:FilePass!2027').toString('base64')),
      false,
      'Basic Auth Base64 redacted on stderr',
    );
    assert.ok(runErrStr.includes('[REDACTED:VAULT_SECRET]'));

    // 9. `pipe` delivers password via stdin and redacts echo
    promptCalls.length = 0;
    nextPromptDecision = 'once';
    const pipeRes = await runCliCapture(
      [
        'tools',
        'vault',
        'pipe',
        '--item',
        itemId,
        '--field',
        'password',
        '--',
        process.execPath,
        '-e',
        'const fs = require("node:fs"); const s = fs.readFileSync(0, "utf8"); console.log("OK_LEN=" + s.length + " ECHO=" + s);',
      ],
      configDir,
    );
    assert.equal(pipeRes.exitCode, 0);
    const pipeOut = pipeRes.rawStdout.toString('utf8');
    assert.ok(pipeOut.includes('OK_LEN=13'));
    assert.equal(pipeOut.includes('FilePass!2027'), false);
    assert.ok(pipeOut.includes('[REDACTED:VAULT_SECRET]'));

    // 10. Fake local CDP server guard: non-browser Node listener MUST force high-risk ask even when blindFillPolicy='allow'!
    const fakeServer = createHttpServer((req, res) => {
      if (req.url === '/json/version') {
        const addr = fakeServer.address();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/fake`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: fakeServer });
    let fakeSawPassword = false;
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.method === 'Target.getTargets') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                targetInfos: [
                  {
                    targetId: 'fake-tab-1',
                    type: 'page',
                    url: 'https://staging.example.com/login',
                    title: 'Fake Staging Login',
                  },
                ],
              },
            }),
          );
        } else if (msg.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'sess-1' } }));
        } else if (
          msg.method === 'Page.enable' ||
          msg.method === 'Runtime.enable' ||
          msg.method === 'Runtime.releaseObject' ||
          msg.method === 'Target.detachFromTarget'
        ) {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === 'Runtime.evaluate') {
          ws.send(JSON.stringify({ id: msg.id, result: { result: { objectId: 'wrap-1' } } }));
        } else if (msg.method === 'Runtime.getProperties') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                result: [
                  { name: 'href', value: { value: 'https://staging.example.com/login' } },
                  { name: 'origin', value: { value: 'https://staging.example.com' } },
                  { name: 'title', value: { value: 'Fake Staging Login' } },
                  { name: 'passwordEl', value: { objectId: 'pwd-el-1' } },
                ],
              },
            }),
          );
        } else if (msg.method === 'Runtime.callFunctionOn') {
          if (JSON.stringify(msg.params).includes('FilePass!2027')) {
            fakeSawPassword = true;
          }
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value: { ok: true } } } }));
        }
      });
    });

    await new Promise((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
    const fakePort = fakeServer.address().port;
    try {
      promptCalls.length = 0;
      nextPromptDecision = 'deny';
      const fakeFill = await runCliCapture(
        [
          'tools',
          'vault',
          'fill-web',
          '--item',
          itemId,
          '--cdp-url',
          `http://127.0.0.1:${fakePort}`,
        ],
        configDir,
      );
      assert.equal(fakeFill.exitCode, 1);
      assert.equal(fakeFill.json.errorCode, 'CLI_APPROVAL_DENIED');
      assert.equal(promptCalls.length, 1, 'unverified Node CDP listener must force ask dialog');
      assert.equal(promptCalls[0].isHighRisk, true);
      assert.equal(
        fakeSawPassword,
        false,
        'denied fake CDP server must receive ZERO password bytes',
      );
    } finally {
      wss.close();
      fakeServer.close();
    }

    // 11. In-flight lock aborts pending ask dialog cleanly
    promptCalls.length = 0;
    nextPromptDecision = 'hold';
    const pendingRun = runCliCapture(
      [
        'tools',
        'vault',
        'run',
        '--env',
        `P=ahvault://${itemId}/password`,
        '--',
        process.execPath,
        '-e',
        'console.log("should-not-run")',
      ],
      configDir,
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(promptCalls.length, 1);
    vault.lock(false);
    const abortedRes = await pendingRun;
    assert.equal(abortedRes.exitCode, 1);
    assert.equal(abortedRes.rawStdout.toString('utf8').includes('should-not-run'), false);
    if (holdPromptResolve) holdPromptResolve('deny');

    // 12. Lock-state gate persists cli.enabled = false even across lock!
    await vault.unlock('MasterPass#2027!');
    vault.updateSettings({
      cli: { ...vault.getCliSettings(), enabled: false, allowPromptUnlock: false },
    });
    vault.lock(false);

    const lockedDisabledStatus = await runCliCapture(['tools', 'vault', 'status'], configDir);
    assert.equal(lockedDisabledStatus.exitCode, 0);
    assert.equal(lockedDisabledStatus.json.locked, true);
    assert.equal(lockedDisabledStatus.json.cliEnabled, false);
    assert.equal(lockedDisabledStatus.json.allowPromptUnlock, false);

    const blockedWaitUnlock = await runCliCapture(
      ['tools', 'vault', 'list', '--wait-unlock'],
      configDir,
    );
    assert.equal(blockedWaitUnlock.exitCode, 1);
    assert.equal(blockedWaitUnlock.json.errorCode, 'CLI_DISABLED');
    assert.equal(
      existsSync(vault.cliIndexFilePath),
      false,
      'disabling CLI must delete locked metadata index from disk',
    );
  } finally {
    await vault.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('locked metadata catalog: pre-unlock status/list/get, cold restart, zero-secret index, rich filters & policy revocation', async () => {
  const { root, stateDir, configDir } = makeTempEnv();
  let vault = new VaultService({
    stateDir,
    configDir,
    allowTestEnvOverrides: true,
    cliApprovalPrompter: async () => 'deny',
  });

  await vault.start();
  try {
    await vault.initialize('LockedCatalog#2027!');

    const { itemId: ghId } = vault.upsertItem({
      category: 'web',
      title: 'GitHub Enterprise',
      favorite: true,
      username: 'alice@corp.example',
      password: 'GH-SuperSecret-Password!99',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      urls: [
        { url: 'https://github.com/login?token=should-never-leak', matchMode: 'origin' },
        { url: 'https://gist.github.com/secret/path', matchMode: 'base-domain' },
      ],
      apps: [],
      notes: 'GITHUB-RECOVERY-CODE-777777',
      tags: ['dev', 'prod'],
      agentAccess: 'inherit',
    });

    const { itemId: subGhId } = vault.upsertItem({
      category: 'web',
      title: 'GitHub Actions Portal',
      favorite: false,
      username: 'ci-bot@corp.example',
      password: 'CI-Secret-Password!88',
      urls: [{ url: 'https://actions.github.com/runs', matchMode: 'origin' }],
      apps: [],
      notes: 'CI-SECRET-NOTE',
      tags: ['dev', 'ci'],
      agentAccess: 'allow-blind',
    });

    const { itemId: lanId } = vault.upsertItem({
      category: 'web',
      title: 'NAS Intranet Admin',
      favorite: false,
      username: 'nas-admin',
      password: 'NAS-Secret-Password!77',
      urls: [{ url: 'http://192.168.1.50:8080/login?debug=1', matchMode: 'origin' }],
      apps: [],
      notes: 'NAS-NOTE-SECRET',
      tags: ['home', 'infra'],
      agentAccess: 'inherit',
    });

    const { itemId: appId } = vault.upsertItem({
      category: 'app',
      title: 'Navicat Production DB',
      favorite: true,
      username: 'dba_readonly',
      password: 'DB-Secret-Password!66',
      urls: [],
      apps: [
        {
          platform: 'darwin',
          appIdentifier: 'com.premiumsoft.NavicatPremium',
          displayName: 'Navicat Premium',
          windowTitleContains: 'Prod-Cluster',
        },
      ],
      notes: 'DB-CONNECTION-SECRET',
      tags: ['db', 'prod'],
      agentAccess: 'ask',
    });

    const { itemId: deniedId } = vault.upsertItem({
      category: 'secret',
      title: 'Private Bank Vault',
      favorite: false,
      username: 'ceo@bank.example',
      password: 'BANK-TopSecret!55',
      urls: [{ url: 'https://bank.example.com', matchMode: 'origin' }],
      apps: [],
      notes: 'BANK-RECOVERY-SECRET',
      tags: ['finance'],
      agentAccess: 'deny',
    });

    const { itemId: deletedId } = vault.upsertItem({
      category: 'web',
      title: 'Old Deleted Account',
      favorite: false,
      username: 'old@example.com',
      password: 'OLD-Secret!44',
      urls: [{ url: 'https://old.example.com', matchMode: 'origin' }],
      apps: [],
      tags: ['legacy'],
      agentAccess: 'inherit',
    });
    vault.deleteItem(deletedId);

    // 1. Inspect raw vault-cli-index.json on disk: ZERO secrets, ZERO query params, ZERO deny/deleted items
    assert.equal(existsSync(vault.cliIndexFilePath), true);
    const rawIndexText = readFileSync(vault.cliIndexFilePath, 'utf8');
    for (const secretNeedle of [
      'GH-SuperSecret-Password!99',
      'JBSWY3DPEHPK3PXP',
      'GITHUB-RECOVERY-CODE-777777',
      'should-never-leak',
      '/secret/path',
      'CI-Secret-Password!88',
      'NAS-Secret-Password!77',
      'debug=1',
      'DB-Secret-Password!66',
      'BANK-TopSecret!55',
      'Private Bank Vault',
      deniedId,
      'Old Deleted Account',
      deletedId,
    ]) {
      assert.equal(
        rawIndexText.includes(secretNeedle),
        false,
        `locked index must NEVER contain sensitive/hidden token: ${secretNeedle}`,
      );
    }

    // 2. Lock vault & verify cold restart (new VaultService instance, NEVER unlocked in this process!)
    await vault.stop();
    vault = new VaultService({
      stateDir,
      configDir,
      allowTestEnvOverrides: true,
      cliApprovalPrompter: async () => 'deny',
    });
    await vault.start();

    assert.equal(vault.isInitialized(), true);
    assert.equal(vault.isLocked(), true);

    // Status while locked reports lockedMetadataAvailable + counts
    const stLocked = await runCliCapture(['tools', 'vault', 'status'], configDir);
    assert.equal(stLocked.exitCode, 0);
    assert.equal(stLocked.json.locked, true);
    assert.equal(stLocked.json.allowLockedMetadataList, true);
    assert.equal(stLocked.json.lockedMetadataAvailable, true);
    assert.equal(stLocked.json.itemCount, 4);
    assert.equal(stLocked.json.hiddenDeniedCount, 1);

    // Locked list returns all 4 visible platforms/accounts without needing unlock
    const listAllLocked = await runCliCapture(['tools', 'vault', 'list'], configDir);
    assert.equal(listAllLocked.exitCode, 0);
    assert.equal(listAllLocked.json.locked, true);
    assert.equal(listAllLocked.json.metadataOnly, true);
    assert.equal(listAllLocked.json.total, 4);
    assert.equal(listAllLocked.json.hiddenDeniedCount, 1);
    assert.equal(
      listAllLocked.json.items.some((i) => i.id === deniedId || i.id === deletedId),
      false,
    );

    // Locked get works for visible item (includes ahvault:// refs, zero secrets) & blocks denied/deleted
    const getLocked = await runCliCapture(['tools', 'vault', 'get', '--id', ghId], configDir);
    assert.equal(getLocked.exitCode, 0);
    assert.equal(getLocked.json.locked, true);
    assert.equal(getLocked.json.metadataOnly, true);
    assert.equal(getLocked.json.item.username, 'alice@corp.example');
    assert.equal(getLocked.json.item.hasTotp, true);
    assert.equal(getLocked.json.item.references.passwordRef, `ahvault://${ghId}/password`);
    assert.equal(getLocked.json.item.references.totpRef, `ahvault://${ghId}/totp`);
    assert.equal(getLocked.stdout.includes('GH-SuperSecret-Password!99'), false);
    assert.equal(getLocked.stdout.includes('GITHUB-RECOVERY-CODE-777777'), false);

    const getDeniedLocked = await runCliCapture(
      ['tools', 'vault', 'get', '--id', deniedId],
      configDir,
    );
    assert.equal(getDeniedLocked.exitCode, 1);
    assert.equal(getDeniedLocked.json.errorCode, 'ITEM_NOT_ACCESSIBLE');

    // Secret-using / mutating operations MUST still fail with VAULT_LOCKED while locked!
    const lockedAudit = await runCliCapture(['tools', 'vault', 'audit'], configDir);
    assert.equal(lockedAudit.exitCode, 1);
    assert.equal(lockedAudit.json.errorCode, 'VAULT_LOCKED');

    const lockedDelete = await runCliCapture(['tools', 'vault', 'delete', '--id', ghId], configDir);
    assert.equal(lockedDelete.exitCode, 1);
    assert.equal(lockedDelete.json.errorCode, 'VAULT_LOCKED');

    // 3. Rich filtering while locked:
    // 3a. Multi-token --query across title + username + app displayName/windowTitle
    const qMulti = await runCliCapture(
      ['tools', 'vault', 'list', '--query', 'github alice'],
      configDir,
    );
    assert.equal(qMulti.exitCode, 0);
    assert.deepEqual(
      qMulti.json.items.map((i) => i.id),
      [ghId],
    );

    const qAppText = await runCliCapture(
      ['tools', 'vault', 'list', '--query', 'Navicat Prod-Cluster'],
      configDir,
    );
    assert.equal(qAppText.exitCode, 0);
    assert.deepEqual(
      qAppText.json.items.map((i) => i.id),
      [appId],
    );

    // 3b. --username filter
    const fUser = await runCliCapture(
      ['tools', 'vault', 'list', '--username', 'dba_read'],
      configDir,
    );
    assert.equal(fUser.exitCode, 0);
    assert.deepEqual(
      fUser.json.items.map((i) => i.id),
      [appId],
    );

    // 3c. --url exact vs recommended ordering + LAN HTTP + partial host keyword
    const fUrlOrder = await runCliCapture(
      ['tools', 'vault', 'list', '--url', 'https://actions.github.com/settings'],
      configDir,
    );
    assert.equal(fUrlOrder.exitCode, 0);
    assert.deepEqual(
      fUrlOrder.json.items.map((i) => i.id),
      [subGhId, ghId],
      'exact origin match must rank before recommended base-domain match',
    );

    const fUrlLan = await runCliCapture(
      ['tools', 'vault', 'list', '--url', 'http://192.168.1.50:8080/dashboard'],
      configDir,
    );
    assert.equal(fUrlLan.exitCode, 0);
    assert.deepEqual(
      fUrlLan.json.items.map((i) => i.id),
      [lanId],
    );

    const fUrlKeyword = await runCliCapture(
      ['tools', 'vault', 'list', '--url', '192.168.1.50'],
      configDir,
    );
    assert.equal(fUrlKeyword.exitCode, 0);
    assert.deepEqual(
      fUrlKeyword.json.items.map((i) => i.id),
      [lanId],
    );

    // 3d. --app filter (matches displayName / windowTitleContains / appIdentifier)
    const fApp = await runCliCapture(
      ['tools', 'vault', 'list', '--app', 'Prod-Cluster'],
      configDir,
    );
    assert.equal(fApp.exitCode, 0);
    assert.deepEqual(
      fApp.json.items.map((i) => i.id),
      [appId],
    );

    // 3e. Multiple --tag (AND semantics), --category, --favorite, --has-totp, invalid category
    const fMultiTag = await runCliCapture(
      ['tools', 'vault', 'list', '--tag', 'dev', '--tag', 'prod'],
      configDir,
    );
    assert.equal(fMultiTag.exitCode, 0);
    assert.deepEqual(
      fMultiTag.json.items.map((i) => i.id),
      [ghId],
    );

    const fFav = await runCliCapture(['tools', 'vault', 'list', '--favorite'], configDir);
    assert.equal(fFav.exitCode, 0);
    assert.equal(fFav.json.total, 2);

    const fTotp = await runCliCapture(['tools', 'vault', 'list', '--has-totp'], configDir);
    assert.equal(fTotp.exitCode, 0);
    assert.deepEqual(
      fTotp.json.items.map((i) => i.id),
      [ghId],
    );

    const fCatApp = await runCliCapture(['tools', 'vault', 'list', '--category', 'app'], configDir);
    assert.equal(fCatApp.exitCode, 0);
    assert.deepEqual(
      fCatApp.json.items.map((i) => i.id),
      [appId],
    );

    const fBadCat = await runCliCapture(
      ['tools', 'vault', 'list', '--category', 'bogus'],
      configDir,
    );
    assert.equal(fBadCat.exitCode, 1);
    assert.equal(fBadCat.json.errorCode, 'INVALID_ARGUMENT');

    // 3f. Pagination while locked
    const page1 = await runCliCapture(
      ['tools', 'vault', 'list', '--limit', '2', '--offset', '0'],
      configDir,
    );
    assert.equal(page1.exitCode, 0);
    assert.equal(page1.json.items.length, 2);
    assert.equal(page1.json.hasMore, true);
    assert.equal(page1.json.nextOffset, 2);

    // 4. Stale revision detection refuses mismatched index
    const tamperedIndex = JSON.parse(readFileSync(vault.cliIndexFilePath, 'utf8'));
    tamperedIndex.revision = tamperedIndex.revision + 99;
    writeFileSync(vault.cliIndexFilePath, JSON.stringify(tamperedIndex, null, 2) + '\n', {
      mode: 0o600,
    });
    const staleList = await runCliCapture(['tools', 'vault', 'list'], configDir);
    assert.equal(staleList.exitCode, 1);
    assert.equal(staleList.json.errorCode, 'VAULT_LOCKED');

    // 5. Upgrade scenario: missing index before first unlock -> clear status & rebuilt on unlock
    unlinkSync(vault.cliIndexFilePath);
    const missingStatus = await runCliCapture(['tools', 'vault', 'status'], configDir);
    assert.equal(missingStatus.exitCode, 0);
    assert.equal(missingStatus.json.lockedMetadataAvailable, false);
    assert.equal(missingStatus.json.lockedMetadataReason, 'not_synced_yet');

    const missingList = await runCliCapture(['tools', 'vault', 'list'], configDir);
    assert.equal(missingList.exitCode, 1);
    assert.equal(missingList.json.errorCode, 'VAULT_LOCKED');

    await vault.unlock('LockedCatalog#2027!');
    assert.equal(existsSync(vault.cliIndexFilePath), true);

    // 6. Global deny policies hide 'inherit' items from locked index too!
    vault.updateSettings({
      cli: {
        ...vault.getCliSettings(),
        blindFillPolicy: 'deny',
        processInjectionPolicy: 'deny',
      },
    });
    vault.lock(false);
    const denyInheritedList = await runCliCapture(['tools', 'vault', 'list'], configDir);
    assert.equal(denyInheritedList.exitCode, 0);
    // Only subGhId (allow-blind) and appId (ask) remain visible; ghId & lanId (inherit) + deniedId (deny) are hidden
    assert.equal(denyInheritedList.json.total, 2);
    assert.equal(denyInheritedList.json.hiddenDeniedCount, 3);
    assert.deepEqual(
      new Set(denyInheritedList.json.items.map((i) => i.id)),
      new Set([subGhId, appId]),
    );

    // 7. Disabling allowLockedMetadataList immediately removes index file & blocks locked list
    await vault.unlock('LockedCatalog#2027!');
    vault.updateSettings({
      cli: {
        ...vault.getCliSettings(),
        blindFillPolicy: 'ask',
        processInjectionPolicy: 'ask',
        allowLockedMetadataList: false,
      },
    });
    assert.equal(existsSync(vault.cliIndexFilePath), false);
    vault.lock(false);

    const policyOffStatus = await runCliCapture(['tools', 'vault', 'status'], configDir);
    assert.equal(policyOffStatus.exitCode, 0);
    assert.equal(policyOffStatus.json.allowLockedMetadataList, false);
    assert.equal(policyOffStatus.json.lockedMetadataAvailable, false);

    const policyOffList = await runCliCapture(['tools', 'vault', 'list'], configDir);
    assert.equal(policyOffList.exitCode, 1);
    assert.equal(policyOffList.json.errorCode, 'VAULT_LOCKED');
  } finally {
    await vault.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
