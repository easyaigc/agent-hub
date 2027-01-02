import { createHmac } from 'node:crypto';
import type { TotpCodeResult } from '../../shared/vault-types.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export interface ParsedTotpConfig {
  secretBytes: Buffer;
  algorithm: 'sha1' | 'sha256' | 'sha512';
  digits: number;
  period: number;
  issuer?: string | undefined;
  account?: string | undefined;
}

export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, '');
  if (!cleaned) {
    throw new Error('TOTP 密钥为空');
  }
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) {
      throw new Error('无效的 Base32 TOTP 密钥');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (output.length === 0) {
    throw new Error('无效的 Base32 TOTP 密钥');
  }
  return Buffer.from(output);
}

export function parseTotpSecret(rawInput: string): ParsedTotpConfig {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('TOTP 密钥为空');
  }

  if (trimmed.toLowerCase().startsWith('otpauth://')) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('无效的 otpauth:// URI');
    }
    if (url.hostname.toLowerCase() !== 'totp') {
      throw new Error('仅支持 TOTP 类型的 otpauth:// URI');
    }
    const secretParam = url.searchParams.get('secret');
    if (!secretParam) {
      throw new Error('otpauth:// URI 缺少 secret 参数');
    }
    const rawAlg = (url.searchParams.get('algorithm') || 'SHA1').toLowerCase();
    const algorithm: 'sha1' | 'sha256' | 'sha512' =
      rawAlg === 'sha256' ? 'sha256' : rawAlg === 'sha512' ? 'sha512' : 'sha1';
    const digits = Number(url.searchParams.get('digits') || '6');
    const period = Number(url.searchParams.get('period') || '30');
    if (!Number.isInteger(digits) || (digits !== 6 && digits !== 8)) {
      throw new Error('TOTP 位数仅支持 6 位或 8 位');
    }
    if (!Number.isInteger(period) || period < 10 || period > 120) {
      throw new Error('TOTP 周期超出有效范围');
    }
    const label = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    const [labelIssuer, labelAccount] = label.includes(':')
      ? label.split(':', 2)
      : [undefined, label || undefined];
    const issuer = url.searchParams.get('issuer') || labelIssuer || undefined;
    return {
      secretBytes: decodeBase32(secretParam),
      algorithm,
      digits,
      period,
      issuer,
      account: labelAccount,
    };
  }

  return {
    secretBytes: decodeBase32(trimmed),
    algorithm: 'sha1',
    digits: 6,
    period: 30,
  };
}

export function generateTotpCode(secretOrUri: string, nowMs = Date.now()): TotpCodeResult {
  const config = parseTotpSecret(secretOrUri);
  const epochSeconds = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSeconds / config.period);
  const remainingSeconds = config.period - (epochSeconds % config.period);

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);

  const hmac = createHmac(config.algorithm, config.secretBytes).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const mod = 10 ** config.digits;
  const code = String(binary % mod).padStart(config.digits, '0');
  const formatted =
    config.digits === 6
      ? `${code.slice(0, 3)} ${code.slice(3)}`
      : `${code.slice(0, 4)} ${code.slice(4)}`;

  return {
    code,
    formatted,
    period: config.period,
    remainingSeconds,
    issuer: config.issuer,
    account: config.account,
  };
}
