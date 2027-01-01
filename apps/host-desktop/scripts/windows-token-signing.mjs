import { spawnSync } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const DEFAULT_WINDOWS_CERT_SHA256 =
  'E1EF6CDBA5F36EB36C8EBF304A2EAA3FC8120A031B6FF1C6E7897D54A5E9F891';

const LONG_PATH_AWARE_NS = 'http://schemas.microsoft.com/SMI/2016/WindowsSettings';
const AS_INVOKER_TAG = '<requestedExecutionLevel level="asInvoker" uiAccess="false"/>';
const DEFAULT_AS_INVOKER_MANIFEST_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  `<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges>${AS_INVOKER_TAG}</requestedPrivileges></security></trustInfo></assembly>\n`;

function envPick(env, ...keys) {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * Checks whether a Windows PE file contains a non-empty Authenticode Security Directory table.
 */
export function hasPeAuthenticodeSignature(filePathOrBytes) {
  const bytes = Buffer.isBuffer(filePathOrBytes) ? filePathOrBytes : readFileSync(filePathOrBytes);
  if (bytes.length < 0x40 || bytes.toString('ascii', 0, 2) !== 'MZ') return false;
  const peOffset = bytes.readUInt32LE(0x3c);
  if (
    peOffset + 24 > bytes.length ||
    bytes.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0'
  ) {
    return false;
  }
  const optionalHeaderSize = bytes.readUInt16LE(peOffset + 20);
  const optionalHeaderOffset = peOffset + 24;
  if (optionalHeaderOffset + optionalHeaderSize > bytes.length || optionalHeaderSize < 2) {
    return false;
  }
  const magic = bytes.readUInt16LE(optionalHeaderOffset);
  const dataDirOffset = magic === 0x10b ? 96 : magic === 0x20b ? 112 : undefined;
  if (dataDirOffset === undefined) return false;
  const securityOffset = optionalHeaderOffset + dataDirOffset + 4 * 8;
  if (securityOffset + 8 > optionalHeaderOffset + optionalHeaderSize) return false;
  const certOffset = bytes.readUInt32LE(securityOffset);
  const certSize = bytes.readUInt32LE(securityOffset + 4);
  return certOffset > 0 && certSize >= 8 && certOffset + certSize <= bytes.length;
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function readWindowsSigningConfig(env = process.env) {
  // Accept both AGENT_HUB_WIN_* and EASYWORK_WIN_* so the existing company USB Token env works seamlessly.
  const keyUri = envPick(env, 'AGENT_HUB_WIN_KEY_URI', 'EASYWORK_WIN_KEY_URI');
  const pin = envPick(env, 'AGENT_HUB_WIN_TOKEN_PIN', 'EASYWORK_WIN_TOKEN_PIN');
  const certificateChain = envPick(
    env,
    'AGENT_HUB_WIN_CERTIFICATE_CHAIN',
    'EASYWORK_WIN_CERTIFICATE_CHAIN',
  );
  const caFile = envPick(env, 'AGENT_HUB_WIN_CA_FILE', 'EASYWORK_WIN_CA_FILE');
  const tsaCaFile = envPick(env, 'AGENT_HUB_WIN_TSA_CA_FILE', 'EASYWORK_WIN_TSA_CA_FILE');
  const modulePath = envPick(env, 'AGENT_HUB_WIN_PKCS11_MODULE', 'EASYWORK_WIN_PKCS11_MODULE');
  const enginePath = envPick(env, 'AGENT_HUB_WIN_PKCS11_ENGINE', 'EASYWORK_WIN_PKCS11_ENGINE');
  const timestampUrl =
    envPick(env, 'AGENT_HUB_WIN_TIMESTAMP_URL', 'EASYWORK_WIN_TIMESTAMP_URL') ||
    'http://timestamp.digicert.com';
  const certificateSha256 = (
    envPick(env, 'AGENT_HUB_WIN_CERTIFICATE_SHA256', 'EASYWORK_WIN_CERTIFICATE_SHA256') ||
    DEFAULT_WINDOWS_CERT_SHA256
  )
    .replaceAll(':', '')
    .toUpperCase();
  const osslsigncode =
    envPick(env, 'AGENT_HUB_WIN_OSSLSIGNCODE', 'EASYWORK_WIN_OSSLSIGNCODE') || 'osslsigncode';
  const signtoolParams = envPick(env, 'AGENT_HUB_WIN_SIGNTOOL_PARAMS', 'WINDOWS_SIGNTOOL_PARAMS');

  if (keyUri && pin && certificateChain && modulePath && enginePath) {
    return {
      mode: 'pkcs11-osslsigncode',
      keyUri,
      pin,
      certificateChain,
      caFile,
      tsaCaFile,
      modulePath,
      enginePath,
      timestampUrl,
      certificateSha256,
      osslsigncode,
    };
  }
  if (process.platform === 'win32' && signtoolParams) {
    return {
      mode: 'windows-signtool',
      signtoolParams,
      timestampUrl,
      certificateSha256,
      osslsigncode,
    };
  }
  return null;
}

export function verifySigningCertificateChain(config) {
  if (config.mode !== 'pkcs11-osslsigncode') return;
  const cert = new X509Certificate(readFileSync(config.certificateChain));
  const actualSha = cert.fingerprint256.replaceAll(':', '').toUpperCase();
  if (actualSha !== config.certificateSha256) {
    throw new Error(
      `Windows signing certificate SHA-256 mismatch (expected ${config.certificateSha256}, actual ${actualSha})`,
    );
  }
  const now = Date.now();
  if (now < Date.parse(cert.validFrom) || now >= Date.parse(cert.validTo)) {
    throw new Error('Windows signing certificate is expired or not yet valid');
  }
}

export function redactSecrets(text, env = process.env) {
  let out = String(text ?? '');
  for (const [k, v] of Object.entries(env)) {
    if (v && /PIN|PASSWORD|SECRET|TOKEN|KEY/i.test(k)) {
      out = out.replaceAll(v, '<redacted>');
    }
  }
  return out;
}

export function verifyPeDigestWithOsslSigncode(filePath, options = {}) {
  const osslsigncode = options.osslsigncode || 'osslsigncode';
  const args = ['verify'];
  if (options.caFile && existsSync(options.caFile)) {
    args.push('-CAfile', options.caFile);
  }
  if (options.tsaCaFile && existsSync(options.tsaCaFile)) {
    args.push('-TSA-CAfile', options.tsaCaFile);
  }
  args.push('-in', filePath);

  const res = spawnSync(osslsigncode, args, {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (res.error) {
    return {
      available: false,
      signed: hasPeAuthenticodeSignature(filePath),
      error: res.error.message,
    };
  }
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  if (out.includes('No signature found')) {
    return { available: true, signed: false, hashOk: false, signer: null, raw: out };
  }
  const cur = out
    .split('\n')
    .filter((l) => l.includes('Current message digest'))
    .map((l) => l.split(':').slice(1).join(':').trim());
  const cal = out
    .split('\n')
    .filter((l) => l.includes('Calculated message digest'))
    .map((l) => l.split(':').slice(1).join(':').trim());
  const hashOk = cur.length > 0 && cur.length === cal.length && cur.every((v, i) => v === cal[i]);
  const signerLine = out
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('Subject:'));
  const chainVerified =
    out.includes('Signature verification: ok') &&
    (!options.requireTimestamp || out.includes('Timestamp Server Signature verification: ok'));
  return {
    available: true,
    signed: true,
    hashOk,
    chainVerified,
    signer: signerLine ? signerLine.slice('Subject:'.length).trim() : null,
    raw: out,
  };
}

/**
 * Signs a single Windows PE binary (`.exe` / `.dll`) with SHA-256 Authenticode + RFC3161 timestamp.
 * Uses a content-addressed cache keyed by unsigned SHA-256 + cert fingerprint so unchanged
 * Electron DLLs are signed once and reused across releases.
 */
export function signWindowsPeFile(filePath, options = {}) {
  const config = options.config ?? readWindowsSigningConfig(options.env ?? process.env);
  if (!config) {
    throw new Error('Windows signing credentials are not configured');
  }
  const label = options.label || 'Agent Hub Host Manager';
  const cacheDir = options.cacheDir;
  const unsignedSha = sha256File(filePath);
  const cacheKey = createHash('sha256')
    .update(`${unsignedSha}:${config.certificateSha256}:${label}`)
    .digest('hex');
  const cachedFile = cacheDir ? join(cacheDir, `${cacheKey}.signed`) : null;

  if (cachedFile && existsSync(cachedFile)) {
    const check = verifyPeDigestWithOsslSigncode(cachedFile, {
      osslsigncode: config.osslsigncode,
      caFile: config.caFile,
      tsaCaFile: config.tsaCaFile,
    });
    if (check.signed && (check.hashOk || !check.available)) {
      const tmpCopy = `${filePath}.${randomUUID()}.tmp`;
      copyFileSync(cachedFile, tmpCopy);
      renameSync(tmpCopy, filePath);
      return { signed: true, cached: true, sha256: sha256File(filePath) };
    }
  }

  const tmpOut = `${filePath}.${randomUUID()}.signed`;
  try {
    if (config.mode === 'pkcs11-osslsigncode') {
      verifySigningCertificateChain(config);
      const args = [
        'sign',
        '-pkcs11engine',
        config.enginePath,
        '-pkcs11module',
        config.modulePath,
        '-certs',
        config.certificateChain,
        '-key',
        config.keyUri,
        '-h',
        'sha256',
        '-n',
        label,
        '-ts',
        config.timestampUrl,
        '-readpass',
        '-',
        '-in',
        filePath,
        '-out',
        tmpOut,
      ];
      const res = spawnSync(config.osslsigncode, args, {
        input: `${config.pin}\n`,
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      });
      if (res.status !== 0) {
        throw new Error(
          `osslsigncode failed (${res.status}): ${redactSecrets(`${res.stdout}\n${res.stderr}`)}`,
        );
      }
      renameSync(tmpOut, filePath);
    } else if (config.mode === 'windows-signtool') {
      const args = [
        'sign',
        '/fd',
        'SHA256',
        '/tr',
        config.timestampUrl,
        '/td',
        'SHA256',
        '/d',
        label,
        ...config.signtoolParams.split(/\s+/).filter(Boolean),
        filePath,
      ];
      const res = spawnSync('signtool.exe', args, {
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      });
      if (res.status !== 0) {
        throw new Error(
          `signtool.exe failed (${res.status}): ${redactSecrets(`${res.stdout}\n${res.stderr}`)}`,
        );
      }
    }

    if (!hasPeAuthenticodeSignature(filePath)) {
      throw new Error(`Signed output lacks Authenticode directory: ${filePath}`);
    }
    if (cachedFile) {
      mkdirSync(dirname(cachedFile), { recursive: true });
      const tmpCache = `${cachedFile}.${randomUUID()}.tmp`;
      copyFileSync(filePath, tmpCache);
      renameSync(tmpCache, cachedFile);
    }
    return { signed: true, cached: false, sha256: sha256File(filePath) };
  } catch (error) {
    try {
      if (existsSync(tmpOut)) unlinkSync(tmpOut);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/**
 * Injects `<ws2:longPathAware>true</ws2:longPathAware>` into a Windows PE executable's
 * embedded RT_MANIFEST (type 24) before Authenticode signing, mirroring EasyWork's
 * `windows-exe-long-path-manifest.mjs`.
 */
export function ensurePeLongPathAwareManifest(exePath) {
  const require = createRequire(import.meta.url);
  const { NtExecutable, NtExecutableResource } = require('resedit');
  const bytes = readFileSync(exePath);
  const exe = NtExecutable.from(bytes, { ignoreCert: true });
  const res = NtExecutableResource.from(exe);
  const manifestEntry = res.entries.find((e) => e.type === 24);
  if (!manifestEntry) {
    return { patched: false, reason: 'no-manifest' };
  }
  const xml = Buffer.from(manifestEntry.bin).toString('utf8');
  if (/<(?:[a-z0-9_]+:)?longPathAware\b[^>]*>\s*true\s*<\//i.test(xml)) {
    return { patched: false, reason: 'already-long-path-aware' };
  }
  let patchedXml;
  if (/<windowsSettings\b[^>]*>/i.test(xml)) {
    patchedXml = xml.replace(
      /<\/windowsSettings>/i,
      `    <longPathAware xmlns="${LONG_PATH_AWARE_NS}">true</longPathAware>\n    </windowsSettings>`,
    );
  } else if (/<application\b[^>]*xmlns="urn:schemas-microsoft-com:asm\.v3"[^>]*>/i.test(xml)) {
    patchedXml = xml.replace(
      /<\/application>/i,
      `  <windowsSettings>\n      <longPathAware xmlns="${LONG_PATH_AWARE_NS}">true</longPathAware>\n    </windowsSettings>\n  </application>`,
    );
  } else {
    patchedXml = xml.replace(
      /<\/assembly>/i,
      `  <application xmlns="urn:schemas-microsoft-com:asm.v3">\n    <windowsSettings>\n      <longPathAware xmlns="${LONG_PATH_AWARE_NS}">true</longPathAware>\n    </windowsSettings>\n  </application>\n</assembly>`,
    );
  }
  if (patchedXml === xml) {
    return { patched: false, reason: 'manifest-shape-unrecognized' };
  }
  const patchedBuf = Buffer.from(patchedXml, 'utf8');
  manifestEntry.bin = patchedBuf.buffer.slice(
    patchedBuf.byteOffset,
    patchedBuf.byteOffset + patchedBuf.byteLength,
  );
  res.outputResource(exe);
  const outBuf = Buffer.from(exe.generate());
  const tmpPath = `${exePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, outBuf);
  renameSync(tmpPath, exePath);
  return { patched: true, reason: 'injected' };
}

function readPeManifestXml(exePathOrBytes) {
  const { NtExecutable, NtExecutableResource } = createRequire(import.meta.url)('resedit');
  const bytes = Buffer.isBuffer(exePathOrBytes) ? exePathOrBytes : readFileSync(exePathOrBytes);
  const entry = NtExecutableResource.from(
    NtExecutable.from(bytes, { ignoreCert: true }),
  ).entries.find((e) => e.type === 24);
  return entry ? Buffer.from(entry.bin).toString('utf8') : null;
}

export function peHasLongPathAwareManifest(exePathOrBytes) {
  const xml = readPeManifestXml(exePathOrBytes);
  return xml ? /<(?:[a-z0-9_]+:)?longPathAware\b[^>]*>\s*true\s*<\//i.test(xml) : false;
}

const REQ_EXEC_LEVEL_RE =
  /<(?:[a-z0-9_]+:)?requestedExecutionLevel\b([^<>]*)(?:\/>|>[^<>]*<\/(?:[a-z0-9_]+:)?requestedExecutionLevel\s*>)/gi;

export function manifestXmlHasAsInvoker(xml) {
  const active = String(xml ?? '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<\/(?:[a-z0-9_]+:)?requestedExecutionLevel\b/i.test(active.replace(REQ_EXEC_LEVEL_RE, '')))
    return false;
  const tags = [...active.matchAll(REQ_EXEC_LEVEL_RE)];
  if (tags.length !== 1) return false;
  const attrs = tags[0][1] ?? '';
  const pick = (re, def = '') => {
    const m = re.exec(attrs);
    return (m?.[1] ?? m?.[2] ?? def).trim().toLowerCase();
  };
  return (
    pick(/\blevel\s*=\s*(?:"([^"]*)"|'([^']*)')/i) === 'asinvoker' &&
    pick(/\buiAccess\s*=\s*(?:"([^"]*)"|'([^']*)')/i, 'false') === 'false'
  );
}

/** Ensures RT_MANIFEST (type 24) declares a single `level="asInvoker" uiAccess="false"` before signing. */
export function ensurePeAsInvokerManifest(exePath) {
  const { NtExecutable, NtExecutableResource } = createRequire(import.meta.url)('resedit');
  const exe = NtExecutable.from(readFileSync(exePath), { ignoreCert: true });
  const res = NtExecutableResource.from(exe);
  const entry = res.entries.find((e) => e.type === 24);
  const toBin = (s) => {
    const b = Buffer.from(s, 'utf8');
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  let reason = 'injected';
  if (!entry) {
    res.entries.push({
      type: 24,
      id: 1,
      lang: 1033,
      codepage: 1200,
      bin: toBin(DEFAULT_AS_INVOKER_MANIFEST_XML),
    });
    reason = 'created-manifest';
  } else {
    const rawXml = Buffer.from(entry.bin)
      .toString('utf8')
      .replace(/^\uFEFF/, '');
    if (manifestXmlHasAsInvoker(rawXml)) return { patched: false, reason: 'already-as-invoker' };
    const clean = rawXml.replace(/<!--[\s\S]*?-->/g, '');
    let patchedXml = clean;
    if (REQ_EXEC_LEVEL_RE.test(clean)) {
      let replaced = false;
      patchedXml = clean.replace(REQ_EXEC_LEVEL_RE, (full) => {
        if (replaced) return '';
        replaced = true;
        const p = /^<([a-z0-9_]+):requestedExecutionLevel\b/i.exec(full)?.[1];
        return p
          ? `<${p}:requestedExecutionLevel level="asInvoker" uiAccess="false"/>`
          : AS_INVOKER_TAG;
      });
      reason = 'normalized-level';
    } else {
      const p1 = `<requestedPrivileges>${AS_INVOKER_TAG}</requestedPrivileges>`;
      const p2 = `<security>${p1}</security>`;
      const rules = [
        [/<\/(?:[a-z0-9_]+:)?requestedPrivileges>/i, `${AS_INVOKER_TAG}$&`],
        [/<\/(?:[a-z0-9_]+:)?security>/i, `${p1}$&`],
        [/<\/(?:[a-z0-9_]+:)?trustInfo>/i, `${p2}$&`],
        [
          /<\/(?:[a-z0-9_]+:)?assembly>/i,
          `<trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">${p2}</trustInfo>$&`,
        ],
      ];
      const rule = rules.find(([re]) => re.test(clean));
      if (rule) patchedXml = clean.replace(rule[0], rule[1]);
    }
    if (!manifestXmlHasAsInvoker(patchedXml))
      return { patched: false, reason: 'manifest-shape-unrecognized' };
    entry.bin = toBin(patchedXml);
  }
  res.outputResource(exe);
  const tmpPath = `${exePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, Buffer.from(exe.generate()));
  renameSync(tmpPath, exePath);
  return { patched: true, reason };
}

export function peHasAsInvokerManifest(exePathOrBytes) {
  const xml = readPeManifestXml(exePathOrBytes);
  return xml ? manifestXmlHasAsInvoker(xml) : false;
}
