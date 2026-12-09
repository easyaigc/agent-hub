import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Production Swift ClientAuthorizationInfo & AccessGrantShareParser boundary check.
if (process.platform !== 'darwin') {
  console.log('iOS access grant Swift boundary skipped: Apple SDK required');
  process.exit(0);
}

const root = resolve(import.meta.dirname, '../..');
const parent = join(root, '.local/ios-access-grants-check');
await mkdir(parent, { recursive: true, mode: 0o700 });
const output = await mkdtemp(join(parent, 'run-'));

try {
  const [models, discovery, localization] = await Promise.all([
    readFile(join(root, 'apps/ios/Sources/Models.swift'), 'utf8'),
    readFile(join(root, 'apps/ios/Sources/CodexDiscovery.swift'), 'utf8'),
    readFile(join(root, 'apps/ios/Sources/Localization.swift'), 'utf8'),
  ]);

  const authMatch = models.match(/(?:^|\n)struct ClientAuthorizationInfo:[^\n]*\{[\s\S]*?\n\}/);
  assert(authMatch, 'Missing ClientAuthorizationInfo in Models.swift');

  const shareMatch = discovery.match(
    /(?:^|\n)struct ParsedAccessGrantShare:[^\n]*\{[\s\S]*?\n\}\n\nenum AccessGrantShareParser \{[\s\S]*?\n\}/,
  );
  assert(shareMatch, 'Missing AccessGrantShareParser in CodexDiscovery.swift');

  const harness = `
import Foundation

${localization}

${authMatch[0]}

${shareMatch[0]}

@main
struct VerifyAccessGrants {
  static func main() throws {
    let now = Date(timeIntervalSince1970: 1_796_790_000)
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

    // 1. Permanent grant
    let perm = ClientAuthorizationInfo(grantType: "permanent", grantId: "g1", grantLabel: "办公手机", allowedAgents: ["codex", "antigravity"], expiresAt: nil)
    assert(!perm.isTemporary)
    assert(!perm.isExpired(at: now))
    assert(!perm.isExpiringSoon(at: now))
    assert(perm.scopeLabel == nil)
    assert(perm.expirySummary(now: now) == "永久授权", "perm summary: \\(perm.expirySummary(now: now))")

    // 2. Temporary active grant with single-agent scope
    let in2h15m = iso.string(from: now.addingTimeInterval(2 * 3600 + 15 * 60))
    let temp = ClientAuthorizationInfo(grantType: "temporary", grantId: "g2", grantLabel: "临时访客", allowedAgents: ["codex"], expiresAt: in2h15m)
    assert(temp.isTemporary)
    assert(!temp.isExpired(at: now))
    assert(!temp.isExpiringSoon(at: now))
    let tempSummary = temp.expirySummary(now: now)
    assert(tempSummary.contains("临时授权 · 剩 2小时15分") && tempSummary.contains("仅 Codex"), "temp summary: \\(tempSummary)")

    // 3. Expiring soon (<= 15m)
    let in5m = iso.string(from: now.addingTimeInterval(5 * 60))
    let soon = ClientAuthorizationInfo(grantType: "temporary", grantId: "g3", grantLabel: nil, allowedAgents: ["antigravity"], expiresAt: in5m)
    assert(soon.isExpiringSoon(at: now))
    assert(soon.expirySummary(now: now).contains("仅 Antigravity"))

    // 4. Wall-clock expired & explicit expiredOverride
    let past = iso.string(from: now.addingTimeInterval(-30))
    let expired = ClientAuthorizationInfo(grantType: "temporary", grantId: "g4", grantLabel: nil, allowedAgents: nil, expiresAt: past)
    assert(expired.isExpired(at: now))
    assert(expired.expirySummary(now: now) == "临时授权 · 已到期", "expired summary: \\(expired.expirySummary(now: now))")
    assert(temp.expirySummary(now: now, expiredOverride: true) == "临时授权 · 已到期 · 仅 Codex")

    // 5. AccessGrantShareParser: Desktop Manager share bundle
    let bundle = """
    电脑：Mac Mini M4 Pro 24G
    地址：https://192.168.8.148:8796
    备用地址：https://100.96.0.4:8796
    指纹前 8 位：ABCDEF12
    授权码：aht_0123456789abcdef0123456789abcdef
    """
    let parsed = AccessGrantShareParser.parse(bundle)
    assert(parsed != nil, "bundle should parse")
    assert(parsed?.name == "Mac Mini M4 Pro 24G")
    assert(parsed?.endpoints == ["https://192.168.8.148:8796", "https://100.96.0.4:8796"])
    assert(parsed?.fingerprintPrefix == "abcdef12")
    assert(parsed?.code == "aht_0123456789abcdef0123456789abcdef")

    // 6. Raw aht_ / ahp_ codes vs invalid text
    assert(AccessGrantShareParser.isAccessGrantCode("aht_0123456789abcdef0123456789abcdef"))
    assert(AccessGrantShareParser.isAccessGrantCode("ahp_0123456789abcdef0123456789abcdef"))
    assert(!AccessGrantShareParser.isAccessGrantCode("not-a-grant-code"))
    assert(AccessGrantShareParser.extractCode(from: bundle) == "aht_0123456789abcdef0123456789abcdef")
    assert(AccessGrantShareParser.parse("hello world") == nil)

    // 7. JSON Codable roundtrip
    let encoded = try JSONEncoder().encode(temp)
    let decoded = try JSONDecoder().decode(ClientAuthorizationInfo.self, from: encoded)
    assert(decoded == temp)

    print("PASS: iOS ClientAuthorizationInfo and AccessGrantShareParser production boundary checks passed")
  }
}
`;

  const swiftFile = join(output, 'verify.swift');
  const binary = join(output, 'verify');
  await writeFile(swiftFile, harness, { mode: 0o600 });
  execFileSync(
    'xcrun',
    ['swiftc', '-swift-version', '5', '-parse-as-library', swiftFile, '-o', binary],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );
  const log = execFileSync(binary, { encoding: 'utf8' });
  assert.match(
    log,
    /PASS: iOS ClientAuthorizationInfo and AccessGrantShareParser production boundary checks passed/,
  );
  console.log(log.trim());
} finally {
  await rm(output, { recursive: true, force: true });
}
