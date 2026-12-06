# Windows shared desktop upgrade compatibility

The shared WebSocket service retains its existing peer authentication and
capability-token architecture. This change only extends local discovery,
installation migration and deterministic tool startup. No Host/mobile contract,
account, thread ownership or operation-replay policy changes.

## Executable selection

Package discovery delegates to the existing `discoverWindowsDesktopCli` resolver.
The current package payload is authoritative; a bounded official staged copy is
preferred only when its SHA-256 matches those exact bytes. No PATH search,
arbitrary override, most-recent timestamp or version-number shortcut selects a
different payload. The service owner record continues to identify the actual
launched path and digest, and live listener verification retains its PID,
creation-time, same-user and same-session checks.

## Recoverable migration

Before changing the environment, the installer writes a private journal holding
the original configuration and before/installed values for its route. An active
legacy `CODEX_CLI_PATH` is changed only when the private installation manifest has
the known product format, the exact expected launcher path and its current
matching SHA-256. Other executable overrides are preserved. An explicit
`CODEX_APP_SERVER_FORCE_CLI=1` blocks migration; the installer does not clear it.

The journal is written before mutation, retained across retries and reused on
reinstallation. Writes are compared against the recorded before/installed
values. Partial failures restore only this attempt's changes. Disabling restores
the prior environment and configuration only while still owned by this
installation; later changes by another tool are preserved. User environment
values travel through a private UTF-8 input file to the native helper, not
interpolated PowerShell source or process arguments.

Migration does not terminate the old desktop or executor. Applying its future
launch settings is not proof that the running desktop has switched transports.
Use a separate state directory and ports for acceptance. A production change
requires a coordinated normal desktop restart and verification of the exact
existing Host, device authorization and runtime; never run a second execution
service against an active production Codex home.

## Desktop tools and explicit limit

The service supplies deterministic `node_repl`, `artifact_session` and
`cua_repl` launch context from installed resources. Bounded official staged tool
executables are eligible only as an exact-byte pair matching that package. A
failed optional-tool discovery is reported without disabling unrelated chat
capabilities. The executor does not inherit a launcher's old CLI override,
WebSocket route or `CODEX_APP_TOOLS_PIPE_PATH` from another desktop lifecycle.

This is **not** a desktop-native tool-pipe handoff implementation. The random
pipe is generated inside the actual desktop and is not obtained by inspecting
another process, copied from a previous session, guessed or fabricated. Neither
this launch context nor a direct isolated Node REPL test proves that the owning
desktop's internal browser, Codex UI tools or browser-task authorization works.
An authorized desktop integration must provide that context before these
capabilities can be declared fully compatible. Never bypass chat ownership,
browser access or other authorization checks to make a test pass.

## Checks and merge preparation

Run the Host dependency build and these checks on Windows:

```text
pnpm check:windows-shared-desktop
pnpm check
```

The installer test uses real private NTFS files with an in-memory registry and
does not register a scheduled task. Its disable check uses a unique absent task
name. The UTF-8 native-helper test uses child-process environment scope only.
The real service test uses independent state/home and loopback ports. These
are different evidence from a logged-in desktop/mobile model turn and from a
true Codex/Codex++ upgrade.

Submit the executable fix, migration and tool context as independent review
units. Recheck the actual target main and rerun affected tests after integration.
A public-mirror base can be supplied through the existing
`MOBILE_PARITY_BASE_SHA` option for source-change coverage when Gitea's historical
baseline is unavailable; record the exact base and do not rewrite the project's
baseline or treat a public mirror as proof of unpublished Gitea changes.
