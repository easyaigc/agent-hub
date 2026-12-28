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
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import { closeSync, existsSync, fstatSync } from 'node:fs';
import { chmod, lstat, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  let trimmed = bytes.subarray(start);
  if (trimmed.length === 0) trimmed = Buffer.from([0]);
  if ((trimmed[0] ?? 0) & 0x80) {
    trimmed = Buffer.concat([Buffer.from([0]), trimmed]);
  }
  return derTag(0x02, trimmed);
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derBoolean(value: boolean): Buffer {
  return Buffer.from([0x01, 0x01, value ? 0xff : 0x00]);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length < 2) throw new Error(`Invalid OID: ${oid}`);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    if (val < 0x80) {
      out.push(val);
    } else {
      const encoded: number[] = [val & 0x7f];
      val >>= 7;
      while (val > 0) {
        encoded.unshift((val & 0x7f) | 0x80);
        val >>= 7;
      }
      out.push(...encoded);
    }
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'));
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear();
  const pad = (v: number) => String(v).padStart(2, '0');
  const tail = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(`${pad(year % 100)}${tail}`, 'ascii'));
  }
  return derTag(0x18, Buffer.from(`${String(year).padStart(4, '0')}${tail}`, 'ascii'));
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/**
 * Pure Node.js self-signed X.509 v3 RSA-2048 certificate generator used when
 * OpenSSL is not installed on clean Windows/macOS machines.
 */
export function generateSelfSignedHostTlsPem(
  commonName = 'Agent Hub Private Host',
  validityDays = 3650,
): { certPem: string; keyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const sigAlg = derSequence(derOid('1.2.840.113549.1.1.11'), derNull());
  const dn = derSequence(derSet(derSequence(derOid('2.5.4.3'), derUtf8String(commonName))));
  const now = Date.now();
  const notBefore = new Date(now - 5 * 60 * 1000);
  const notAfter = new Date(now + validityDays * 24 * 60 * 60 * 1000);

  const extBasicConstraints = derSequence(derOid('2.5.29.19'), derOctetString(derSequence()));
  const extKeyUsage = derSequence(
    derOid('2.5.29.15'),
    derBoolean(true),
    derOctetString(derBitString(Buffer.from([0xa0]), 5)),
  );
  const extExtKeyUsage = derSequence(
    derOid('2.5.29.37'),
    derOctetString(derSequence(derOid('1.3.6.1.5.5.7.3.1'))),
  );

  const tbs = derSequence(
    derTag(0xa0, derInteger(Buffer.from([0x02]))),
    derInteger(serial),
    sigAlg,
    dn,
    derSequence(derTime(notBefore), derTime(notAfter)),
    dn,
    spkiDer,
    derTag(0xa3, derSequence(extBasicConstraints, extKeyUsage, extExtKeyUsage)),
  );
  const signature = createSign('sha256').update(tbs).sign(privateKey);
  const certDer = derSequence(tbs, sigAlg, derBitString(signature));
  const certPem = derToPem('CERTIFICATE', certDer);
  // Validate generated X.509 structure immediately with Node's OpenSSL parser.
  new X509Certificate(certPem);
  return { certPem, keyPem };
}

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
        const useNativeNodeGenerator = !process.env.HOST_AGENT_OPENSSL && !existsSync(openssl);
        if (useNativeNodeGenerator) {
          const generated = generateSelfSignedHostTlsPem('Agent Hub Private Host', 3650);
          await writeFile(join(scratch, 'key.pem'), generated.keyPem, { encoding: 'utf8' });
          await writeFile(join(scratch, 'cert.pem'), generated.certPem, { encoding: 'utf8' });
        } else {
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
        }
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
