import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function read(path) {
  return readFileSync(path, 'utf8');
}

function countMatches(text, regex) {
  return (text.match(regex) ?? []).length;
}

// 1. Shared KMP core must be wired on both platforms for extracted policies.
const requiredSharedWiring = [
  ['apps/ios/Sources/AntigravityAgentClient.swift', /import MobileCore/],
  [
    'apps/ios/Sources/AntigravityAgentClient.swift',
    /HistoryWindowPolicy\.shared\.antigravityWindow/,
  ],
  [
    'apps/ios/Sources/AntigravityAgentClient.swift',
    /AntigravityPolicy\.shared\.normalizedCapabilities/,
  ],
  ['apps/ios/Sources/SessionStore.swift', /HistoryWindowPolicy\.shared\.acceptsEarlierPage/],
  [
    'apps/ios/Sources/SessionStore.swift',
    /HistoryWindowPolicy\.shared\.shouldRecordConnectionFailureForHistoryRead/,
  ],
  ['apps/ios/Sources/SessionStore.swift', /SessionPolicies\.shared\.canComposeChat/],
  ['apps/ios/Sources/Uploads.swift', /UploadPolicy\.shared\.canRetryTransientChunk/],
  [
    'apps/ios/Sources/AntigravityCoordinationController.swift',
    /AntigravityPolicy\.shared\.coordinationCanSend/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/AntigravityAgentClient.kt',
    /HistoryWindowPolicy\.antigravityWindow/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/AntigravityAgentClient.kt',
    /AntigravityPolicy\.normalizedCapabilities/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/MobileSession.kt',
    /HistoryWindowPolicy\.acceptsEarlierPage/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/MobileSession.kt',
    /HistoryWindowPolicy\.shouldRecordConnectionFailureForHistoryRead/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/MobileSession.kt',
    /SessionPolicies\.canComposeChat/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/NativeUploadCenter.kt',
    /UploadPolicy\.canRetryTransientChunk/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/AntigravityCoordinationController.kt',
    /AntigravityPolicy\.coordinationCanSend/,
  ],
  ['apps/ios/Sources/RelayCrypto.swift', /RelayProtocolCore\.shared\.canonicalRelayOrigin/],
  ['apps/ios/Sources/CodexDiscovery.swift', /AccessGrantRules\.shared\.parse/],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/RelayCrypto.kt',
    /RelayProtocolCore\.canonicalRelayOrigin/,
  ],
  [
    'apps/android/src/main/kotlin/com/agenthub/android/CodexPrivateConnection.kt',
    /AccessGrantRules\.parse/,
  ],
];

for (const [file, pattern] of requiredSharedWiring) {
  assert.match(read(file), pattern, `Missing shared core wiring ${pattern} in ${file}`);
}

// 2. Removed duplicate platform-local policies must never return.
const forbiddenPatterns = [
  [
    'apps/android/src/main/kotlin/com/agenthub/android/HostReads.kt',
    /object\s+MobileHistoryWindowPolicy/,
  ],
];
for (const [file, pattern] of forbiddenPatterns) {
  assert.equal(
    pattern.test(read(file)),
    false,
    `Forbidden duplicate policy ${pattern} found in ${file}`,
  );
}

// 3. UI layer leak ceilings (ratchet strictly downward across P0 -> P2).
const uiCeilings = [
  {
    file: 'apps/ios/Sources/RootView.swift',
    rules: [
      { name: 'agentId literal branching', pattern: /agentId\s*(?:==|!=)\s*"/g, max: 0 },
      { name: 'direct HostService call', pattern: /\bHostService\./g, max: 0 },
      { name: 'POSIX Darwin.open in View', pattern: /\bDarwin\.open\b/g, max: 0 },
    ],
  },
  {
    file: 'apps/ios/Sources/Sheets.swift',
    rules: [
      { name: 'agentId literal branching', pattern: /agentId\s*(?:==|!=)\s*"/g, max: 7 },
      { name: 'direct HostService call', pattern: /\bHostService\./g, max: 2 },
      { name: 'direct UserDefaults in Sheet', pattern: /\bUserDefaults\.standard\b/g, max: 0 },
    ],
  },
  {
    file: 'apps/ios/Sources/UsageViews.swift',
    rules: [{ name: 'embedded UsageStore', pattern: /\bclass UsageStore\b/g, max: 0 }],
  },
  {
    file: 'apps/ios/Sources/Uploads.swift',
    rules: [
      { name: 'embedded UploadProgressView', pattern: /\bstruct UploadProgressView\b/g, max: 0 },
    ],
  },
  {
    file: 'apps/android/src/main/kotlin/com/agenthub/android/AntigravityDesktopPage.kt',
    rules: [
      {
        name: 'direct NativeHostReads/Commands',
        pattern: /\bNative(?:HostReads|CodexCommands)\b/g,
        max: 0,
      },
      { name: 'direct SharedPreferences in Page', pattern: /\bgetSharedPreferences\b/g, max: 0 },
    ],
  },
  {
    file: 'apps/android/src/main/kotlin/com/agenthub/android/NativeSheets.kt',
    rules: [{ name: 'agentId literal branching', pattern: /agentId\s*(?:==|!=)\s*"/g, max: 1 }],
  },
  {
    file: 'apps/android/src/main/kotlin/com/agenthub/android/ExecutionPanels.kt',
    rules: [{ name: 'agentId literal branching', pattern: /agentId\s*(?:==|!=)\s*"/g, max: 0 }],
  },
];

const summary = [];
for (const entry of uiCeilings) {
  const source = read(entry.file);
  for (const rule of entry.rules) {
    const count = countMatches(source, rule.pattern);
    assert.ok(
      count <= rule.max,
      `${entry.file}: ${rule.name} count ${count} exceeds ceiling ${rule.max}`,
    );
    summary.push({ file: entry.file, rule: rule.name, count, max: rule.max });
  }
}

console.log('Mobile architecture boundaries PASSED:', JSON.stringify(summary));
