import { randomUUID } from 'node:crypto';
import {
  DEFAULT_AUTO_TYPE_SEQUENCE,
  type ImportFormat,
  type VaultItemRecord,
} from '../../shared/vault-types.js';

export type { ImportFormat };

export interface ImportResult {
  detectedFormat: string;
  items: VaultItemRecord[];
  skipped: number;
}

export function parseCsvRecords(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function makeItem(partial: {
  title: string;
  username?: string | undefined;
  password?: string | undefined;
  url?: string | undefined;
  totpSecret?: string | undefined;
  notes?: string | undefined;
  favorite?: boolean | undefined;
}): VaultItemRecord {
  const now = new Date().toISOString();
  const url = (partial.url ?? '').trim();
  return {
    id: randomUUID(),
    category: url ? 'web' : 'secret',
    title: partial.title.trim() || url || '未命名条目',
    favorite: Boolean(partial.favorite),
    username: (partial.username ?? '').trim(),
    password: partial.password ?? '',
    totpSecret: partial.totpSecret?.trim() || undefined,
    urls: url ? [{ url, matchMode: 'origin' }] : [],
    apps: [],
    autoTypeSequence: DEFAULT_AUTO_TYPE_SEQUENCE,
    notes: (partial.notes ?? '').trim(),
    tags: [],
    passwordHistory: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function importVaultData(rawText: string, format: ImportFormat = 'auto'): ImportResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { detectedFormat: 'empty', items: [], skipped: 0 };
  }

  // Bitwarden JSON detection
  if (format === 'bitwarden-json' || (format === 'auto' && trimmed.startsWith('{'))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('JSON 解析失败，请确认导入文件格式');
    }
    const obj = parsed as { items?: Array<Record<string, unknown>> };
    if (!Array.isArray(obj.items)) {
      throw new Error('未在 JSON 中找到 Bitwarden items 列表');
    }
    const items: VaultItemRecord[] = [];
    let skipped = 0;
    for (const raw of obj.items) {
      if (!raw || typeof raw !== 'object') {
        skipped++;
        continue;
      }
      const login = (raw.login ?? {}) as Record<string, unknown>;
      const uris = Array.isArray(login.uris) ? (login.uris as Array<{ uri?: string }>) : [];
      const firstUrl = uris.find((u) => typeof u?.uri === 'string' && u.uri.trim())?.uri ?? '';
      const name = typeof raw.name === 'string' ? raw.name : firstUrl;
      const username = typeof login.username === 'string' ? login.username : '';
      const password = typeof login.password === 'string' ? login.password : '';
      const totp = typeof login.totp === 'string' ? login.totp : undefined;
      const notes = typeof raw.notes === 'string' ? raw.notes : '';
      if (!name && !username && !password && !notes) {
        skipped++;
        continue;
      }
      const item = makeItem({
        title: name || firstUrl || '导入条目',
        username,
        password,
        url: firstUrl,
        totpSecret: totp,
        notes,
        favorite: Boolean(raw.favorite),
      });
      if (uris.length > 1) {
        item.urls = uris
          .map((u) => (typeof u?.uri === 'string' ? u.uri.trim() : ''))
          .filter(Boolean)
          .map((u) => ({ url: u, matchMode: 'origin' as const }));
      }
      items.push(item);
    }
    return { detectedFormat: 'bitwarden-json', items, skipped };
  }

  // CSV formats (Chrome/Edge, Bitwarden CSV, 1Password CSV)
  const rows = parseCsvRecords(trimmed);
  if (rows.length < 2) {
    return { detectedFormat: 'csv', items: [], skipped: 0 };
  }
  const headers = rows[0]!.map((h) => h.trim().toLowerCase());
  const idxOf = (...candidates: string[]) => {
    for (const c of candidates) {
      const i = headers.indexOf(c);
      if (i !== -1) return i;
    }
    return -1;
  };

  const titleIdx = idxOf('name', 'title');
  const urlIdx = idxOf('url', 'login_uri', 'website', 'urls');
  const userIdx = idxOf('username', 'login_username', 'user', 'email');
  const passIdx = idxOf('password', 'login_password');
  const totpIdx = idxOf('login_totp', 'totp', 'otpauth', 'one-time password');
  const noteIdx = idxOf('note', 'notes');
  const favIdx = idxOf('favorite');

  if (passIdx === -1 && userIdx === -1 && urlIdx === -1) {
    throw new Error('无法识别 CSV 表头，支持 Chrome/Edge、Bitwarden 与 1Password 导出格式');
  }

  const detectedFormat = headers.includes('login_username')
    ? 'bitwarden-csv'
    : headers.includes('title') && headers.includes('website')
      ? '1password-csv'
      : 'chrome-csv';

  const items: VaultItemRecord[] = [];
  let skipped = 0;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i]!;
    const title = titleIdx >= 0 ? (r[titleIdx] ?? '') : '';
    const url = urlIdx >= 0 ? (r[urlIdx] ?? '') : '';
    const username = userIdx >= 0 ? (r[userIdx] ?? '') : '';
    const password = passIdx >= 0 ? (r[passIdx] ?? '') : '';
    const totpSecret = totpIdx >= 0 ? (r[totpIdx] ?? '') : '';
    const notes = noteIdx >= 0 ? (r[noteIdx] ?? '') : '';
    const favorite = favIdx >= 0 ? /^(1|true|yes)$/i.test((r[favIdx] ?? '').trim()) : false;
    if (!title.trim() && !url.trim() && !username.trim() && !password) {
      skipped++;
      continue;
    }
    items.push(makeItem({ title, username, password, url, totpSecret, notes, favorite }));
  }

  return { detectedFormat, items, skipped };
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function exportVaultItemsToCsv(items: readonly VaultItemRecord[]): string {
  const header = ['name', 'url', 'username', 'password', 'totp', 'note'];
  const lines = [header.join(',')];
  for (const item of items) {
    if (item.deletedAt) continue;
    lines.push(
      [
        item.title,
        item.urls[0]?.url ?? '',
        item.username,
        item.password,
        item.totpSecret ?? '',
        item.notes,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return lines.join('\n') + '\n';
}
