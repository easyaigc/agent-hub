# Windows shared desktop upgrade compatibility

## Scope and decision

Extend the current Windows shared WebSocket service rather than importing a
downstream launcher or replacing the Host protocol. Reuse the existing bounded
CLI resolver and preserve same-user/session, executable digest, capability-token,
and task-ownership checks. A second execution service and process-environment
scraping are excluded.

The alternative of continuing the legacy executable override inherits startup
and helper-command conflicts. Patching the installed desktop would conflict
with updates and is excluded. Neither is necessary for the verified path fix.

## Implementation plan and review units

1. Resolve the current package CLI with `discoverWindowsDesktopCli`, including
   its exact-byte staged-copy preference. Record and verify the actual selected
   path. Test changed/stale staged payloads and run the real shared-service test.
2. Add a private, recoverable environment migration. Recognize only this
   product's legacy installation manifest, matching launcher path and digest.
   Preserve unrelated overrides, forced-CLI choices, existing configuration,
   credentials and running processes. Prepare a journal before changing the
   environment; roll back compare-and-set writes on installation failure.
   Disable restores only values still owned by the installation.
3. Carry deterministic desktop tool runtime arguments through a narrow local
   launch builder using installed resource paths and the selected Codex home.
   Never recover or copy another process's random desktop tool pipe. Document
   the official desktop's existing per-thread handoff and require actual native
   tool execution before calling browser compatibility verified.
4. Release only the Host's verified idle shared-thread subscription, allowing
   the official desktop to refresh its own per-thread MCP context. Protect
   active turns, pending approvals and commands; fence release/reacquisition and
   reconnect generations. Reconcile unknown release outcomes without replaying
   input. Retain compatibility if an older engine lacks unsubscribe support.

## Compatibility and validation

No mobile wire/schema or account migration, no model-message replay, no desktop
restart and no production configuration change in this phase. Test the resolver,
isolated migration adapter, real Windows service authentication/identity, and
launch boundaries; run `pnpm check` and record unrelated baseline blockers.

Keep changes in separate local commits on the current public main baseline.
Re-fetch public main before closeout; rebase and rerun affected checks if it
moved. A clean merge is not proof of behavior, nor a promise of no future
conflict. The Gitea development-main and PR endpoint require authorized access;
public GitHub is a mirror, not the default development submission target. For
this change the human user explicitly requested a GitHub PR to
`easyaigc/agent-hub`; that task-scoped exception does not alter repository defaults.

## Acceptance boundary

Passing isolated tests proves only the tested service and migration behavior.
The real official engine with a synthetic local model/MCP also verifies
per-thread generation renewal, active-turn retention and completion release.
Real logged-in desktop/mobile messages, native browser access in its owning
chat, Codex++ interactions and a true application upgrade remain separate
acceptance steps. Do not claim deployment or automatic repair of future desktop
changes from these tests alone.
