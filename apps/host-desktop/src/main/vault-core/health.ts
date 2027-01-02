import { createHash } from 'node:crypto';
import { estimatePasswordStrength } from './generator.js';
import {
  DEFAULT_VAULT_CLI_SETTINGS,
  isValidVaultItemAgentAccess,
  resolveEffectiveBlindAccess,
  resolveEffectiveProcessAccess,
  type VaultCliSettings,
  type VaultHealthReport,
  type VaultItemRecord,
  type VaultItemSummary,
} from '../../shared/vault-types.js';

const STALE_DAYS_MS = 180 * 24 * 60 * 60 * 1000;

function hashPasswordForReuse(password: string): string {
  return createHash('sha256').update(password, 'utf8').digest('hex');
}

export function analyzeVaultHealth(
  items: readonly VaultItemRecord[],
  nowMs = Date.now(),
): VaultHealthReport {
  const active = items.filter((item) => !item.deletedAt);
  const weakIds: string[] = [];
  const staleIds: string[] = [];
  const passwordBuckets = new Map<string, string[]>();

  for (const item of active) {
    if (item.password) {
      const strength = estimatePasswordStrength(item.password);
      if (strength.score <= 1) {
        weakIds.push(item.id);
      }
      const h = hashPasswordForReuse(item.password);
      const list = passwordBuckets.get(h);
      if (list) list.push(item.id);
      else passwordBuckets.set(h, [item.id]);
    }
    const updatedMs = Date.parse(item.updatedAt);
    if (item.password && Number.isFinite(updatedMs) && nowMs - updatedMs > STALE_DAYS_MS) {
      staleIds.push(item.id);
    }
  }

  const reusedIds: string[] = [];
  for (const ids of passwordBuckets.values()) {
    if (ids.length > 1) {
      reusedIds.push(...ids);
    }
  }

  return {
    totalActive: active.length,
    weakIds,
    reusedIds,
    staleIds,
  };
}

export function summarizeVaultItems(
  items: readonly VaultItemRecord[],
  nowMs = Date.now(),
  cliSettings: VaultCliSettings = DEFAULT_VAULT_CLI_SETTINGS,
): { summaries: VaultItemSummary[]; health: VaultHealthReport } {
  const health = analyzeVaultHealth(items, nowMs);
  const weakSet = new Set(health.weakIds);
  const reusedSet = new Set(health.reusedIds);

  const summaries: VaultItemSummary[] = items.map((item) => {
    const strength = estimatePasswordStrength(item.password);
    const notesPreview = item.notes.length > 120 ? `${item.notes.slice(0, 117)}...` : item.notes;
    const agentAccess = isValidVaultItemAgentAccess(item.agentAccess)
      ? item.agentAccess
      : 'inherit';
    return {
      id: item.id,
      category: item.category,
      title: item.title,
      favorite: item.favorite,
      username: item.username,
      hasPassword: item.password.length > 0,
      hasTotp: Boolean(item.totpSecret && item.totpSecret.trim().length > 0),
      urls: item.urls,
      apps: item.apps,
      autoTypeSequence: item.autoTypeSequence,
      notesPreview,
      tags: item.tags,
      agentAccess,
      effectiveBlindAccess: resolveEffectiveBlindAccess(agentAccess, cliSettings),
      effectiveProcessAccess: resolveEffectiveProcessAccess(agentAccess, cliSettings),
      passwordHistoryCount: item.passwordHistory.length,
      strengthScore: strength.score,
      strengthLabel: strength.label,
      isWeak: weakSet.has(item.id),
      isReused: reusedSet.has(item.id),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      lastUsedAt: item.lastUsedAt,
      deletedAt: item.deletedAt,
    };
  });

  return { summaries, health };
}
