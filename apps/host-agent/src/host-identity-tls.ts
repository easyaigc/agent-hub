import {
  assertPrivateFile,
  makePrivateDirectorySync,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  renamePrivateFileSync,
  withWindowsProcessCreation,
} from '@codex-manage/codex-adapter';
import { execFile } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { closeSync, existsSync, fstatSync } from 'node:fs';
import { chmod, lstat, readFile, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export interface HostTlsIdentity {
  directory: string;
  certPath: string;
  keyPath: string;
  cert: Buffer;
  key: Buffer;
  certPem: string;
  keyPem: string;
  /** Lowercase 64-char hex SHA-256 of leaf X.509 DER bytes (never hashes PEM text). */
  fingerprint: string;
}

/**
 * Loads or atomically creates the Host leaf TLS identity in `<stateDir>/direct-discovery/{cert.pem,key.pem}`.
 * Preserves paired custom TLS env vars and refuses partial/incomplete identities instead of silently rotating.
 */
export async function loadOrCreateHostTlsIdentity(
  stateDirectory: string,
): Promise<HostTlsIdentity> {
  const directory = join(stateDirectory, 'direct-discovery');
  makePrivateDirectorySync(directory);
  protectWindowsStateDirectory(directory);
  const certPath = process.env.HOST_AGENT_DISCOVERY_TLS_CERT ?? join(directory, 'cert.pem');
  const keyPath = process.env.HOST_AGENT_DISCOVERY_TLS_KEY ?? join(directory, 'key.pem');
  if (
    Boolean(process.env.HOST_AGENT_DISCOVERY_TLS_CERT) !==
    Boolean(process.env.HOST_AGENT_DISCOVERY_TLS_KEY)
  ) {
    throw Error('Set both discovery TLS files');
  }
  if (!process.env.HOST_AGENT_DISCOVERY_TLS_CERT) {
    try {
      await readFile(certPath);
      await readFile(keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Refuse a partial identity instead of silently rotating a paired certificate.
      const present = await Promise.all(
        [certPath, keyPath].map((path) =>
          readFile(path).then(
            () => true,
            () => false,
          ),
        ),
      );
      if (present.some(Boolean)) {
        throw Error('Incomplete discovery certificate; restore the original files', {
          cause: error,
        });
      }
      const openssl =
        process.env.HOST_AGENT_OPENSSL ??
        (process.platform === 'win32'
          ? join(
              process.env.ProgramFiles ?? 'C:\\Program Files',
              'Git',
              'usr',
              'bin',
              'openssl.exe',
            )
          : '/usr/bin/openssl');
      const scratch = join(directory, 'certificate-' + randomUUID());
      if (existsSync(scratch)) {
        throw Object.assign(new Error('Certificate scratch directory already exists'), {
          code: 'EEXIST',
        });
      }
      makePrivateDirectorySync(scratch);
      const created: { path: string; dev: bigint; ino: bigint }[] = [];
      try {
        for (const name of ['key.pem', 'cert.pem']) {
          const path = join(scratch, name);
          const file = openPrivateFileSync(path, 'wx', 0o600);
          try {
            const identity = fstatSync(file, { bigint: true });
            created.push({ path, dev: identity.dev, ino: identity.ino });
          } finally {
            closeSync(file);
          }
        }
        await withWindowsProcessCreation(15000, (timeout) =>
          execute(
            openssl,
            [
              'req',
              '-x509',
              '-newkey',
              'rsa:2048',
              '-nodes',
              '-keyout',
              join(scratch, 'key.pem'),
              '-out',
              join(scratch, 'cert.pem'),
              '-days',
              '3650',
              '-subj',
              '/CN=Agent Hub Private Host',
            ],
            { timeout, maxBuffer: 65536, windowsHide: true },
          ),
        );
        for (const reserved of created) {
          const current = await lstat(reserved.path, { bigint: true });
          if (
            !current.isFile() ||
            current.isSymbolicLink() ||
            current.dev !== reserved.dev ||
            current.ino !== reserved.ino
          ) {
            throw new Error('Certificate output identity changed', { cause: error });
          }
          await chmod(reserved.path, 0o600);
          protectWindowsStateFile(reserved.path);
        }
        renamePrivateFileSync(join(scratch, 'key.pem'), keyPath);
        renamePrivateFileSync(join(scratch, 'cert.pem'), certPath);
      } finally {
        for (const reserved of created) {
          const current = await lstat(reserved.path, { bigint: true }).catch(() => undefined);
          if (
            current?.isFile() &&
            !current.isSymbolicLink() &&
            current.dev === reserved.dev &&
            current.ino === reserved.ino
          ) {
            await rm(reserved.path, { force: true });
          }
        }
        await rmdir(scratch).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err;
        });
      }
    }
  }
  assertPrivateFile(keyPath);
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  const x509 = new X509Certificate(cert);
  const fingerprint = createHash('sha256').update(x509.raw).digest('hex');
  return {
    directory,
    certPath,
    keyPath,
    cert,
    key,
    certPem: cert.toString('utf8'),
    keyPem: key.toString('utf8'),
    fingerprint,
  };
}
