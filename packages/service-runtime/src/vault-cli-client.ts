import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { resolveAgentHubConfigDir } from './peer-registry.js';

export const VAULT_CLI_PROTOCOL_VERSION = 1;
const MAX_CLIENT_LINE_BYTES = 1024 * 1024;

export interface VaultCliSessionDescriptor {
  protocolVersion: number;
  instanceId: string;
  pid: number;
  endpoint: string;
  tokenHex: string;
  createdAt: string;
}

export interface VaultCliCallOptions {
  configDir?: string | undefined;
  timeoutMs?: number | undefined;
  onStreamChunk?: (stream: 'stdout' | 'stderr', chunk: Buffer) => void;
}

function assertPrivatePosixFile(filePath: string, errorCode: string): void {
  if (process.platform === 'win32') return;
  const dirStat = lstatSync(dirname(filePath));
  const fileStat = lstatSync(filePath);
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (uid >= 0 && dirStat.uid !== uid) ||
    (dirStat.mode & 0o077) !== 0
  ) {
    throw Object.assign(new Error('密码箱私有配置目录归属或权限不符合 0700 安全要求'), {
      code: errorCode,
    });
  }
  if (
    !fileStat.isFile() ||
    fileStat.isSymbolicLink() ||
    (uid >= 0 && fileStat.uid !== uid) ||
    (fileStat.mode & 0o077) !== 0
  ) {
    throw Object.assign(new Error('密码箱会话文件归属或权限不符合 0600 安全要求'), {
      code: errorCode,
    });
  }
}

function assertPrivatePosixSocket(endpoint: string): void {
  if (process.platform === 'win32') return;
  if (!existsSync(endpoint)) {
    throw Object.assign(
      new Error('桌面端密码箱 CLI 通道未就绪（请确认 Agent Hub Host Manager 已启动）'),
      {
        code: 'VAULT_IPC_STALE_SESSION',
      },
    );
  }
  const dirStat = lstatSync(dirname(endpoint));
  const sockStat = lstatSync(endpoint);
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (uid >= 0 && dirStat.uid !== uid) ||
    (dirStat.mode & 0o077) !== 0
  ) {
    throw Object.assign(new Error('密码箱 IPC 目录归属或权限不符合安全要求'), {
      code: 'VAULT_IPC_PERMISSION_INVALID',
    });
  }
  if (
    !sockStat.isSocket() ||
    sockStat.isSymbolicLink() ||
    (uid >= 0 && sockStat.uid !== uid) ||
    (sockStat.mode & 0o077) !== 0
  ) {
    throw Object.assign(new Error('密码箱 IPC 端点类型或权限不符合安全要求'), {
      code: 'VAULT_IPC_PERMISSION_INVALID',
    });
  }
}

export function readVaultCliSession(configDir?: string): VaultCliSessionDescriptor {
  const dir = configDir ? configDir : resolveAgentHubConfigDir();
  const sessionPath = join(dir, 'vault-cli-session.json');
  if (!existsSync(sessionPath)) {
    throw Object.assign(
      new Error('未检测到运行中的 Agent Hub Host Manager 密码箱服务，请先启动桌面端应用'),
      { code: 'VAULT_APP_NOT_RUNNING' },
    );
  }
  assertPrivatePosixFile(sessionPath, 'VAULT_IPC_PERMISSION_INVALID');

  let parsed: Partial<VaultCliSessionDescriptor>;
  try {
    parsed = JSON.parse(readFileSync(sessionPath, 'utf8')) as Partial<VaultCliSessionDescriptor>;
  } catch {
    throw Object.assign(new Error('密码箱会话文件损坏，请重启 Agent Hub Host Manager'), {
      code: 'VAULT_IPC_STALE_SESSION',
    });
  }

  if (parsed.protocolVersion !== VAULT_CLI_PROTOCOL_VERSION) {
    throw Object.assign(
      new Error(
        `密码箱 CLI 协议版本不兼容 (server=${String(parsed.protocolVersion)}, cli=${VAULT_CLI_PROTOCOL_VERSION})`,
      ),
      { code: 'VAULT_IPC_PROTOCOL_MISMATCH' },
    );
  }
  if (
    typeof parsed.instanceId !== 'string' ||
    !parsed.instanceId ||
    typeof parsed.endpoint !== 'string' ||
    !parsed.endpoint ||
    typeof parsed.tokenHex !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(parsed.tokenHex)
  ) {
    throw Object.assign(new Error('密码箱会话文件缺少必要字段'), {
      code: 'VAULT_IPC_STALE_SESSION',
    });
  }

  return parsed as VaultCliSessionDescriptor;
}

function deriveConnectionKey(tokenBuf: Buffer, connIdHex: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      tokenBuf,
      Buffer.from(connIdHex, 'hex'),
      Buffer.from('ah-vault-cli-v1', 'utf8'),
      32,
    ),
  );
}

function encryptClientFrame(
  key: Buffer,
  instanceId: string,
  connId: string,
  seq: number,
  payload: Record<string, unknown>,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(`${instanceId}|${connId}|c2s|${seq}`, 'utf8'));
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  plain.fill(0);
  const tag = cipher.getAuthTag();
  return (
    JSON.stringify({
      seq,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }) + '\n'
  );
}

function decryptServerFrame(
  key: Buffer,
  instanceId: string,
  connId: string,
  expectedSeq: number,
  rawLine: string,
): Record<string, unknown> {
  const parsed = JSON.parse(rawLine) as {
    seq?: unknown;
    iv?: unknown;
    tag?: unknown;
    ciphertext?: unknown;
  };
  if (
    parsed.seq !== expectedSeq ||
    typeof parsed.iv !== 'string' ||
    typeof parsed.tag !== 'string' ||
    typeof parsed.ciphertext !== 'string'
  ) {
    throw Object.assign(new Error('密码箱 IPC 响应帧格式无效'), {
      code: 'VAULT_IPC_INVALID_FRAME',
    });
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(`${instanceId}|${connId}|s2c|${expectedSeq}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
    decipher.final(),
  ]);
  try {
    return JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
  } finally {
    plain.fill(0);
  }
}

export async function sendVaultCliRequest(
  request: Record<string, unknown>,
  options: VaultCliCallOptions = {},
): Promise<Record<string, unknown>> {
  const session = readVaultCliSession(options.configDir);
  assertPrivatePosixSocket(session.endpoint);

  const tokenBuf = Buffer.from(session.tokenHex, 'hex');
  const timeoutMs = Math.max(options.timeoutMs ?? 90_000, 5_000);
  const fullRequest = {
    requestId: randomUUID(),
    ...request,
  };

  return await new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
    let settled = false;
    let handshakeDone = false;
    let connId = '';
    let connKey: Buffer | null = null;
    let serverSeq = 0;
    let buf = Buffer.alloc(0);

    const socket = createConnection(session.endpoint);

    const onSignal = () => {
      finish(Object.assign(new Error('操作已中断'), { code: 'OPERATION_CANCELLED' }));
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const timer = setTimeout(() => {
      finish(
        Object.assign(new Error('等待密码箱响应超时（如桌面端正在显示确认框或解锁窗请检查）'), {
          code: 'VAULT_IPC_TIMEOUT',
        }),
      );
    }, timeoutMs);
    timer.unref?.();

    const finish = (err?: Error, res?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      tokenBuf.fill(0);
      connKey?.fill(0);
      socket.destroy();
      if (err) rejectPromise(err);
      else resolvePromise(res!);
    };

    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
        finish(
          Object.assign(
            new Error(
              '无法连接密码箱桌面端服务（会话文件可能已过期，请确认 Agent Hub Host Manager 正在运行）',
            ),
            { code: 'VAULT_APP_NOT_RUNNING' },
          ),
        );
        return;
      }
      if (err.code === 'EACCES' || err.code === 'EPERM') {
        finish(
          Object.assign(
            new Error(
              process.platform === 'win32'
                ? '访问密码箱命名管道被拒绝，请确认桌面端与当前终端处于同一用户及权限级别'
                : '访问密码箱 IPC 端点权限被拒绝',
            ),
            { code: 'VAULT_IPC_PERMISSION_INVALID' },
          ),
        );
        return;
      }
      finish(
        Object.assign(new Error(err.message || '密码箱 IPC 连接错误'), { code: 'VAULT_IPC_ERROR' }),
      );
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          if (buf.length > MAX_CLIENT_LINE_BYTES) {
            finish(
              Object.assign(new Error('密码箱 IPC 单帧超出限制'), {
                code: 'VAULT_IPC_FRAME_TOO_LARGE',
              }),
            );
          }
          break;
        }
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);

        try {
          if (!handshakeDone) {
            const hello = JSON.parse(line) as {
              protocolVersion?: number;
              instanceId?: string;
              connId?: string;
            };
            if (hello.protocolVersion !== VAULT_CLI_PROTOCOL_VERSION) {
              throw Object.assign(new Error('密码箱 IPC 协议版本不匹配'), {
                code: 'VAULT_IPC_PROTOCOL_MISMATCH',
              });
            }
            if (
              hello.instanceId !== session.instanceId ||
              typeof hello.connId !== 'string' ||
              !/^[0-9a-f]{32}$/i.test(hello.connId)
            ) {
              throw Object.assign(new Error('密码箱服务端实例身份校验失败'), {
                code: 'VAULT_IPC_STALE_SESSION',
              });
            }
            connId = hello.connId;
            connKey = deriveConnectionKey(tokenBuf, connId);
            handshakeDone = true;
            const frame = encryptClientFrame(connKey, session.instanceId, connId, 1, fullRequest);
            socket.write(frame);
            continue;
          }

          serverSeq += 1;
          const msg = decryptServerFrame(connKey!, session.instanceId, connId, serverSeq, line);
          if (msg.type === 'chunk') {
            const streamName = msg.stream === 'stderr' ? 'stderr' : 'stdout';
            const dataB64 = typeof msg.dataBase64 === 'string' ? msg.dataBase64 : '';
            if (dataB64 && options.onStreamChunk) {
              options.onStreamChunk(streamName, Buffer.from(dataB64, 'base64'));
            }
            continue;
          }
          if (msg.type === 'result' || msg.type === 'exit') {
            finish(undefined, msg);
            return;
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error('密码箱 IPC 帧解密失败'));
          return;
        }
      }
    });

    socket.on('close', () => {
      if (!settled) {
        finish(
          Object.assign(new Error('密码箱 IPC 连接意外断开'), { code: 'VAULT_IPC_DISCONNECTED' }),
        );
      }
    });
  });
}
