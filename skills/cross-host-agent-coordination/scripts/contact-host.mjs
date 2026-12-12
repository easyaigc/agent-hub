import { parseArgs } from 'node:util';
import { open, readFile, writeFile, rename, mkdir, lstat, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { createGunzip } from 'node:zlib';

const fail = (code) => {
  const error = new Error(code);
  error.code = code;
  throw error;
};
const requireValue = (value, code) => {
  if (!value) fail(code);
};
const digest = (value) => createHash('sha256').update(value).digest('hex');
export const pinnedTlsOptions = async (pin) => {
  if (pin === undefined) return {};
  requireValue(
    pin !== null &&
      typeof pin === 'object' &&
      typeof pin.sha256 === 'string' &&
      /^[a-fA-F0-9]{64}$/.test(pin.sha256) &&
      typeof pin.certificatePath === 'string' &&
      isAbsolute(pin.certificatePath),
    'INVALID_TLS_PIN',
  );
  const stat = await lstat(pin.certificatePath);
  requireValue(
    stat.isFile() && !stat.isSymbolicLink() && stat.size <= 65536,
    'INVALID_TLS_PIN_CERTIFICATE',
  );
  const pem = await readFile(pin.certificatePath, 'utf8');
  let certificate;
  try {
    requireValue(
      /^\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(
        pem,
      ),
      'INVALID_TLS_PIN_CERTIFICATE',
    );
    certificate = new X509Certificate(pem);
    const now = Date.now();
    // This directory contract supplies one self-signed leaf as its own trust anchor.
    // OpenSSL need not verify a trust anchor's self-signature, so check it explicitly.
    requireValue(
      certificate.subject === certificate.issuer &&
        certificate.verify(certificate.publicKey) &&
        Date.parse(certificate.validFrom) <= now &&
        now <= Date.parse(certificate.validTo),
      'INVALID_TLS_PIN_CERTIFICATE',
    );
  } catch {
    fail('INVALID_TLS_PIN_CERTIFICATE');
  }
  const expected = pin.sha256.toLowerCase();
  requireValue(digest(certificate.raw) === expected, 'TLS_PIN_CERTIFICATE_MISMATCH');
  return {
    ca: pem,
    rejectUnauthorized: true,
    // A fresh agent prevents cross-Host reuse and resumed TLS sessions skipping the leaf check.
    agent: false,
    checkServerIdentity: (_hostname, peer) => {
      if (!Buffer.isBuffer(peer.raw) || digest(peer.raw) !== expected) {
        const error = new Error('TLS_PIN_MISMATCH');
        error.code = 'TLS_PIN_MISMATCH';
        return error;
      }
      // TLS has already verified the chain, signatures and validity. Only this exact
      // leaf replaces DNS/IP name matching, including explicitly pinned leaves without SAN.
    },
  };
};
export const CONTEXT_LIMITS = Object.freeze({
  messageBytes: 8 * 1024,
  outputBytes: 16 * 1024,
  responseBytes: 8 * 1024 * 1024,
});
// Catch continuous and whitespace-wrapped Base64/Base64url/hex file bodies.
// Short hashes, UUIDs and ordinary prose are valid coordination metadata.
const hasEncodedPayload = (text) =>
  /data:[^\s,]*;base64,/i.test(text) ||
  [...text.matchAll(/[A-Za-z0-9+/_-]{32,}={0,2}(?:\s+[A-Za-z0-9+/_-]{32,}={0,2})*/g)].some(
    ([block]) => block.replace(/\s/g, '').length >= 256,
  );
const validateTaskText = (text) => {
  requireValue(typeof text === 'string' && text.trim(), 'INVALID_TASK_TEXT');
  requireValue(
    Buffer.byteLength(text) <= CONTEXT_LIMITS.messageBytes,
    'TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER',
  );
  requireValue(!hasEncodedPayload(text), 'ENCODED_PAYLOAD_USE_FILE_TRANSFER');
  requireValue(
    ![...text].some((char) => {
      const code = char.charCodeAt(0);
      return (code < 32 && ![9, 10, 13].includes(code)) || code === 127;
    }),
    'BINARY_TASK_TEXT',
  );
};
async function readTaskText(path, maximum) {
  const file = await open(path, 'r');
  try {
    requireValue((await file.stat()).isFile(), 'REGULAR_TASK_FILE_REQUIRED');
    // A bounded read also covers a file growing after stat; never load a large artifact.
    const bytes = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < bytes.length) {
      const part = await file.read(bytes, size, bytes.length - size, null);
      if (!part.bytesRead) break;
      size += part.bytesRead;
    }
    requireValue(size <= maximum, 'TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER');
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, size),
      );
    } catch {
      fail('INVALID_TASK_TEXT_UTF8');
    }
  } finally {
    await file.close();
  }
}
// Never echo arbitrary error objects, model metadata or encoded content from a Host.
const contextValue = (value, secrets, depth = 0) => {
  if (typeof value === 'string') {
    if (secrets.some((secret) => value.includes(secret))) return '[credential omitted]';
    if (hasEncodedPayload(value)) return '[encoded content omitted]';
    return Buffer.byteLength(value) > 512 ? '[oversized field omitted]' : value;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (depth >= 4) return '[nested details omitted]';
  if (Array.isArray(value))
    return value.slice(0, 50).map((item) => contextValue(item, secrets, depth + 1));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 32)
        .map(([key, item]) => [key, contextValue(item, secrets, depth + 1)]),
    );
  return undefined;
};
const privatePath = async (path, directory = false) => {
  const stat = await lstat(path);
  requireValue(
    !stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile()),
    'UNSAFE_PRIVATE_PATH',
  );
  if (process.platform !== 'win32')
    requireValue(
      !(stat.mode & 0o077) && stat.uid === process.getuid(),
      'UNSAFE_PRIVATE_PERMISSIONS',
    );
};
const atomic = async (path, value) => {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
};
const summary = (value) =>
  Object.fromEntries(
    [
      'hostId',
      'threadId',
      'clientMessageId',
      'clientOperationId',
      'projectId',
      'state',
      'phase',
      'turnId',
      'effort',
      'mode',
      'expectedTurnId',
      'queueSource',
      'queuePresent',
      'canExecuteNow',
      'queueDisposition',
      'status',
      'error',
      'detached',
    ]
      .filter((key) => value?.[key] !== undefined)
      .map((key) => [
        key,
        key === 'error'
          ? typeof value[key] === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(value[key])
            ? value[key]
            : 'REMOTE_ERROR_DETAILS_OMITTED'
          : ['string', 'boolean', 'number'].includes(typeof value[key]) || value[key] === null
            ? value[key]
            : '[details omitted]',
      ]),
  );

export async function main(args = process.argv.slice(2), options = {}) {
  const root = options.directory ?? join(homedir(), '.config', 'agent-hub');
  const writeOutput = options.output ?? console.log;
  let secrets = [];
  const serialize = (value) => JSON.stringify(contextValue(value, secrets));
  const output = (text) => {
    const bounded = serialize(JSON.parse(text));
    requireValue(
      Buffer.byteLength(bounded) + 1 <= CONTEXT_LIMITS.outputBytes,
      'CONTEXT_OUTPUT_TOO_LARGE',
    );
    writeOutput(bounded);
  };
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      'host-id': { type: 'string' },
      'thread-id': { type: 'string' },
      'operation-id': { type: 'string' },
      'text-file': { type: 'string' },
      'project-id': { type: 'string' },
      'no-suitable-reason': { type: 'string' },
      effort: { type: 'string' },
      'permission-mode': { type: 'string' },
      mode: { type: 'string', default: 'auto' },
      'expected-turn-id': { type: 'string' },
      'queued-message-id': { type: 'string' },
      limit: { type: 'string', default: '20' },
      offset: { type: 'string', default: '0' },
      help: { type: 'boolean' },
    },
  });
  const command = positionals[0];
  if (values.help) {
    writeOutput(
      'probe|workspace|history|queue|send|queue-execute|receipt|open|open-status|create|create-status|create-submit --host-id ID [--thread-id ID] [--operation-id ID] [--text-file PATH] [--mode auto|next-turn|queue|steer] [--expected-turn-id ID] [--queued-message-id ID] [--effort xhigh (send/create default; forbidden for steer)] [--permission-mode read-only|guardian-approvals|full-access (send/create default: full-access; forbidden for steer)] [--limit 1..50] [--offset N]; queue-execute uses a NEW operation ID and the ORIGINAL queued-message-id; text <=8192 UTF-8 bytes; files: transfer-host.mjs',
    );
    return;
  }
  requireValue(
    positionals.length === 1 &&
      [
        'probe',
        'workspace',
        'history',
        'queue',
        'send',
        'queue-execute',
        'receipt',
        'open',
        'open-status',
        'create',
        'create-status',
        'create-submit',
      ].includes(command),
    'UNKNOWN_NAMED_OPERATION',
  );
  requireValue(['auto', 'next-turn', 'queue', 'steer'].includes(values.mode), 'INVALID_SEND_MODE');
  requireValue(command === 'send' || values.mode === 'auto', 'MODE_ONLY_FOR_SEND');
  requireValue(
    values['expected-turn-id'] === undefined ||
      ((command === 'queue-execute' || (command === 'send' && values.mode === 'steer')) &&
        values['expected-turn-id'].trim()),
    'EXPECTED_TURN_ONLY_FOR_IMMEDIATE_INPUT',
  );
  requireValue(
    command === 'queue-execute' || values['queued-message-id'] === undefined,
    'QUEUED_MESSAGE_ONLY_FOR_QUEUE_EXECUTE',
  );
  if (command === 'queue-execute') {
    requireValue(values['queued-message-id']?.trim(), 'ORIGINAL_QUEUED_MESSAGE_ID_REQUIRED');
    requireValue(
      values['text-file'] === undefined &&
        values.effort === undefined &&
        values['permission-mode'] === undefined,
      'QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT',
    );
  }
  if (command === 'send' && values.mode === 'steer') {
    requireValue(values['expected-turn-id']?.trim(), 'EXPECTED_TURN_ID_REQUIRED');
    requireValue(
      values.effort === undefined && values['permission-mode'] === undefined,
      'STEER_CANNOT_CHANGE_GENERATION_SETTINGS',
    );
  }
  requireValue(
    values['permission-mode'] === undefined || ['send', 'create'].includes(command),
    'PERMISSION_MODE_ONLY_FOR_NEW_INPUT',
  );
  const permissionMode = values['permission-mode'] ?? 'full-access';
  requireValue(
    ['read-only', 'guardian-approvals', 'full-access'].includes(permissionMode),
    'INVALID_PERMISSION_MODE',
  );
  const effort = values.effort ?? 'xhigh';
  requireValue(values['host-id'], 'EXPLICIT_HOST_ID_REQUIRED');
  await privatePath(root, true);
  const registryPath = join(root, 'hosts.json');
  const v2PeersPath = join(root, 'peers-v2.json');
  const v2CredsPath = join(root, 'credentials-v2.json');
  const unifiedHosts = [];
  let hasV2 = false;
  try {
    await privatePath(v2PeersPath);
    const v2Peers = JSON.parse(await readFile(v2PeersPath, 'utf8'));
    requireValue(
      v2Peers.schemaVersion === 2 && v2Peers.peers && typeof v2Peers.peers === 'object',
      'INCOMPATIBLE_REGISTRY',
    );
    hasV2 = true;
    let v2Creds = { credentials: {} };
    try {
      await privatePath(v2CredsPath);
      const parsedCreds = JSON.parse(await readFile(v2CredsPath, 'utf8'));
      requireValue(
        parsedCreds.schemaVersion === 2 &&
          parsedCreds.credentials &&
          typeof parsedCreds.credentials === 'object',
        'INCOMPATIBLE_REGISTRY',
      );
      v2Creds = parsedCreds;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    for (const peer of Object.values(v2Peers.peers)) {
      const hostId = peer?.target?.hostId;
      if (typeof hostId !== 'string' || !hostId) continue;
      const cred =
        v2Creds.credentials[peer.id] ??
        Object.values(v2Creds.credentials).find((c) => c?.hostId === hostId);
      const activeRoute =
        (Array.isArray(peer.routes) ? peer.routes.find((r) => r?.active) : undefined) ??
        (Array.isArray(peer.routes) ? peer.routes[0] : undefined);
      if (!activeRoute?.endpoint || !cred?.deviceToken) continue;
      const pinSha = peer.trustedFingerprint ?? peer.fingerprint;
      unifiedHosts.push({
        name: peer.alias || peer.name || hostId,
        hostId,
        endpoint: activeRoute.endpoint,
        clientKey: cred.deviceToken,
        ...(pinSha && peer.certificatePath
          ? { tlsPin: { sha256: pinSha, certificatePath: peer.certificatePath } }
          : {}),
      });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  let legacyHosts = [];
  try {
    await privatePath(registryPath);
    const registry = JSON.parse(await readFile(registryPath, 'utf8'));
    requireValue(
      registry.schemaVersion === 1 && Array.isArray(registry.hosts),
      'INCOMPATIBLE_REGISTRY',
    );
    legacyHosts = registry.hosts;
  } catch (error) {
    if (!hasV2 || error?.code !== 'ENOENT') throw error;
  }

  const mergedHosts = [
    ...unifiedHosts,
    ...legacyHosts.filter((item) => !unifiedHosts.some((u) => u.hostId === item.hostId)),
  ];
  secrets = [
    ...unifiedHosts.map((item) => item.clientKey),
    ...legacyHosts.map((item) => item.clientKey),
  ].filter((key) => typeof key === 'string' && key.length > 0);
  const limit = Number(values.limit),
    offset = Number(values.offset);
  requireValue(
    Number.isSafeInteger(limit) &&
      limit >= 1 &&
      limit <= 50 &&
      Number.isSafeInteger(offset) &&
      offset >= 0,
    'INVALID_CATALOG_PAGE',
  );
  const matches = mergedHosts.filter((host) => host.hostId === values['host-id']);
  requireValue(matches.length === 1, 'HOST_ID_NOT_UNIQUE_OR_UNKNOWN');
  const host = matches[0];
  requireValue(
    typeof host.clientKey === 'string' && host.clientKey.length >= 32 && !/\s/.test(host.clientKey),
    'INVALID_CLIENT_KEY',
  );
  const endpoint = new URL(host.endpoint);
  requireValue(
    endpoint.protocol === 'https:' &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash &&
      endpoint.pathname === '/',
    'HTTPS_ROOT_REQUIRED',
  );
  const tlsOptions = await pinnedTlsOptions(host.tlsPin);
  const request =
    options.transport ??
    ((path, body, authenticated = true) =>
      new Promise((resolve, reject) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        let stream;
        let settled = false;
        const transportFailure = (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const error = new Error(code);
          error.code = code;
          reject(error);
          stream?.destroy();
          request.destroy();
        };
        const networkFailure = () => transportFailure('NETWORK_OUTCOME_UNKNOWN');
        const request = https.request(
          new URL(path, endpoint),
          {
            ...tlsOptions,
            method: bytes === undefined ? 'GET' : 'POST',
            headers: {
              'Accept-Encoding': 'gzip',
              ...(authenticated ? { Authorization: 'Bearer ' + host.clientKey } : {}),
              ...(bytes === undefined
                ? {}
                : { 'Content-Type': 'application/json', 'Content-Length': bytes.length }),
            },
          },
          (response) => {
            let text = '';
            const gzip = response.headers['content-encoding']?.trim().toLowerCase() === 'gzip';
            stream = gzip ? createGunzip() : response;
            let wireBytes = 0,
              decodedBytes = 0;
            response.on('data', (part) => {
              wireBytes += Buffer.byteLength(part);
              if (wireBytes > CONTEXT_LIMITS.responseBytes)
                transportFailure('HOST_RESPONSE_TOO_LARGE');
            });
            stream.setEncoding('utf8');
            stream.on('data', (part) => {
              if (settled) return;
              decodedBytes += Buffer.byteLength(part);
              if (decodedBytes > CONTEXT_LIMITS.responseBytes) {
                transportFailure('HOST_RESPONSE_TOO_LARGE');
                return;
              }
              text += part;
            });
            stream.on('end', () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              let value = null;
              try {
                value = JSON.parse(text);
              } catch {
                /* Invalid or proxy response. */
              }
              resolve({ http: response.statusCode, value });
            });
            response.on('error', networkFailure);
            if (gzip) {
              stream.on('error', networkFailure);
              response.pipe(stream);
            }
          },
        );
        const timer = setTimeout(networkFailure, 55000);
        request.on('error', networkFailure);
        // Native HTTPS verifies certificates and never follows redirects.
        request.end(bytes);
      }));
  const threadId = values['thread-id'] ?? host.coordinationThreadId;
  if (command === 'queue-execute') requireValue(values['thread-id'], 'EXPLICIT_THREAD_ID_REQUIRED');
  if (!['probe', 'workspace', 'create', 'create-status', 'create-submit'].includes(command))
    requireValue(
      typeof threadId === 'string' && threadId.length > 0,
      'EXPLICIT_OR_REGISTERED_THREAD_ID_REQUIRED',
    );
  const operationId = values['operation-id'];
  if (
    [
      'send',
      'queue-execute',
      'receipt',
      'open',
      'open-status',
      'create',
      'create-status',
      'create-submit',
    ].includes(command)
  )
    requireValue(
      typeof operationId === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(operationId),
      'STABLE_SAFE_OPERATION_ID_REQUIRED',
    );

  if (['receipt', 'open-status', 'create-status'].includes(command)) {
    const path =
      command === 'create-status'
        ? '/v1/desktop/creation-receipts?' +
          new URLSearchParams({ hostId: host.hostId, id: operationId })
        : command === 'receipt'
          ? '/v1/receipts?' + new URLSearchParams({ hostId: host.hostId, id: operationId })
          : '/v1/desktop/open-status?' +
            new URLSearchParams({ hostId: host.hostId, threadId, id: operationId });
    const response = await request(path);
    if (response.http === 200) {
      requireValue(
        response.value.hostId === host.hostId &&
          (command === 'create-status'
            ? response.value.clientOperationId === operationId
            : response.value.threadId === threadId),
        'RECEIPT_TARGET_MISMATCH',
      );
      if (command === 'receipt')
        requireValue(response.value.clientMessageId === operationId, 'RECEIPT_OPERATION_MISMATCH');
    }
    output(
      JSON.stringify({
        operation: command,
        operationId,
        hostId: host.hostId,
        threadId,
        http: response.http,
        result: summary(response.value),
        retryAllowed: false,
      }),
    );
    return;
  }

  let text;
  if (command === 'send' || command === 'create') {
    requireValue(values['text-file'], 'PRIVATE_TEXT_FILE_REQUIRED');
    requireValue(
      ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort),
      'INVALID_EFFORT',
    );
  }
  let ledgerPath, saved;
  if (['send', 'queue-execute', 'open', 'create', 'create-submit'].includes(command)) {
    const directory = join(root, 'operations');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(directory, 0o700);
    await privatePath(directory, true);
    ledgerPath = join(directory, operationId + '.json');
    try {
      await privatePath(ledgerPath);
      saved = JSON.parse(await readFile(ledgerPath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (command === 'send' || command === 'create') {
      // Old immutable intents remain queryable under the previous 100k-character limit.
      text = await readTaskText(values['text-file'], saved ? 400000 : CONTEXT_LIMITS.messageBytes);
      if (!saved) {
        validateTaskText(text);
        requireValue(
          !/^[ \t]*(?:[-*•][ \t]+)?(?:\*\*)?(?:人类授权|用户授权代传)(?:\*\*)?[ \t]*[：:]/m.test(
            text,
          ),
          'LEGACY_AUTHORIZATION_FIELD',
        );
      }
      requireValue(!secrets.some((secret) => text.includes(secret)), 'CREDENTIAL_IN_TASK_TEXT');
    }
    if (command === 'create-submit')
      requireValue(
        saved?.kind === 'create' && saved.hostId === host.hostId,
        'MATCHING_CREATE_INTENT_REQUIRED',
      );
    if (saved?.kind === 'create' && ['create', 'create-submit'].includes(command)) {
      requireValue(
        saved.hostId === host.hostId &&
          (command === 'create-submit' ||
            (saved.textSha256 === digest(text) &&
              saved.payload.effort === effort &&
              (values['permission-mode'] === undefined ||
                saved.payload.permissionMode === permissionMode) &&
              saved.payload.projectId === (values['project-id'] ?? null))),
        'OPERATION_ID_REUSED_WITH_DIFFERENT_INPUT',
      );
      const response = await request(
        '/v1/desktop/creation-receipts?' +
          new URLSearchParams({ hostId: host.hostId, id: operationId }),
      );
      if (response.http === 200)
        requireValue(
          response.value.hostId === host.hostId && response.value.clientOperationId === operationId,
          'RECEIPT_TARGET_MISMATCH',
        );
      saved.latestReceipt = { http: response.http, result: summary(response.value) };
      saved.checkedAt = new Date().toISOString();
      await atomic(ledgerPath, saved);
      if (
        command !== 'create-submit' ||
        saved.submitAttempted ||
        response.http !== 200 ||
        response.value.phase !== 'prepared'
      ) {
        output(
          JSON.stringify({
            operation: command,
            operationId,
            queriedExistingOperation: true,
            replayed: false,
            ...saved.latestReceipt,
          }),
        );
        return;
      }
    } else if (saved) {
      requireValue(
        saved.kind === command &&
          saved.hostId === host.hostId &&
          saved.threadId === threadId &&
          (command !== 'send' ||
            (saved.textSha256 === digest(text) &&
              saved.payload.effort === (values.mode === 'steer' ? undefined : effort) &&
              (values['permission-mode'] === undefined ||
                saved.payload.permissionMode === permissionMode) &&
              (saved.requestedMode ?? 'auto') === values.mode &&
              saved.payload.expectedTurnId === values['expected-turn-id'])) &&
          (command !== 'queue-execute' ||
            (saved.payload.clientMessageId === values['queued-message-id'] &&
              saved.payload.expectedTurnId === values['expected-turn-id'])),
        'OPERATION_ID_REUSED_WITH_DIFFERENT_INPUT',
      );
      const path =
        command === 'send' || command === 'queue-execute'
          ? '/v1/receipts?' +
            new URLSearchParams({
              hostId: host.hostId,
              id: command === 'queue-execute' ? saved.payload.clientMessageId : operationId,
            })
          : '/v1/desktop/open-status?' +
            new URLSearchParams({ hostId: host.hostId, threadId, id: operationId });
      const response = await request(path);
      if (response.http === 200)
        requireValue(
          response.value.hostId === host.hostId &&
            response.value.threadId === threadId &&
            (!['send', 'queue-execute'].includes(command) ||
              response.value.clientMessageId ===
                (command === 'queue-execute' ? saved.payload.clientMessageId : operationId)),
          'RECEIPT_TARGET_MISMATCH',
        );
      saved.latestReceipt = { http: response.http, result: summary(response.value) };
      saved.checkedAt = new Date().toISOString();
      await atomic(ledgerPath, saved);
      output(
        JSON.stringify({
          operation: command,
          operationId,
          hostId: host.hostId,
          threadId,
          ...(command === 'queue-execute'
            ? { queuedMessageId: saved.payload.clientMessageId, actionOutcome: 'query-only' }
            : {}),
          queriedExistingOperation: true,
          replayed: false,
          ...saved.latestReceipt,
        }),
      );
      return;
    }
  }
  // Resuming a never-submitted prepared creation crosses the write boundary now.
  if (command === 'create-submit') {
    validateTaskText(saved.payload.text);
    requireValue(
      !secrets.some((secret) => saved.payload.text.includes(secret)),
      'CREDENTIAL_IN_TASK_TEXT',
    );
  }
  const health = await request('/healthz');
  requireValue(
    health.http === 200 && health.value?.service === 'host-agent' && health.value.status === 'ok',
    'AUTHENTICATED_HEALTH_UNAVAILABLE',
  );
  const workspace = await request('/v1/workspace');
  requireValue(workspace.http === 200, 'WORKSPACE_RUNTIME_UNAVAILABLE');
  requireValue(
    workspace.value.hostId === host.hostId && workspace.value.connectionMode === 'desktop-runtime',
    'HOST_ID_OR_RUNTIME_MISMATCH',
  );
  if (command === 'probe') {
    const unauthenticated = await request('/healthz', undefined, false);
    requireValue(unauthenticated.http === 401, 'AUTHENTICATION_NOT_ENFORCED');
    output(
      JSON.stringify({
        operation: command,
        hostId: host.hostId,
        name: host.name,
        endpoint: endpoint.origin,
        authenticated: true,
        hostIdentityMatched: true,
        connectionMode: workspace.value.connectionMode,
        capabilities: workspace.value.capabilities,
      }),
    );
    return;
  }
  if (command === 'workspace') {
    const projects = workspace.value.projects;
    const threads = values['project-id']
      ? workspace.value.threads.filter(
          (thread) =>
            thread.projectId === values['project-id'] ||
            thread.projectIds?.includes(values['project-id']),
        )
      : workspace.value.threads;
    const page = {
      operation: command,
      hostId: host.hostId,
      connectionMode: workspace.value.connectionMode,
      offset,
      totalProjects: projects.length,
      totalThreads: threads.length,
      projects: projects.slice(offset, offset + limit).map((project) => ({
        id: project.id,
        name: project.name,
      })),
      threads: threads.slice(offset, offset + limit).map((thread) => ({
        id: thread.id,
        title: thread.title,
        projectId: thread.projectId,
        projectIds: thread.projectIds,
        state: thread.state,
        archived: thread.archived ?? thread.isArchived ?? null,
      })),
    };
    const updateOffsets = () => {
      page.nextProjectOffset =
        offset + page.projects.length < projects.length ? offset + page.projects.length : null;
      page.nextThreadOffset =
        offset + page.threads.length < threads.length ? offset + page.threads.length : null;
    };
    updateOffsets();
    // JSON escaping and multibyte names count toward the complete output budget.
    while (Buffer.byteLength(serialize(page)) + 1 > CONTEXT_LIMITS.outputBytes) {
      (page.threads.length >= page.projects.length ? page.threads : page.projects).pop();
      updateOffsets();
    }
    output(JSON.stringify(page));
    return;
  }
  if (command === 'create' || command === 'create-submit') {
    requireValue(
      workspace.value.capabilities.includes('desktop:creations'),
      'NAMED_DESKTOP_CREATION_UNAVAILABLE',
    );
    if (!saved) {
      requireValue(
        values['no-suitable-reason']?.trim(),
        'CURRENT_CATALOG_SELECTION_REASON_REQUIRED',
      );
      const projectId = values['project-id'] ?? null;
      requireValue(
        projectId === null
          ? workspace.value.capabilities.includes('desktop:creations:projectless')
          : workspace.value.projects.some((project) => project.id === projectId),
        'EXACT_PROJECT_UNAVAILABLE',
      );
      const payload = {
        hostId: host.hostId,
        clientOperationId: operationId,
        projectId,
        text,
        attachments: [],
        effort,
        permissionMode,
      };
      saved = {
        kind: 'create',
        hostId: host.hostId,
        operationId,
        textSha256: digest(text),
        payload,
        selectionReason: values['no-suitable-reason'],
        catalogCheckedAt: new Date().toISOString(),
        catalogThreadIds: workspace.value.threads.map((thread) => thread.id),
        status: 'prepare-intent',
        createdAt: new Date().toISOString(),
      };
      await writeFile(ledgerPath, JSON.stringify(saved, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
      let prepared;
      try {
        prepared = await request('/v1/desktop/creations', payload);
      } catch {
        saved.status = 'prepare-unknown';
        await atomic(ledgerPath, saved);
        output(JSON.stringify({ operation: command, operationId, status: saved.status }));
        return;
      }
      saved.prepareResponse = { http: prepared.http, result: summary(prepared.value) };
      await atomic(ledgerPath, saved);
      if (
        prepared.http !== 200 ||
        prepared.value?.hostId !== host.hostId ||
        prepared.value?.clientOperationId !== operationId ||
        prepared.value.phase !== 'prepared'
      ) {
        saved.status = 'query-preparation';
        await atomic(ledgerPath, saved);
        output(
          JSON.stringify({
            operation: command,
            operationId,
            status: saved.status,
            ...saved.prepareResponse,
          }),
        );
        return;
      }
    }
    saved.submitAttempted = true;
    saved.status = 'submit-intent';
    await atomic(ledgerPath, saved);
    try {
      const response = await request('/v1/desktop/creations/submit', {
        hostId: host.hostId,
        clientOperationId: operationId,
      });
      if (response.http === 200)
        requireValue(
          response.value?.hostId === host.hostId &&
            response.value?.clientOperationId === operationId,
          'CREATION_TARGET_MISMATCH',
        );
      saved.response = { http: response.http, result: summary(response.value) };
      saved.status = response.http === 200 ? 'submitted' : 'submit-unknown';
    } catch {
      saved.status = 'submit-unknown';
    }
    saved.checkedAt = new Date().toISOString();
    await atomic(ledgerPath, saved);
    output(
      JSON.stringify({
        operation: command,
        operationId,
        status: saved.status,
        replayed: false,
        ...saved.response,
      }),
    );
    return;
  }
  // A stored hint never substitutes for this fresh project/chat catalog.
  requireValue(
    workspace.value.threads.some(
      (thread) =>
        thread.id === threadId &&
        thread.archived !== true &&
        thread.isArchived !== true &&
        !thread.archivedAt,
    ),
    'SELECT_CURRENT_UNARCHIVED_THREAD_OR_CREATE',
  );
  const history = await request(
    '/v1/history?' + new URLSearchParams({ hostId: host.hostId, threadId, window: 'latest-v1' }),
  );
  requireValue(
    history.http === 200 &&
      history.value.hostId === host.hostId &&
      history.value.threadId === threadId,
    'THREAD_ID_OR_HISTORY_MISMATCH',
  );
  const runtime = history.value.runtime;
  if (command === 'history') {
    output(
      JSON.stringify({
        operation: command,
        hostId: host.hostId,
        threadId,
        ready: history.value.ready,
        canControl: runtime?.canControl,
        state: runtime?.state,
        turnId: runtime?.turnId,
        generationSettings: runtime?.generationSettings
          ? Object.fromEntries(
              ['model', 'effort', 'permissionMode', 'serviceTier', 'speed']
                .filter((key) => runtime.generationSettings[key] !== undefined)
                .map((key) => [key, runtime.generationSettings[key]]),
            )
          : undefined,
      }),
    );
    return;
  }
  if (command === 'queue') {
    const receipts = (runtime?.receipts ?? []).filter(
      (item) => item.state === 'queued' || (item.queueSource === 'native' && item.queuePresent),
    );
    requireValue(
      receipts.every((item) => item.hostId === host.hostId && item.threadId === threadId),
      'QUEUE_TARGET_MISMATCH',
    );
    const items = receipts.slice(offset, offset + limit).map((item, index) => ({
      position: offset + index + 1,
      ...summary(item),
      ...(typeof item.text === 'string' ? { textSha256: digest(item.text) } : {}),
    }));
    const page = {
      operation: command,
      hostId: host.hostId,
      threadId,
      ready: history.value.ready,
      canControl: runtime?.canControl,
      state: runtime?.state,
      turnId: runtime?.turnId,
      offset,
      total: receipts.length,
      items,
      nextOffset: null,
    };
    const updateOffset = () => {
      page.nextOffset = offset + items.length < receipts.length ? offset + items.length : null;
    };
    updateOffset();
    while (Buffer.byteLength(serialize(page)) + 1 > CONTEXT_LIMITS.outputBytes) {
      items.pop();
      updateOffset();
    }
    output(JSON.stringify(page));
    return;
  }
  if (command === 'send' || command === 'queue-execute')
    requireValue(history.value.ready && runtime?.canControl, 'VERIFIED_ORIGINAL_OWNER_REQUIRED');
  const capabilities = history.value.capabilities ?? workspace.value.capabilities;
  const mode =
    values.mode === 'auto' ? (runtime?.state === 'idle' ? 'next-turn' : 'queue') : values.mode;
  if (command === 'send') {
    requireValue(capabilities.includes('reply'), 'REPLY_UNAVAILABLE');
    if (mode === 'queue') requireValue(capabilities.includes('queue'), 'NATIVE_QUEUE_UNAVAILABLE');
    if (mode === 'next-turn')
      requireValue(runtime.state === 'idle' && !runtime.turnId, 'IDLE_THREAD_REQUIRED');
    if (mode === 'steer') {
      requireValue(capabilities.includes('steer'), 'STEER_UNAVAILABLE');
      requireValue(
        runtime.state === 'running' && runtime.turnId === values['expected-turn-id'],
        'CURRENT_TURN_MISMATCH',
      );
    }
  }
  if (command === 'queue-execute') {
    requireValue(capabilities.includes('queue:execute'), 'QUEUE_EXECUTE_UNAVAILABLE');
    requireValue(
      runtime.state === 'idle' || runtime.state === 'running',
      'QUEUE_EXECUTE_REQUIRES_IDLE_OR_RUNNING',
    );
    requireValue(
      runtime.state === 'running'
        ? runtime.turnId && runtime.turnId === values['expected-turn-id']
        : !runtime.turnId && values['expected-turn-id'] === undefined,
      'CURRENT_TURN_MISMATCH',
    );
    const item = runtime.receipts?.find(
      (item) => item.clientMessageId === values['queued-message-id'],
    );
    requireValue(
      item?.hostId === host.hostId &&
        item.threadId === threadId &&
        item.state === 'queued' &&
        item.queueSource === 'native' &&
        item.queuePresent === true &&
        item.canExecuteNow === true &&
        !item.queueSyncError,
      'EXECUTABLE_ORIGINAL_QUEUE_ITEM_REQUIRED',
    );
  }
  if (command === 'open')
    requireValue(
      workspace.value.capabilities.includes('desktop:open'),
      'NAMED_DESKTOP_OPEN_UNAVAILABLE',
    );
  const payload =
    command === 'send'
      ? {
          hostId: host.hostId,
          threadId,
          clientMessageId: operationId,
          text,
          attachmentIds: [],
          mode,
          ...(mode === 'steer'
            ? { expectedTurnId: values['expected-turn-id'] }
            : { effort, permissionMode }),
        }
      : command === 'queue-execute'
        ? {
            hostId: host.hostId,
            threadId,
            clientMessageId: values['queued-message-id'],
            ...(values['expected-turn-id'] ? { expectedTurnId: values['expected-turn-id'] } : {}),
          }
        : { hostId: host.hostId, threadId, clientOperationId: operationId };
  saved = {
    kind: command,
    hostId: host.hostId,
    threadId,
    operationId,
    ...(text === undefined ? {} : { textSha256: digest(text) }),
    payload,
    ...(command === 'send' ? { requestedMode: values.mode } : {}),
    status: 'intent-saved',
    createdAt: new Date().toISOString(),
  };
  // Exclusive creation prevents simultaneous invocations from submitting twice.
  await writeFile(ledgerPath, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try {
    const response = await request(
      command === 'send'
        ? '/v1/replies'
        : command === 'queue-execute'
          ? '/v1/queue/execute'
          : '/v1/desktop/open',
      payload,
    );
    if (response.http === 200 && command !== 'queue-execute')
      requireValue(
        response.value.hostId === host.hostId && response.value.threadId === threadId,
        'SUBMISSION_TARGET_MISMATCH',
      );
    saved.response = {
      http: response.http,
      result:
        command === 'queue-execute' ? { ok: response.value?.ok === true } : summary(response.value),
    };
    saved.status =
      response.http === 200 && (command !== 'queue-execute' || response.value?.ok === true)
        ? 'submitted'
        : 'query-before-retry';
  } catch {
    saved.status = 'uncertain-query-required';
  }
  saved.checkedAt = new Date().toISOString();
  await atomic(ledgerPath, saved);
  output(
    JSON.stringify({
      operation: command,
      operationId,
      hostId: host.hostId,
      threadId,
      ...(command === 'queue-execute' ? { queuedMessageId: values['queued-message-id'] } : {}),
      status: saved.status,
      ...saved.response,
      replayed: false,
      retryAllowed: false,
    }),
  );
  if (saved.status !== 'submitted') return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main()
    .then((code) => {
      if (typeof code === 'number') process.exitCode = code;
    })
    .catch((error) => {
      console.error(
        JSON.stringify({
          status: 'failed',
          error: typeof error.code === 'string' ? error.code : 'LOCAL_OPERATION_FAILED',
        }),
      );
      process.exitCode = 1;
    });
