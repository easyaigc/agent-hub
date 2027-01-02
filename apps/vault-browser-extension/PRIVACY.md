# Privacy Policy — Agent Hub 密码箱自动回填 (Agent Hub Password Vault Autofill)

> **Effective Date / 生效日期**: 2027-01-02  
> **Applies To / 适用范围**: Chrome / Edge / Chromium browser extension **Agent Hub 密码箱自动回填** (_Agent Hub Password Vault Autofill_)

---

## 中文版（简体中文）

### 1. 概述

**Agent Hub 密码箱自动回填**（以下简称“本扩展”）是 **Agent Hub Host Manager** 桌面应用的官方配套浏览器扩展，用于在用户访问网站时与本机运行的桌面端密码箱通信，提供网站登录凭据（用户名、密码及 2FA/TOTP 验证码）的匹配查询、用户确认后的自动回填、新登录凭据保存提示及强密码生成功能。

**本扩展完全在您的本地设备上运行，不向任何远程服务器收集、上传、存储、出售或共享您的任何个人数据或密码库内容。**

### 2. 本扩展在本地处理的数据类型

为实现单一核心功能（本地零知识密码箱的网站登录回填与保存），本扩展仅在您的本机浏览器与本机 **Agent Hub Host Manager** 桌面端之间按需处理以下数据：

1. **身份验证信息（用户名、密码与 2FA/TOTP 一次性验证码）**
   - 仅在您于本机桌面端解锁密码箱、并在网页内联菜单或扩展弹窗中**显式点击选择**某个账号后，本扩展才通过操作系统原生消息通道（Native Messaging，`com.bcai.agenthub.vault`）向本机桌面端请求该条目的凭据，并直接填入当前顶层网页的可见登录表单中。
   - 当您提交新的登录或修改密码表单并**显式点击确认保存**时，本扩展才会将当前站点地址、用户名与密码通过本机加密通道发往您本机的 Agent Hub Host Manager 桌面端进行本地加密保存。
   - 本扩展**绝不会**将明文密码库条目持久化存储在浏览器扩展存储中。
2. **当前网页源（Origin）与可见登录表单结构**
   - 仅在顶层网页（`https://*/*`、`http://localhost/*`、`http://127.0.0.1/*`，不注入第三方跨源 `iframe`）检测可见的登录输入框，并按当前页面的精确源（Origin）向本机桌面端查询已保存的匹配条目元数据（如标题、域名、掩码/用户名预览）。
   - 不读取与登录表单无关的页面内容，不记录或上传您的浏览历史。
3. **本地配对元数据**
   - 存储在浏览器本地的 `chrome.storage.local` 中，仅包含本机桌面端配对标识、基于 6 位一次性配对码通过 X25519 协商派生的本机会话密钥及防重放消息序号。该数据不会同步至浏览器云端（不使用 `chrome.storage.sync`），也不会发送至任何第三方服务器。

### 3. 权限使用说明

- **`nativeMessaging`**：仅用于与您本机已安装并启用的 Agent Hub Host Manager 原生消息宿主（`com.bcai.agenthub.vault`）进行端到端加密（X25519 + AES-256-GCM）的本机进程间通信。
- **`storage`**：仅用于在 `chrome.storage.local` 中保存本机配对 ID、本地会话密钥与防重放计数器。
- **`activeTab`**：仅在您主动点击浏览器工具栏上的扩展图标时，读取当前活动标签页的 Origin，以展示匹配当前网站的已保存账号并响应您的手动回填操作。
- **内容脚本（`https://*/*`、`http://localhost/*`、`http://127.0.0.1/*`，`all_frames: false`）**：仅用于识别顶层页面的可见登录表单、展示独立隔离的账号选择浮层与保存确认条，不会在跨源子帧中运行。

### 4. 数据存储、传输与零远端收集承诺

- **零远端传输**：本扩展不包含任何后端 API 请求、遥测统计（Analytics）、错误上报 SDK、广告追踪器或远程加载执行的代码。
- **严格本机隔离**：所有凭据交换均局限于同一台电脑上的浏览器进程与 Agent Hub Host Manager 桌面进程之间，且每次配对均需用户在桌面端显式确认 6 位配对码。
- **不出售、不共享**：我们不会向任何第三方出售、出租、交易或转让用户数据，也不会将用户数据用于个性化广告、用户画像、信用评估或任何与本扩展单一核心功能无关的用途。本扩展严格遵守 Google《Chrome 网上应用店用户数据政策》（含“有限使用 / Limited Use”要求）。

### 5. 数据保留、撤销与删除

- 您随时可以在 **Agent Hub Host Manager 桌面端 → 设置 → 密码箱** 中一键撤销当前浏览器扩展的配对授权，撤销后原有本地会话密钥立即失效。
- 您随时可以在浏览器扩展管理页面卸载本扩展或清除扩展本地数据，这将立即删除 `chrome.storage.local` 中的所有本地配对元数据；您的加密密码库文件仍仅由您本机的 Agent Hub Host Manager 桌面端管理。

### 6. 政策更新与联系我们

如本扩展的功能或本地数据处理方式发生变化，我们将更新本页并标明最新生效日期。如有任何隐私相关疑问或支持需求，请通过以下公开渠道联系我们：

- 支持页面：https://51easyai.com/agent-hub/support.html
- 开源仓库与问题反馈：https://github.com/easyaigc/agent-hub

---

## English Version

### 1. Overview

**Agent Hub Password Vault Autofill** ("the Extension") is the official companion browser extension for the **Agent Hub Host Manager** desktop application. It connects to the user's locally running desktop vault to match websites, autofill user-selected credentials (usernames, passwords, and 2FA/TOTP codes), prompt to save newly submitted logins upon confirmation, and generate strong passwords.

**The Extension operates strictly locally on your device. It does not collect, transmit, store on remote servers, sell, or share any personal data or vault contents with the developer or any third party.**

### 2. Data Handled Locally

To deliver its single purpose (local zero-knowledge password autofill and credential saving), the Extension processes the following data solely on your local computer between your browser and your local **Agent Hub Host Manager** desktop app:

1. **Authentication Information (Usernames, Passwords, and 2FA/TOTP Codes)**
   - Credentials are requested from your locally unlocked desktop vault over the OS Native Messaging channel (`com.bcai.agenthub.vault`) **only** when you explicitly select an account in the inline picker or extension popup, and are filled directly into visible login inputs on the active top-level webpage.
   - When you submit a new or updated login form and **explicitly click Save**, the Extension sends the site origin, username, and password over the encrypted local Native Messaging channel to your local desktop app for encrypted storage.
   - The Extension **never** persists plaintext vault passwords in browser extension storage.
2. **Active Page Origin & Visible Login Form Metadata**
   - On top-level pages (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`, with `all_frames: false`), the content script detects visible login fields and queries the local desktop app by the page's exact origin to list matching saved entries.
   - The Extension does not read unrelated page content and does not record or transmit your browsing history.
3. **Local Pairing Metadata**
   - Stored exclusively in `chrome.storage.local` (never `chrome.storage.sync`), containing only the local desktop pairing ID, the X25519-derived local session key established via a user-confirmed 6-digit pairing code, and an anti-replay message counter.

### 3. Permissions Justification

- **`nativeMessaging`**: Used exclusively for end-to-end encrypted (X25519 + AES-256-GCM) local IPC with the user's installed Agent Hub Host Manager native messaging host (`com.bcai.agenthub.vault`).
- **`storage`**: Used exclusively to store local pairing metadata (`pairingId`, local session key, and anti-replay counter) in `chrome.storage.local`.
- **`activeTab`**: Used only when you click the extension toolbar icon to read the active tab's origin, display matching local entries, and fill the active login form upon your action.
- **Content Scripts (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`, `all_frames: false`)**: Used to detect visible top-level login forms, render an isolated autofill picker, and show a save confirmation prompt. Never runs in cross-origin iframes.

### 4. No Remote Transmission & Chrome Web Store Limited Use Compliance

- **Zero Remote Servers**: The Extension performs no remote network requests, includes no analytics, telemetry, crash reporting, advertising trackers, or remotely hosted code.
- **Strict Local Boundary**: All credential exchanges remain strictly on the same local machine over authenticated, encrypted Native Messaging.
- **Limited Use Disclosure**: The use of information received from browser APIs adheres strictly to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/), including the Limited Use requirements. We never sell, rent, or transfer user data to third parties, and never use it for advertising, profiling, or creditworthiness.

### 5. Data Retention, Revocation & Deletion

- You can revoke the extension's pairing at any time inside **Agent Hub Host Manager → Settings → Password Vault**, immediately invalidating its local session key.
- Removing or uninstalling the Extension from your browser immediately deletes all local pairing metadata stored in `chrome.storage.local`. Your encrypted vault file remains solely under your control on your local computer.

### 6. Changes & Contact

If the Extension's local data handling changes, this document will be updated with a new effective date. For privacy questions or support, please contact us via:

- Support Page: https://51easyai.com/agent-hub/support-en.html
- Repository & Issue Tracker: https://github.com/easyaigc/agent-hub
