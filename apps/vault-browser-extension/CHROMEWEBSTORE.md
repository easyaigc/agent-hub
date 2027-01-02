# Chrome Web Store & Edge Add-ons 上架资料（Agent Hub 密码箱）

> **Last Updated**: 2027-01-02
> **Extension Directory**: `apps/vault-browser-extension`
> **Version**: `0.1.0`

## 1. Store Listing Copy

- **Name**: `Agent Hub 密码箱自动回填` (EN: `Agent Hub Password Vault Autofill`)
- **Summary (≤132 chars)**: `连接本机 Agent Hub 密码箱，自动识别网站并安全回填账号、密码与 2FA 验证码，数据全程仅存本地。`
- **Category**: Productivity
- **Description**:
  Agent Hub 密码箱自动回填是 Agent Hub Host Manager 桌面端的官方配套浏览器扩展，帮助您在访问常用网站时安全管理与自动回填登录凭据：
  - **本地零知识加密**：所有账号、密码与 2FA 动态验证码仅保存在您本机加密密码库中，不上传云端服务器。
  - **防钓鱼精准匹配**：聚焦网站登录输入框时，自动按当前站点域名筛选匹配账号，需用户显式点选后才会回填，杜绝隐藏输入框或跨站页面静默窃取。
  - **一站式登录体验**：一键同时回填用户名、密码与 6 位 TOTP 两步验证码，并支持在登录新账号或修改密码时提示快捷保存。
  - **一键生成强密码**：可在扩展弹窗内直接生成高强度随机密码并复制。
  - **双向加密配对**：首次使用需通过桌面端生成的 6 位一次性配对码与本机桌面管理器完成端到端加密配对，随时可在桌面端撤销。

  _使用前提：需在本机安装并运行 Agent Hub Host Manager 桌面端，并在「设置 → 密码箱」中开启浏览器通道。_

## 2. Permissions Justification（商店审核必填）

- **`nativeMessaging`**: Connects exclusively to the locally installed Agent Hub Host Manager desktop application via the user-authorized native messaging host (`com.bcai.agenthub.vault`) to query matching website entries, retrieve user-selected credentials for autofill, and save new logins when the user confirms. No data is transmitted to any remote server.
- **`storage`**: Stores the local browser-to-desktop pairing identifier, derived local session key, and anti-replay message counter strictly inside the browser's local extension storage (`chrome.storage.local`). Never stores plaintext vault passwords.
- **`activeTab`**: Reads the active tab's origin when the user clicks the extension toolbar icon so the popup can show matching saved accounts for the current website and fill the active login form upon user click.
- **Content Scripts (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`, `all_frames: false`)**: Detects visible login forms on the top-level webpage when the user focuses a username or password input, displays an isolated selection menu for user-confirmed autofill, and offers to save newly submitted credentials. Never runs inside third-party cross-origin iframes.

## 3. Privacy & Data Use Disclosure

- **Public Privacy Policy URL**: `https://github.com/easyaigc/agent-hub/blob/main/apps/vault-browser-extension/PRIVACY.md`
- **Does this extension collect or transmit user data to remote servers?** **No.** All vault data remains strictly on the user's local computer inside Agent Hub Host Manager's encrypted local vault file.
- **Data types handled locally**: Authentication information (usernames, passwords, and TOTP codes) is exchanged solely over the local OS Native Messaging channel between the browser and the user's locally running desktop app, encrypted end-to-end after user-confirmed 6-digit pairing.
- **No analytics, no tracking, no third-party ads, no remote code execution.**

## 4. Packaging & Post-Publish Checklist

1. 运行打包脚本生成商店上架 ZIP（自动剔除开发固定 `key` 字段、`CHROMEWEBSTORE.md` 与 `scripts/`）：
   ```bash
   node apps/vault-browser-extension/scripts/package-store-zip.mjs
   ```
   产物输出到 `/tmp/agent-hub-vault-extension-store-v0.1.0.zip`（或指定输出路径参数）。
2. 在 Chrome Web Store / Edge Add-ons 后台上传 ZIP，补充至少 1 张 `1280×800` 截图与 128×128 图标（已内置 `icons/icon-128.png`）。
3. **商店正式 Extension ID**：`ncdepjagiakoakailnjebncjbnllaola`（商店页 `https://chromewebstore.google.com/detail/ncdepjagiakoakailnjebncjbnllaola`），已同步写入 `apps/host-desktop/src/main/vault-nm-server.ts` 的 `CHROMIUM_ALLOWED_EXTENSION_IDS` / `allowed_origins`（同时保留本地开发 ID `cglipaoenkclilegbcgbjfehmeknfjia`）。

## 5. Version History

- `0.1.0` (2027-01-02): Initial release supporting local desktop pairing, top-frame website autofill (username/password/TOTP), save prompt on submit, and strong password generation.
