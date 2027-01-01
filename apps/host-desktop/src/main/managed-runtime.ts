import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HostLifecycleOperationReceipt } from '@codex-manage/protocol';
import { managedProgramDigest, resolveNodeBinaryForHost } from '@codex-manage/service-runtime';
import { extractTarGzBufferSafe } from './tar-extract.js';

type ManagedAction =
  | { action: 'sync' }
  | { action: 'install'; loginAutostartPreference: boolean; hostName?: string }
  | { action: 'set-lifecycle'; desiredListening: boolean; loginAutostartPreference: boolean }
  | { action: 'uninstall'; purgeState: boolean };

export async function stageManagerProgram(source: string, version: string, root: string) {
  const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  const archive = join(source, 'host-runtime.tar.gz');
  const bytes = await readFile(archive);
  if (
    manifest.schemaVersion !== 2 ||
    manifest.managerVersion !== version ||
    manifest.platform !== process.platform ||
    manifest.entry !== 'apps/host-agent/dist/runtime-entry.js' ||
    manifest.archive !== 'host-runtime.tar.gz' ||
    manifest.sizeBytes !== bytes.length ||
    !/^[0-9a-f]{64}$/.test(manifest.programSha256) ||
    (process.platform === 'win32' && !/^[0-9a-f]{64}$/.test(manifest.windowsRuntimeSha256)) ||
    createHash('sha256').update(bytes).digest('hex') !== manifest.sha256
  ) {
    throw new Error('Host Manager 与内置运行包的版本或摘要不匹配');
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await realpath(root);
  const program = join(directory, manifest.programSha256);
  if (!existsSync(program)) {
    const tmp = await mkdtemp(join(directory, '.stage-'));
    try {
      await extractTarGzBufferSafe(bytes, tmp);
      if ((await managedProgramDigest(tmp)) !== manifest.programSha256)
        throw new Error('Host 解包校验失败');
      await rename(tmp, program);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  } else if ((await managedProgramDigest(program)) !== manifest.programSha256) {
    throw new Error('本机 Host 程序文件与安装包不一致，请检查程序目录');
  }
  return { program, windowsRuntimeSha256: manifest.windowsRuntimeSha256 as string | undefined };
}

const windowsStages = {
  verify: '正在校验 Host 运行包',
  publish: '正在写入并核对 Host 文件，磁盘较慢时可能需要数分钟',
  reconcile: '正在核对上一次 Host 同步的记录',
  prepare: '正在核对文件权限、启动器签名和计划任务',
  apply: '正在复核 Host 切换条件',
  switch: '正在切换 Host 服务，请勿重复安装',
  health: '正在确认新 Host 进程和本机连接',
  confirm: '正在确认 Host 版本和服务状态',
};

export function windowsSyncProgress(line: string) {
  if (!line.startsWith('AH_SYNC:')) return;
  const stage = line.slice(8);
  return Object.hasOwn(windowsStages, stage)
    ? windowsStages[stage as keyof typeof windowsStages]
    : undefined;
}

export async function runManagedProgram(
  source: string,
  version: string,
  stateDir: string,
  nodePath: string | null,
  action: ManagedAction,
  onReopenCodex: () => void,
  onProgress?: (message: string) => void,
) {
  const reporting =
    process.platform === 'win32' &&
    (action.action === 'sync' || action.action === 'install') &&
    onProgress;
  if (reporting) reporting('正在解包并核对管理器附带的 Host 程序');
  const { program, windowsRuntimeSha256 } = await stageManagerProgram(
    source,
    version,
    join(homedir(), '.local/share/agent-hub/manager-runtimes'),
  );
  const node =
    process.platform === 'win32'
      ? join(program, 'bin/node.exe')
      : resolveNodeBinaryForHost(nodePath ?? undefined);
  return new Promise<HostLifecycleOperationReceipt | undefined>((resolve, reject) => {
    const child = execFile(
      node,
      [join(program, 'scripts/desktop-manager-sync.mjs')],
      {
        cwd: program,
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
      },
      (error, stdout) => {
        let result;
        try {
          result = JSON.parse(stdout.trim());
        } catch {
          reject(new Error('Host 程序同步未返回有效回执，请核对本机服务'));
          return;
        }
        if (error || !result.ok) {
          const code =
            typeof result.code === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(result.code)
              ? result.code
              : 'HOST_MANAGER_SYNC_FAILED';
          const script =
            typeof result.script === 'string' &&
            /^(windows-host-bootstrap-dirs|windows-host-regular-route|windows-host-regular-upgrade-task|windows-host-task|private-state)$/.test(
              result.script,
            )
              ? result.script + '.ps1'
              : '';
          const status = Number.isInteger(result.status) ? '退出码 ' + result.status : '';
          const details = [script, status].filter(Boolean).join('，');
          reject(
            new Error('Host 程序同步未完成' + (details ? '，' + details : '') + '（' + code + '）'),
          );
          return;
        }
        if (action.action === 'install' && result.receipt?.state !== 'confirmed') {
          reject(new Error('本机 Host 启动尚未确认（HOST_PROGRAM_NOT_CONFIRMED）'));
          return;
        }
        if (result.reopenCodex) onReopenCodex();
        resolve(result.receipt);
      },
    );
    if (reporting && child.stderr) {
      const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      lines.on('line', (line) => {
        const message = windowsSyncProgress(line);
        if (message) reporting(message);
      });
    }
    child.stdin?.on('error', () => reject(new Error('无法提交 Host 程序同步请求')));
    child.stdin?.end(JSON.stringify({ ...action, stateDir, windowsRuntimeSha256 }));
  });
}
