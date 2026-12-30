import type { LocalInstallationDto } from './ipc-contract.js';

export function hostInstallationReady(installation: LocalInstallationDto): boolean {
  return Boolean(
    installation.installed &&
    installation.running &&
    installation.hostId &&
    installation.localAdminAvailable,
  );
}

// Only carry a machine-readable failure into the prompt. Never forward stderr,
// local paths, diagnostics, device names or free-form IPC errors to an Agent.
export function hostInstallErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const code = message.match(/(?:^|（|: )([A-Z][A-Z0-9_]{2,80})）?$/)?.[1];
  return code &&
    /^(?:(?:(?:UNSAFE|SHARED|UNPROTECTED)_)?(?:HOST|WINDOWS|BRIDGE|MANAGED|LIFECYCLE|UPGRADE)_|E(?:ACCES|PERM|BUSY|NOENT|NOSPC|TIMEDOUT)$)/.test(
      code,
    )
    ? code
    : 'HOST_INSTALL_FAILED';
}

export function hostInstallRecovery(platform: string, version: string | undefined, error: unknown) {
  const windows = platform === 'win32';
  const code = hostInstallErrorCode(error);
  const release = version && /^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(version) ? ' v' + version : '';
  const detail =
    code === 'HOST_PROGRAM_NOT_CONFIRMED'
      ? '还未确认本机 Host 已启动，请先刷新状态。'
      : code === 'WINDOWS_SCRIPT_EXECUTION_BLOCKED'
        ? 'Windows 拦截了 Host 安装脚本。请让 Agent 核对执行策略。若由组织统一管理，请联系管理员。'
        : code === 'HOST_REGISTRATION_CONFLICT' || code === 'HOST_ID_UNCONFIRMED'
          ? '现有 Host 身份或服务配置不一致，请保留原数据。'
          : code === 'HOST_UPGRADE_LOCK_EXISTS' || code === 'HOST_UPGRADE_RECONCILE_REQUIRED'
            ? '上次本机 Host 升级事务未收尾，请核对原升级锁与运行状态后再同步，勿手动删锁或覆盖数据。'
            : code === 'ENOSPC'
              ? '磁盘可用空间不足，请释放空间后重试。'
              : '可点击“重试安装 Host”让管理器再次自动安装。';
  const prompt = [
    `请帮我在这台 ${windows ? 'Windows' : 'macOS'} 电脑上修复 Agent Hub Host 桌面管理器${release} 的本机 Host 安装。错误码为 ${code}。`,
    '先核对管理器的本机服务诊断、原安装记录和当前进程，确认上次安装是否已经完成。若已就绪，直接验证，不要重复安装。',
    windows
      ? '请检查随包运行程序完整性、PowerShell 各作用域的执行策略、用户目录权限、windows-host-v1 的 current.json 和“CodexManage Host Agent”计划任务。不要更改用户或系统的执行策略，不要绕过组策略。'
      : '请检查随包运行程序的完整性、Node、用户目录权限和 LaunchAgent 注册情况。',
    '请修复可恢复的问题，优先通过管理器的“重试安装 Host”完成安装。保留原 Host ID、证书、密钥、配置和设备授权，不清空数据、不关闭安全防护，不输出凭据。需要我操作时说明具体步骤。',
    '最后刷新管理器，核对本机 Host 身份、管理接口、监听和登录自启状态，说明修复结果或仍然受阻的步骤。',
  ].join('\n');
  return { code, detail, prompt };
}
