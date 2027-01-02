import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  } finally {
    await vault.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
