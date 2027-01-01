import type { CompanionStatusDto, LocalInstallationDto } from '../../shared/ipc-contract.js';

export function hostVersion(installation: LocalInstallationDto | null) {
  if (!installation) return '读取中…';
  if (!installation.installed) return '未安装';
  return installation.hostVersion ? 'v' + installation.hostVersion : '版本待核对';
}

export function cliVersion(companion: CompanionStatusDto | null) {
  if (!companion) return '读取中…';
  const { cli, bundledVersion } = companion;
  if (!cli.installed) return cli.pointsToDevWorktree ? '开发目录' : '未安装';
  const version = cli.installedVersion ?? (cli.upToDate ? bundledVersion : null);
  return version ? 'v' + version : '版本待核对';
}

export function cliStatus(companion: CompanionStatusDto | null) {
  if (!companion) return '读取中';
  const { cli } = companion;
  if (cli.pointsToDevWorktree) return '待替换为独立包';
  if (!cli.installed) return '未安装';
  if (!cli.onPath) return '未加入 PATH';
  if (cli.upToDate) return '已就绪';
  return companion.sourceAvailable ? '可更新' : '已安装';
}

export const serviceStatus = {
  listening: ['监听中', 'success'],
  configuring: ['配置中', 'warn'],
  starting: ['启动中', 'warn'],
  stopping: ['停止中', 'warn'],
  needs_attention: ['需处理', 'danger'],
  uncertain: ['状态待确认', 'warn'],
  uninstalled: ['未安装', 'neutral'],
  stopped: ['已停止', 'neutral'],
} as const;
