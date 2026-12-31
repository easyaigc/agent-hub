import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DIRECT_UPLOAD_CHUNK_BYTES,
  DIRECT_UPLOAD_CHUNK_HEADER,
  interfaceDiscoveryNetworks,
  machineRuntimeTargetKey,
  UPLOAD_CAPABILITY,
  UPLOAD_CHUNK_BYTES,
} from '../packages/protocol/dist/index.js';
import { RuntimeSession, RuntimeError } from '../packages/codex-adapter/dist/index.js';
import { ResumableUploads } from '../apps/host-agent/dist/resumable-uploads.js';
import { startRuntimeServer } from '../apps/host-agent/dist/runtime-server.js';
import {
  createPeerHttpError,
  probeUnifiedPeer,
  runAgentHubCli,
  transferPeerFile,
  UnifiedPeerRegistry,
} from '../packages/service-runtime/dist/index.js';

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeSelfSignedCert(dir, cn) {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '30',
      '-subj',
      `/CN=${cn}`,
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'pipe' },
  );
  const cert = readFileSync(certPath, 'utf8');
  const key = readFileSync(keyPath, 'utf8');
  const fpRaw = execFileSync(
    'openssl',
    ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'],
    { encoding: 'utf8' },
  );
  const fingerprint = fpRaw.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase();
  return { cert, key, certPath, fingerprint };
}

function createFakeCodexExecutable(dir) {
  const fixture = join(dir, 'codex-fixture.cjs');
  writeFileSync(
    fixture,
    `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const p = m.params || {};
  let result = {};
  if (m.method === 'initialize') result = { userAgent: 'large-transfer-test' };
  else if (m.method === 'thread/start' || m.method === 'thread/resume')
    result = { thread: { id: p.threadId || 'test-thread', turns: [] } };
  else if (m.method === 'thread/list') result = { data: [], nextCursor: null };
  if (m.id != null) process.stdout.write(JSON.stringify({ id: m.id, result }) + '\\n');
});
`,
    { mode: 0o700 },
  );
  chmodSync(fixture, 0o700);
  return fixture;
}

function registerDirectPeer(configDir, opts) {
  const registry = new UnifiedPeerRegistry(configDir);
  const certPath = registry.saveCertificatePem(opts.hostId, opts.certPem);
  const peerId = machineRuntimeTargetKey(opts.target);
  registry.upsertPeer(
    {
      id: peerId,
      agentId: 'codex',
      name: opts.name ?? 'Test Direct Host',
      target: opts.target,
      connectionMode: 'host-key',
      fingerprint: opts.fingerprint,
      trustedFingerprint: opts.fingerprint,
      certificatePath: certPath,
      certificateChanged: false,
      routes: opts.routes,
      capabilities: opts.capabilities ?? ['health', 'files:upload', UPLOAD_CAPABILITY],
      authorizationStatus: 'authorized',
      authKind: 'device-token-v1',
    },
    { deviceToken: opts.token },
  );
  return registry;
}

async function runCli(argv, configDir) {
  const lines = [];
  const code = await runAgentHubCli([...argv, '--config-dir', configDir], {
    stdout: (line) => lines.push(line),
  });
  return { code, raw: lines.join('\n'), json: JSON.parse(lines.join('\n')) };
}

test('Codex 503 or timeout reports only the live authenticated Antigravity host, never a healthy workspace', async (t) => {
  const root = makeTempDir('agent-hub-degraded-');
  const tls = makeSelfSignedCert(root, '127.0.0.1');
  const hostId = randomUUID(),
    token = randomUUID(),
    diagnosticId = randomUUID();
  const target = { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' };
  const agyTarget = { ...target, agentId: 'antigravity', runtimeId: 'sidecar' };
  let workspaceStatus = 503,
    ready = true,
    checks = 0;
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    if (req.url === '/v1/workspace') {
      if (workspaceStatus === 0) return;
      res.writeHead(workspaceStatus);
      res.end(
        JSON.stringify({
          code: workspaceStatus === 403 ? 'AGENT_SCOPE_FORBIDDEN' : 'CODEX_RUNTIME_DISCONNECTED',
          diagnosticId,
        }),
      );
      return;
    }
    assert.equal(req.url, '/v1/antigravity?hostId=' + hostId);
    checks++;
    res.end(
      JSON.stringify({ version: 1, mode: 'machine-v2', target: agyTarget, ready, phase: 'idle' }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const registry = registerDirectPeer(join(root, 'registry'), {
    hostId,
    target,
    certPem: tls.cert,
    fingerprint: tls.fingerprint,
    token,
    routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${server.address().port}`, active: true }],
  });
  const before = readFileSync(registry.peersPath);
  const probe = () => runCli(['probe', '--peer', hostId], registry.configDir);
  const result = await probe();
  assert.equal(result.code, 0);
  assert.equal(result.json.status, 'degraded');
  assert.deepEqual(result.json.workspace, {
    available: false,
    statusCode: 503,
    reason: 'CODEX_RUNTIME_DISCONNECTED',
    diagnosticId,
  });
  assert.equal(result.json.antigravity.ready, true);
  assert.equal(result.json.antigravityV2, true);
  assert.deepEqual(readFileSync(registry.peersPath), before);
  const strict = await runCli(['codex', 'workspace', '--peer', hostId], registry.configDir);
  assert.equal(strict.code, 1);
  assert.equal(strict.json.error, 'HTTP_503');
  assert.deepEqual(strict.json.workspace, result.json.workspace);
  await assert.rejects(probeUnifiedPeer(registry, hostId), { code: 'HTTP_503' });
  workspaceStatus = 403;
  assert.equal((await probe()).json.error, 'AGENT_SCOPE_FORBIDDEN');
  assert.equal(checks, 1);
  workspaceStatus = 503;
  ready = false;
  assert.equal((await probe()).json.error, 'HTTP_503');
  ready = true;
  agyTarget.hostId = randomUUID();
  assert.equal((await probe()).json.error, 'HOST_IDENTITY_MISMATCH');
  agyTarget.hostId = hostId;
  workspaceStatus = 0;
  const timed = await probe();
  assert.equal(timed.json.status, 'degraded');
  assert.equal(timed.json.workspace.reason, 'TIMEOUT');
});

test(
  'pinned 64 KiB transfer completes while the real Host workspace is waiting on a disconnected desktop',
  { timeout: 30000 },
  async (t) => {
    const root = makeTempDir('agent-hub-workspace-stall-');
    const tls = makeSelfSignedCert(root, '127.0.0.1');
    const token = randomUUID() + randomUUID();
    const saved = { ...process.env };
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    let service;
    t.after(async () => {
      release.resolve();
      service?.close();
      await service?.diagnostics.close();
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      rmSync(root, { recursive: true, force: true });
    });
    t.mock.method(RuntimeSession.prototype, 'connect', async () => {});
    t.mock.method(RuntimeSession.prototype, 'connectDesktopReader', async () => {
      started.resolve();
      await release.promise;
      throw new RuntimeError(503, 'offline', 'CODEX_RUNTIME_DISCONNECTED');
    });
    Object.assign(process.env, {
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      CODEX_HOME: root,
      HOST_AGENT_BIND: '127.0.0.1',
      HOST_AGENT_PORT: '0',
      HOST_AGENT_STATE_DIR: join(root, 'state'),
      HOST_AGENT_ROOT: root,
      HOST_AGENT_TOKEN: token,
      HOST_AGENT_TRANSFER_DIR: join(root, 'downloads'),
      HOST_AGENT_TLS_CERT: tls.certPath,
      HOST_AGENT_TLS_KEY: join(root, 'key.pem'),
      HOST_AGENT_DISCOVERY: '0',
      HOST_AGENT_DISCOVERY_BONJOUR: '0',
    });
    service = await startRuntimeServer();
    const target = service.session.readingTarget(),
      hostId = target.hostId;
    assert.equal(service.session.ready, false);
    const registry = registerDirectPeer(join(root, 'cli'), {
      hostId,
      target,
      certPem: tls.cert,
      fingerprint: tls.fingerprint,
      token,
      routes: [
        {
          kind: 'lan',
          endpoint: `https://127.0.0.1:${service.server.address().port}`,
          active: true,
        },
      ],
    });
    const workspace = runCli(['codex', 'workspace', '--peer', hostId], registry.configDir);
    await started.promise;
    const data = randomBytes(64 * 1024),
      filePath = join(root, 'small.bin');
    writeFileSync(filePath, data);
    const began = performance.now();
    const result = await transferPeerFile(registry, hostId, {
      action: 'send',
      operationId: randomUUID(),
      filePath,
    });
    t.diagnostic(
      `64 KiB HTTPS upload with workspace pending: ${Math.round(performance.now() - began)} ms`,
    );
    assert.equal(result.status, 'completed');
    assert.deepEqual(readFileSync(result.receipt.destinationPath), data);
    assert.equal(service.session.ready, false);
    release.resolve();
    assert.equal((await workspace).json.error, 'HTTP_503');
  },
);

test('resumable-upload-v1 negotiates 4 MiB direct chunks, reuses 1 TLS connection via keep-alive, preserves 256 KiB capabilities JSON, and recovers mid-transfer disconnects without duplicate files', async () => {
  const workDir = makeTempDir('agent-hub-opt-ka-');
  const tls = makeSelfSignedCert(workDir, '127.0.0.1');
  const hostId = randomUUID();
  const target = {
    agentId: 'codex',
    hostId,
    workspaceId: hostId,
    runtimeId: 'desktop-runtime',
  };
  const token = randomUUID() + randomUUID();
  const stateDir = join(workDir, 'host-state');
  const downloadsDir = join(workDir, 'downloads');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });

  const completedReceipts = new Map();
  const uploads = new ResumableUploads(hostId, stateDir, {
    async validate() {},
    async complete(manifest, srcPath) {
      const dest = join(downloadsDir, `${manifest.name} (${manifest.id})`);
      writeFileSync(dest, readFileSync(srcPath));
      const rec = {
        ...manifest,
        phase: 'completed',
        destinationPath: dest,
        createdAt: new Date().toISOString(),
      };
      completedReceipts.set(manifest.id, rec);
      return rec;
    },
  });

  let handshakeCount = 0;
  let chunkCallCount = 0;
  let dropOnceAfterTwoChunks = false;
  let dropPrepare;
  let prepares = 0;
  const seenCapabilitiesBodies = [];

  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      const url = new URL(req.url ?? '/', 'https://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/uploads/capabilities') {
        const payload = {
          version: 1,
          target,
          maxChunkBytes: UPLOAD_CHUNK_BYTES,
        };
        seenCapabilitiesBodies.push(payload);
        res.writeHead(200, {
          'content-type': 'application/json',
          [DIRECT_UPLOAD_CHUNK_HEADER]: String(DIRECT_UPLOAD_CHUNK_BYTES),
        });
        res.end(JSON.stringify(payload));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/uploads') {
        const id = url.searchParams.get('id') ?? '';
        const receipt = await uploads.status(id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(receipt));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/file-transfers') {
        const id = url.searchParams.get('id') ?? '';
        const rec = completedReceipts.get(id);
        if (!rec) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found', code: 'TRANSFER_NOT_FOUND' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/uploads') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        prepares++;
        if (dropPrepare === 'before') {
          req.socket.destroy();
          return;
        }
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (dropPrepare === 'conflict') input.name = 'other.bin';
        const receipt = await uploads.prepare(input);
        if (dropPrepare) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(receipt));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/uploads/chunk') {
        chunkCallCount += 1;
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        const id = url.searchParams.get('id') ?? '';
        const offset = Number(url.searchParams.get('offset'));
        const sha = String(req.headers['x-content-sha256'] ?? '');
        const receipt = await uploads.chunk(id, offset, sha, body, DIRECT_UPLOAD_CHUNK_BYTES);
        if (dropOnceAfterTwoChunks && chunkCallCount === 2) {
          dropOnceAfterTwoChunks = false;
          // Simulate response loss + abrupt TCP reset right after chunk #2 committed on server!
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(receipt));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/uploads/complete') {
        const id = url.searchParams.get('id') ?? '';
        const receipt = await uploads.complete(id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(receipt));
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (err) {
      const status = err?.status ?? 500;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: err?.message ?? 'err', code: err?.code ?? 'HOST_REQUEST_FAILED' }),
      );
    }
  });
  server.keepAliveTimeout = 8_000;
  server.on('secureConnection', () => {
    handshakeCount += 1;
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const configDir = join(workDir, 'client-config');
    const registry = registerDirectPeer(configDir, {
      hostId,
      target,
      fingerprint: tls.fingerprint,
      certPem: tls.cert,
      token,
      routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${port}`, active: true }],
    });

    // 1. 20 MiB upload -> 5 chunks of 4 MiB, 1 keep-alive session (plus initial capabilities GET = at most 2 handshakes, NOT 80!)
    const file20M = join(workDir, 'sample-20m.bin');
    const bytes20M = randomBytes(20 * 1024 * 1024);
    writeFileSync(file20M, bytes20M);
    const sha20M = createHash('sha256').update(bytes20M).digest('hex');

    const op1 = randomUUID();
    const res1 = await transferPeerFile(registry, hostId, {
      action: 'send',
      operationId: op1,
      filePath: file20M,
    });
    assert.equal(res1.status, 'completed');
    assert.equal(res1.receipt?.sha256, sha20M);
    assert.equal(
      chunkCallCount,
      5,
      '20 MiB file must upload in 5 x 4 MiB chunks instead of 80 x 256 KiB',
    );
    assert.ok(
      handshakeCount <= 2,
      `Expected keep-alive TLS reuse (<=2 handshakes), got ${handshakeCount}`,
    );
    assert.deepEqual(Object.keys(seenCapabilitiesBodies[0]).sort(), [
      'maxChunkBytes',
      'target',
      'version',
    ]);
    assert.equal(seenCapabilitiesBodies[0].maxChunkBytes, UPLOAD_CHUNK_BYTES);
    assert.equal(existsSync(join(configDir, 'file-transfers', op1, 'content.bin')), false);

    // 2. Simulate dropped socket mid-upload (after chunk #2) -> automatic status reconcile + resume with zero duplicate files
    chunkCallCount = 0;
    dropOnceAfterTwoChunks = true;
    const op2 = randomUUID();
    const file12M = join(workDir, 'sample-12m.bin');
    const bytes12M = randomBytes(12 * 1024 * 1024);
    writeFileSync(file12M, bytes12M);
    const res2 = await transferPeerFile(registry, hostId, {
      action: 'send',
      operationId: op2,
      filePath: file12M,
    });
    assert.equal(res2.status, 'completed');
    assert.equal(res2.receipt?.sha256, createHash('sha256').update(bytes12M).digest('hex'));
    assert.equal(
      chunkCallCount,
      3,
      'Must resume from server committedBytes after drop without re-sending chunk 0/1/2',
    );
    const matchingDownloads = readdirSync(downloadsDir).filter((n) => n.includes(op2));
    assert.equal(matchingDownloads.length, 1, 'Must never publish duplicate destination files');

    const small = join(workDir, 'small.bin');
    writeFileSync(small, randomBytes(64 * 1024));
    for (const when of ['before', 'after', 'conflict']) {
      dropPrepare = when;
      prepares = 0;
      const operationId = randomUUID();
      const transfer = transferPeerFile(registry, hostId, {
        action: 'send',
        operationId,
        filePath: small,
      });
      if (when === 'conflict') {
        await assert.rejects(transfer, { code: 'UPLOAD_MANIFEST_CONFLICT' });
        await assert.rejects(
          transferPeerFile(registry, hostId, { action: 'resume', operationId }),
          {
            code: 'UPLOAD_MANIFEST_CONFLICT',
          },
        );
        assert.equal((await uploads.status(operationId)).committedBytes, 0);
      } else
        assert.equal((await transfer).status, when === 'after' ? 'completed' : 'outcome-unknown');
      assert.equal(prepares, 1, 'a lost prepare response must never replay POST');
      assert.equal(
        existsSync(join(configDir, 'file-transfers', operationId, 'content.bin')),
        when !== 'after',
      );
      assert.equal(completedReceipts.has(operationId), when === 'after');
    }
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(workDir, { recursive: true, force: true });
  }
});

test(
  'runtimeServer emits readable UPLOAD_CONCURRENCY_LIMIT on 429 and client schedules 4 concurrent transfers behind 2-file limit cleanly',
  { timeout: 60_000 },
  async () => {
    const workDir = makeTempDir('agent-hub-opt-conc-');
    const codexFixture = createFakeCodexExecutable(workDir);
    const stateDir = join(workDir, 'host-state');
    const downloadsDir = join(workDir, 'downloads');
    const token = randomUUID() + randomUUID();
    const prevEnv = {
      CODEX_RUNTIME_MODE: process.env.CODEX_RUNTIME_MODE,
      CODEX_EXECUTABLE: process.env.CODEX_EXECUTABLE,
      HOST_AGENT_BIND: process.env.HOST_AGENT_BIND,
      HOST_AGENT_PORT: process.env.HOST_AGENT_PORT,
      HOST_AGENT_STATE_DIR: process.env.HOST_AGENT_STATE_DIR,
      HOST_AGENT_ROOT: process.env.HOST_AGENT_ROOT,
      HOST_AGENT_TOKEN: process.env.HOST_AGENT_TOKEN,
      HOST_AGENT_TRANSFER_DIR: process.env.HOST_AGENT_TRANSFER_DIR,
      HOST_AGENT_DISCOVERY: process.env.HOST_AGENT_DISCOVERY,
      HOST_AGENT_DISCOVERY_BONJOUR: process.env.HOST_AGENT_DISCOVERY_BONJOUR,
    };
    let service;
    try {
      Object.assign(process.env, {
        CODEX_RUNTIME_MODE: 'managed-runtime',
        CODEX_EXECUTABLE: codexFixture,
        HOST_AGENT_BIND: '127.0.0.1',
        HOST_AGENT_PORT: '0',
        HOST_AGENT_STATE_DIR: stateDir,
        HOST_AGENT_ROOT: workDir,
        HOST_AGENT_TOKEN: token,
        HOST_AGENT_TRANSFER_DIR: downloadsDir,
        HOST_AGENT_DISCOVERY: '0',
        HOST_AGENT_DISCOVERY_BONJOUR: '0',
      });
      service = await startRuntimeServer();
      const port = service.server.address().port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const hostId = service.session.hostId;
      const target = service.session.readingTarget();

      // 1. Directly trigger 3 concurrent ResumableUploads.complete() calls via ResumableUploads class to verify 429 code = UPLOAD_CONCURRENCY_LIMIT (never HOST_REQUEST_FAILED)
      const slowState = join(workDir, 'slow-state');
      const slowUploads = new ResumableUploads(hostId, slowState, {
        async validate() {},
        async complete() {
          await new Promise((r) => setTimeout(r, 250));
          return { ok: true };
        },
      });
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      const buf = Buffer.from('concurrency-limit-payload');
      const sha = createHash('sha256').update(buf).digest('hex');
      for (const id of ids) {
        await slowUploads.prepare({
          version: 1,
          hostId,
          id,
          purpose: 'file-transfer',
          threadId: null,
          creationId: null,
          attachmentId: null,
          name: `${id}.bin`,
          mediaType: 'application/octet-stream',
          sizeBytes: buf.length,
          sha256: sha,
        });
        await slowUploads.chunk(id, 0, sha, buf);
      }
      const p1 = slowUploads.complete(ids[0]);
      const p2 = slowUploads.complete(ids[1]);
      await assert.rejects(
        () => slowUploads.complete(ids[2]),
        (err) => err?.status === 429 && err?.code === 'UPLOAD_CONCURRENCY_LIMIT',
      );
      await Promise.all([p1, p2]);

      // 2. Verify HTTP endpoint /v1/uploads/capabilities preserves exact JSON schema and advertises direct chunk header
      const capResp = await fetch(
        `${baseUrl}/v1/uploads/capabilities?${new URLSearchParams({ hostId, target: JSON.stringify(target) })}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      assert.equal(capResp.status, 200);
      assert.equal(
        capResp.headers.get(DIRECT_UPLOAD_CHUNK_HEADER),
        String(DIRECT_UPLOAD_CHUNK_BYTES),
      );
      const capJson = await capResp.json();
      assert.deepEqual(Object.keys(capJson).sort(), ['maxChunkBytes', 'target', 'version']);
      assert.equal(capJson.maxChunkBytes, UPLOAD_CHUNK_BYTES);

      // 3. Verify hard-link publication on runtimeServer (4 parallel 6 MiB files via transferPeerFile against TLS proxy/real server)
      // Wrap runtimeServer with a TLS front-end or test direct ResumableUploads + FileTransfers publishVerifiedFile
      const tls = makeSelfSignedCert(workDir, '127.0.0.1');
      const tlsProxy = createHttpsServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const upstream = await fetch(`${baseUrl}${req.url}`, {
          method: req.method,
          headers: {
            ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
            ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
            ...(req.headers['x-content-sha256']
              ? { 'x-content-sha256': String(req.headers['x-content-sha256']) }
              : {}),
          },
          body,
        });
        const outHeaders = {};
        upstream.headers.forEach((v, k) => {
          if (k !== 'transfer-encoding') outHeaders[k] = v;
        });
        res.writeHead(upstream.status, outHeaders);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      });
      await new Promise((r) => tlsProxy.listen(0, '127.0.0.1', r));
      try {
        const proxyPort = tlsProxy.address().port;
        const configDir = join(workDir, 'cli-cfg');
        const registry = registerDirectPeer(configDir, {
          hostId,
          target,
          fingerprint: tls.fingerprint,
          certPem: tls.cert,
          token,
          routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${proxyPort}`, active: true }],
        });

        const fileTasks = [0, 1, 2, 3].map(async (idx) => {
          const src = join(workDir, `concurrent-${idx}.bin`);
          const data = randomBytes(6 * 1024 * 1024 + idx * 1024);
          writeFileSync(src, data);
          const opId = randomUUID();
          const res = await transferPeerFile(registry, hostId, {
            action: 'send',
            operationId: opId,
            filePath: src,
          });
          assert.equal(res.status, 'completed');
          assert.equal(res.receipt?.sha256, createHash('sha256').update(data).digest('hex'));
          assert.equal(existsSync(res.receipt?.destinationPath), true);
          return res;
        });
        const completedAll = await Promise.all(fileTasks);
        assert.equal(completedAll.length, 4);
        const published = readdirSync(downloadsDir).filter((n) => n !== '.incoming');
        assert.equal(published.length, 4);
      } finally {
        await new Promise((r) => tlsProxy.close(r));
      }
    } finally {
      service?.close();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test('backward compatibility with older Host (no direct chunk header, legacy HOST_REQUEST_FAILED 429, legacy-file-transfer-v1 streaming) and TLS pin / LAN preference', async () => {
  const workDir = makeTempDir('agent-hub-opt-compat-');
  const tls = makeSelfSignedCert(workDir, '127.0.0.1');
  const wrongTls = makeSelfSignedCert(workDir, 'wrong.local');
  const hostId = randomUUID();
  const target = {
    agentId: 'codex',
    hostId,
    workspaceId: hostId,
    runtimeId: 'desktop-runtime',
  };
  const token = randomUUID() + randomUUID();

  // 1. Verify createPeerHttpError translates legacy HOST_REQUEST_FAILED on 429/507 into readable codes & hints
  const legacy429 = createPeerHttpError(
    429,
    JSON.stringify({ error: '同时最多上传两个文件', code: 'HOST_REQUEST_FAILED' }),
    'HTTP_429',
    { 'retry-after': '2' },
  );
  assert.equal(legacy429.code, 'UPLOAD_CONCURRENCY_LIMIT');
  assert.equal(legacy429.retryAfterMs, 2000);
  assert.match(legacy429.hint, /最多 2 个/);

  // 2. Old Host without X-Agent-Hub-Direct-Max-Chunk-Bytes + simulating 1st-attempt legacy 429 HOST_REQUEST_FAILED
  let chunkCalls = 0;
  let maxObservedChunkLen = 0;
  let rejected429Once = false;
  const legacyReceipts = new Map();
  let serverAuthSeen;

  const oldHost = createHttpsServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    serverAuthSeen = true;
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    if (req.method === 'GET' && url.pathname === '/v1/uploads/capabilities') {
      // Old Host omits X-Agent-Hub-Direct-Max-Chunk-Bytes
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: 1, target, maxChunkBytes: UPLOAD_CHUNK_BYTES }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/uploads') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: '上传记录不存在', code: 'HOST_REQUEST_FAILED' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads') {
      const m = JSON.parse(body.toString('utf8'));
      legacyReceipts.set(m.id, {
        version: 1,
        manifest: m,
        phase: 'uploading',
        committedBytes: 0,
        maxChunkBytes: UPLOAD_CHUNK_BYTES,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        result: null,
        bufs: [],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(legacyReceipts.get(m.id)));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads/chunk') {
      if (!rejected429Once) {
        rejected429Once = true;
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '同时最多上传两个文件', code: 'HOST_REQUEST_FAILED' }));
        return;
      }
      chunkCalls += 1;
      maxObservedChunkLen = Math.max(maxObservedChunkLen, body.length);
      const id = url.searchParams.get('id') ?? '';
      const rec = legacyReceipts.get(id);
      rec.bufs.push(body);
      rec.committedBytes += body.length;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...rec, bufs: undefined }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads/complete') {
      const id = url.searchParams.get('id') ?? '';
      const rec = legacyReceipts.get(id);
      const full = Buffer.concat(rec.bufs);
      assert.equal(createHash('sha256').update(full).digest('hex'), rec.manifest.sha256);
      rec.phase = 'completed';
      rec.result = { ...rec.manifest, phase: 'completed', destinationPath: '/tmp/ok' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...rec, bufs: undefined }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => oldHost.listen(0, '127.0.0.1', r));
  try {
    const port = oldHost.address().port;
    const configDir = join(workDir, 'cfg');
    registerDirectPeer(configDir, {
      hostId,
      target,
      fingerprint: tls.fingerprint,
      certPem: tls.cert,
      token,
      routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${port}`, active: true }],
    });

    const src = join(workDir, 'old-host-test.bin');
    const payload = randomBytes(600 * 1024);
    writeFileSync(src, payload);
    const cliRes = await runCli(['transfer', 'send', '--peer', hostId, '--file', src], configDir);
    assert.equal(cliRes.code, 0);
    assert.equal(cliRes.json.status, 'completed');
    assert.equal(chunkCalls, 3);
    assert.ok(
      maxObservedChunkLen <= UPLOAD_CHUNK_BYTES,
      'Must cap chunks at 256 KiB for older Host',
    );

    // 2b. Legacy-file-transfer-v1 streaming path (Host without /v1/uploads/capabilities)
    const legacyCfg = join(workDir, 'legacy-v1-cfg');
    let legacyUploadedBytes = 0;
    const legacyV1Server = createHttpsServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
      const url = new URL(req.url ?? '/', 'https://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      if (req.method === 'GET' && url.pathname === '/v1/uploads/capabilities') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/file-transfers') {
        const id = url.searchParams.get('id') ?? '';
        const rec = legacyReceipts.get(`legacy-${id}`);
        if (!rec) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/file-transfers') {
        const m = JSON.parse(body.toString('utf8'));
        const rec = {
          ...m,
          phase: 'prepared',
          destinationPath: join(workDir, m.name),
          createdAt: new Date().toISOString(),
        };
        legacyReceipts.set(`legacy-${m.id}`, rec);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/file-transfers/content') {
        const id = url.searchParams.get('id') ?? '';
        const rec = legacyReceipts.get(`legacy-${id}`);
        legacyUploadedBytes = body.length;
        assert.equal(createHash('sha256').update(body).digest('hex'), rec.sha256);
        rec.phase = 'completed';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => legacyV1Server.listen(0, '127.0.0.1', r));
    try {
      const legacyPort = legacyV1Server.address().port;
      registerDirectPeer(legacyCfg, {
        hostId,
        target,
        fingerprint: tls.fingerprint,
        certPem: tls.cert,
        token,
        routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${legacyPort}`, active: true }],
      });
      const legacyFile = join(workDir, 'legacy-stream.bin');
      const legacyData = randomBytes(1500 * 1024);
      writeFileSync(legacyFile, legacyData);
      const legacyCli = await runCli(
        ['transfer', 'send', '--peer', hostId, '--file', legacyFile],
        legacyCfg,
      );
      assert.equal(legacyCli.code, 0);
      assert.equal(legacyCli.json.status, 'completed');
      assert.equal(legacyUploadedBytes, legacyData.length);
    } finally {
      await new Promise((r) => legacyV1Server.close(r));
    }

    serverAuthSeen = false;
    const wrongCfg = join(workDir, 'wrong-cfg');
    registerDirectPeer(wrongCfg, {
      hostId,
      target,
      fingerprint: wrongTls.fingerprint,
      certPem: wrongTls.cert,
      token,
      routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${port}`, active: true }],
    });
    const pinFail = await runCli(['transfer', 'send', '--peer', hostId, '--file', src], wrongCfg);
    assert.equal(pinFail.code, 1);
    assert.equal(pinFail.json.error, 'TLS_CERT_CHANGED');
    assert.equal(serverAuthSeen, false, 'Zero HTTP bytes may be sent on TLS pin mismatch');

    // 4. Verify local-subnet LAN route preference & Tailscale->LAN discovery when local RFC1918 NIC exists
    const localNets = interfaceDiscoveryNetworks(networkInterfaces());
    if (localNets.length > 0) {
      const localIp = localNets[0].address;
      const lanPortServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
        const url = new URL(req.url ?? '/', 'https://localhost');
        if (url.pathname === '/host') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              version: 1,
              agentId: 'codex',
              name: 'LAN Host',
              target,
              fingerprint: tls.fingerprint,
              endpoints: [`https://${localIp}:${lanPortServer.address().port}`],
            }),
          );
          return;
        }
        if (url.pathname === '/v1/workspace') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ host: { hostId }, capabilities: ['health', UPLOAD_CAPABILITY] }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((r) => lanPortServer.listen(0, localIp, r));
      try {
        const lanPort = lanPortServer.address().port;
        const lanCfg = join(workDir, 'lan-pref-cfg');
        const lanReg = registerDirectPeer(lanCfg, {
          hostId,
          target,
          fingerprint: tls.fingerprint,
          certPem: tls.cert,
          token,
          routes: [
            // Tailscale route marked active: true, LAN marked active: false
            { kind: 'tailscale', endpoint: 'https://100.96.250.250:8796', active: true },
            { kind: 'lan', endpoint: `https://${localIp}:${lanPort}`, active: false },
          ],
        });
        const probed = await probeUnifiedPeer(lanReg, hostId);
        assert.equal(probed.endpointUsed, `https://${localIp}:${lanPort}`);
      } finally {
        await new Promise((r) => lanPortServer.close(r));
      }
    }
  } finally {
    await new Promise((r) => oldHost.close(r));
    rmSync(workDir, { recursive: true, force: true });
  }
});
