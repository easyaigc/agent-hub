# Windows shared upgrade compatibility: evidence scope

Date: 2026-12-06. Public source base:
`f91632a414b6c05bc4ccefce93eb82d8c0f9c896`.
This records candidate evidence, not production deployment or another current
feature-status list. Current platform status remains in the existing F05 ledger.

## Reproduction and resulting behavior

A real official execution engine with an isolated home and synthetic local
model/MCP reproduced a pinned per-thread tool configuration:

1. The desktop client creates a thread with generation-1 MCP configuration.
2. A Host client resumes that thread and retains its subscription.
3. The desktop reconnects/resumes with generation 2; the tool still returns 1.
4. A global MCP reload, or desktop-only unsubscribe, still returns 1.
5. Both clients unsubscribe; desktop resumes with generation 2; tool returns 2.

The official desktop has its own unsubscribe/resume registration lifecycle.
The adapter now releases only its verified idle subscription, allowing that
lifecycle to renew the context. It never supplies a copied desktop/browser pipe
or authority. Active turns, pending approvals and commands keep their
subscription; subsequent commands fence release and reacquire the same target.

## Candidate regression evidence

The final isolated run passed **35 tests, 0 failures, 0 skips**, comprising:

- `windows-shared-cli-resolution.test.mjs`
- `windows-shared-desktop-migration.test.mjs`
- `windows-shared-environment-install.test.mjs`
- `windows-shared-tools.test.mjs`
- `windows-shared-desktop.test.mjs`
- `desktop-shared-control.test.mjs`
- `desktop-shared-attachment-lifecycle.test.mjs`
- `windows-shared-tool-lifecycle.test.mjs`

The last test uses the real official Windows shared service and Adapter with a
synthetic loopback model/MCP. It verifies generation 1 to 2 renewal, active-turn
retention, completion release, exactly two model requests, no global reload and
no thread stop. It does not use a logged-in desktop, Android UI or native browser.
The official executable's version is environment metadata, not a compatibility
gate. Other fixtures cover unknown outcomes, optional-method compatibility,
approval retention and reconnect fencing.

The run's local before/after snapshots confirmed unchanged production
installation files and relevant environment, with original desktop and executor
processes still present. No production service was switched or restarted.
After replacing the test's asynchronous Promise executor and arbitrary delay
with explicit error cleanup and a completed-unsubscribe barrier, the real-engine
lifecycle test was rerun: 1 pass, 0 failures, 0 skips. No production source changed
between the 35-test run and this confirmation.

## Full-check limitation

Run the mandatory check against the actual public source-change baseline:

```powershell
$env:MOBILE_PARITY_BASE_SHA = 'f91632a414b6c05bc4ccefce93eb82d8c0f9c896'
pnpm check
```

The Windows full check is not green. Its existing
`desktop-runtime-upgrade.test.mjs` has six failures from POSIX-only
`process.getuid()`. `original-question-permissions.test.mjs` has three failures
from native ownership expectations and unavailable symlink privilege. The same
nine failures were reproduced on a clean export of the public base using the
same native runtime and external installed dependencies, with byte-identical
test files and corresponding implementation modules. The baseline run had
11 tests: 2 pass, 9 fail. No ownership check was weakened and these tests were
not skipped to claim a passing full gate.

The separate `pnpm check:windows-native` gate passed format, lint, type checking,
build and its preceding native/fixture groups, but stopped in
`desktop-ipc-smoke.mjs` at `oversizedIpcBoundaries`: the native private-state
check returned `UNSAFE_WINDOWS_PRIVATE_STATE:Win32Exception`. A second clean
export of the same public base reproduced that same failure and location.
The IPC fixture, transport fixture, private-state native implementation and IPC
implementation were byte-identical to the base. This establishes the observed
baseline failure; it does not make either complete gate green or validate the
groups that were not reached. Native/fixture results remain distinct from real
desktop or phone acceptance.

## Remaining acceptance

Logged-in original desktop/mobile interaction, actual native browser tools and
their owning task authorization, Codex++ startup, a real application upgrade,
and production deployment remain unverified by this candidate. Passing the
official-engine synthetic test does not close those acceptance steps. Maintain
draft review status until the applicable end-to-end checks are completed.
