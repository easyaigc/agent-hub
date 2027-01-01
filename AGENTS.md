# Repository guidance

> 本文件仅保留项目核心红线（严格 < 5 KB）；触发专项场景前按文末索引读取 `docs/agent-guides/` 对应细则，不得凭记忆省略。

## Context

- This repository is an iOS-first multi-computer Codex manager. Read `README.md`, `docs/architecture.md`, and `docs/feasibility.md` before changing integration boundaries.
- Use pnpm exclusively. Keep `pnpm-lock.yaml` in sync with dependency changes. Do not add npm, Yarn, or Bun lockfiles.
- Node services use ESM and workspace dependencies. Native iOS stays in `apps/ios` and builds through Xcode.

## 核心推送与发布红线

- **Gitea `origin/main` 为唯一开发主线**：所有开发分支、PR 创建与合并均在 Gitea（`BCAI/agent-hub-app`）完成，禁止推开发/PR 分支到 GitHub（`easyaigc/agent-hub` 由工作流同步）。
- **桌面管理器稳定版**：同一冻结源码交付已签名公证 macOS DMG/ZIP 与已签名 Windows x64 Setup.exe，双端验签后同步更新 README 平台矩阵并经 Gitea 同步 GitHub。
- **严禁手动刷新本机 CLI**：禁止手工复制或脚本覆盖本机 `agent-hub` CLI 及配套 SKILL；CLI、SKILL 与桌面端改动一律须经桌面端正式发版并由桌面端更新同步。

## Implementation boundaries

- Host Agent owns computer-local Codex access. Relay must not run Codex or own its login credentials.
- Keep Codex wire types and transport details behind `packages/codex-adapter`. Version-specific generated bindings should be isolated there when introduced.
- Our `packages/protocol` contracts are distinct from Codex JSON-RPC. Domain types currently marked as draft do not imply that endpoints are implemented.
- Every remote command must target a specific host and thread. A read from persisted history must not be presented as evidence that the desktop runtime is connected.
- Do not edit existing Codex history files or launch duplicate execution instances to simulate desktop integration.
- Keep health responses accurate: this bootstrap only advertises `health`. Add capabilities only with their actual implementations.
- Never commit credentials, real conversation exports, user attachments, or machine-local absolute paths. Documentation examples should use placeholders.

## Checks

- Run `pnpm check` for relevant TypeScript, workspace or tooling changes.
- Run `pnpm build:ios` for relevant native project changes when Xcode is available. Report a missing compiler or SDK accurately.
- Prefer meaningful boundary or integration checks. Do not add tests that merely repeat static type declarations.
- Update architecture, protocol or feasibility documents when their corresponding behavior changes. Preserve the distinction between proposed, implemented and verified capabilities.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

## 渐进式加载索引（触发前必读）

- 推送/PR 主线同步或桌面管理器正式发布与回退 → [repo-push-and-release.md](docs/agent-guides/repo-push-and-release.md)
- 更新或查询功能清单、iOS × EasyWork 计划状态与 `render_status.py` → [progress-and-alignment.md](docs/agent-guides/progress-and-alignment.md)
- 修改 Host 协议、Adapter、SKILL 分发、桥接恢复或版本兼容边界 → [host-protocol-and-lifecycle.md](docs/agent-guides/host-protocol-and-lifecycle.md)
- iOS Wi-Fi 真机调试、Android 固定 `.acceptance` 安装包或双端一致性维护 → [mobile-device-and-parity.md](docs/agent-guides/mobile-device-and-parity.md)
- 执行测试内容授权操作、真机测试样本处理或分阶段产物/磁盘回收 → [testing-and-resource-closeout.md](docs/agent-guides/testing-and-resource-closeout.md)
