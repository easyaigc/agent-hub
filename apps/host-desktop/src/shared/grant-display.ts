import type { HostAccessGrantSummary, InboundBindingViewDto } from './ipc-contract.js';

export function grantCopyBlock(
  grant: HostAccessGrantSummary,
  now = Date.now(),
): string | undefined {
  if (grant.revoked || grant.status === 'revoked') return '已停用';
  if (
    grant.status === 'expired' ||
    (grant.accessExpiresAt !== null && !(Date.parse(grant.accessExpiresAt) > now))
  )
    return '已到期';
  // Permanent access can outlive the initial pairing window.
  if (grant.claimExpiresAt !== null && !(Date.parse(grant.claimExpiresAt) > now))
    return '领取已过期';
  if (grant.status !== 'pending' && grant.status !== 'active') return '状态待确认';
  return undefined;
}

// Use public record IDs only. Extend colliding short IDs for this set of rows.
export function grantReferences(
  grants: readonly HostAccessGrantSummary[],
  bindings: readonly InboundBindingViewDto[],
) {
  const byId = new Map(grants.map((g) => [g.grantId, g]));
  const ids = [
    ...new Set([...byId.keys(), ...bindings.flatMap((b) => (b.grantId ? [b.grantId] : []))]),
  ].sort();
  const labels = new Map<string, string>();
  ids.forEach((id, i) => {
    let length = 8;
    while (
      length < id.length &&
      [ids[i - 1], ids[i + 1]].some((other) => other?.startsWith(id.slice(0, length)))
    )
      length++;
    labels.set(id, '#' + id.slice(0, length).toUpperCase());
  });
  return {
    id: (grantId: string) => labels.get(grantId),
    source(binding: InboundBindingViewDto): string {
      if (binding.grantId) {
        const grant = byId.get(binding.grantId);
        const label = grant?.label?.trim() || binding.grantLabel?.trim() || '无备注';
        return [grant ? '授权码' : '历史授权码', label, labels.get(binding.grantId)].join(' · ');
      }
      if (binding.reciprocalOrigin === 'issued_via_reciprocal') return '双向互配';
      if (binding.hostKeyAuthorized) return '主管理密钥';
      return binding.grantLabel ? '历史配对 · ' + binding.grantLabel : '历史配对';
    },
  };
}
