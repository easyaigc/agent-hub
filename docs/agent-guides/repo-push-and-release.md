# 源码推送、PR 主线同步与桌面管理器正式发布规范

## 源码推送、PR 与主线同步

- Gitea 的 `BCAI/agent-hub-app` 是开发主仓库，`origin` 指向该仓库，主分支为 `main`。默认推送、开发分支、PR 创建、审查及合并全部在 Gitea 完成；不能因存在 `github` 远端或 GitHub 的 Compare & pull request 提示而改变目标。
- GitHub 的 `easyaigc/agent-hub` 是公开同步仓库，由现有 Gitea 工作流将已合并的 `main` 同步到 GitHub `main`，保留独立公开历史。不得将开发／PR 分支推到 GitHub 或在 GitHub 创建开发 PR，也不将本地主线直接推到 GitHub 代替同步。
- 推送及创建 PR 前核对实际远端、源分支和目标主线。本仓库默认配置为 `remote.pushDefault=origin`、`branch.main.pushRemote=origin`，`main` 跟踪 `origin/main`；使用 Gitea 工具或 API 创建 PR，不使用 GitHub PR 接口。
- 用户另行明确指定的公开发布／分发任务仅按其授权范围执行，不改变默认 PR 与合并目标；既有分发分支先核对任务依赖，不擅自删除。

## 桌面管理器正式发布

- 每次桌面管理器稳定版须使用同一冻结源码，同时交付已签名并公证的 macOS Apple 芯片 DMG、已签名的 Windows x64 Setup.exe 和 macOS 自动更新 ZIP。正式发布页与签名清单须包含完整资产，双端签名及下载校验通过后才提升稳定渠道。
- 稳定清单提升后，使用 `pnpm release:host-desktop:latest -- --tag <tag> --apply` 切换双端固定最新下载地址（`macos-arm64/latest.dmg`、`windows-x64/latest.exe`）的 OSS 软链接，并运行 `node scripts/check-host-desktop-release.mjs <tag> --stable --check-latest` 核验。
- 每次正式发布同步更新 README 平台矩阵中的当前版本和发布页（保留固定最新下载链接），经 Gitea `main` 的既有工作流同步到 GitHub `main` 并读回核对。发布步骤见 [桌面管理器分发与回退](docs/design/host-desktop-manager.md#63-分发与回退)。
