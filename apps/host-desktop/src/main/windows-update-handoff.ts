import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  readSwapLockOwner,
  writeAtomicPrivateFile,
  type ReleaseManifestAsset,
} from '@codex-manage/service-runtime';

export const HANDOFF_ERROR = 'windows-handoff-error.json';
const messages = {
  WIN_HANDOFF_TIMEOUT:
    '旧管理器或文件在两分钟内未释放。请从托盘完全退出管理器，待文件占用解除后重新检查更新。',
  WIN_HANDOFF_PROCESS: '未能核对旧管理器进程。请用原 Windows 账户重新启动管理器。',
  WIN_HANDOFF_DIRECTORY: '无法确认旧安装目录已释放。请检查目录访问权限和安全软件提示。',
  WIN_HANDOFF_INVALID: '安装交接记录已变化，已停止本轮安装。请重新检查更新。',
  WIN_HANDOFF_EXPIRED: '签名清单已过期。请重新检查更新。',
  WIN_HANDOFF_INTEGRITY: '缓存安装包发生变化，已拒绝运行。请重新检查并下载。',
  WIN_HANDOFF_SIGNATURE: '安装包签名复验失败，已拒绝运行。请核对签名或从正式发布页重新下载。',
  WIN_HANDOFF_VERIFY_TIMEOUT: '安装包签名复验超时。请检查网络后重新检查更新。',
  WIN_HANDOFF_START_FAILED: '安装器未能启动。请检查安全软件提示后重新检查更新。',
  WIN_SETUP_EXIT_FAILED: '安装器异常退出。请查看 Squirrel 安装日志，确认安装器退出后重新检查更新。',
  WIN_SETUP_UNKNOWN:
    '安装器已启动，安装结果尚未确认。请先检查安装窗口和管理器版本，勿重复运行安装包。',
};

export function handoffFailure(updatesDir: string, transactionId: string) {
  try {
    const path = join(updatesDir, HANDOFF_ERROR);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024) return;
    const receipt = JSON.parse(readFileSync(path, 'utf8'));
    if (
      receipt.transactionId !== transactionId ||
      typeof receipt.code !== 'string' ||
      !Object.hasOwn(messages, receipt.code)
    )
      return;
    const code = receipt.code as keyof typeof messages;
    return { reasonCode: code, message: messages[code] + '（' + code + '）' };
  } catch {
    return;
  }
}

function failed(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}
function digest(file: string) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

interface HandoffOptions {
  helper: string;
  updatesDir: string;
  lockPath: string;
  lockToken: string;
  transactionId: string;
  asset: ReleaseManifestAsset;
  expiresMs: number;
  verifyHelper: (path: string) => Promise<void>;
  checkPolicy: () => void;
}

// The old manager never starts Setup. A single live owner remains in the
// existing swap lock throughout the transfer. EOF without GO cancels the child.
export async function handoffWindowsUpdate(options: HandoffOptions, timeoutMs = 15000) {
  const { helper, updatesDir, lockPath, lockToken, transactionId, asset, expiresMs } = options;
  const cache = join(updatesDir, 'cache');
  const detached = join(cache, 'win-handoff-' + transactionId + '.exe');
  const error = () =>
    failed(
      'WIN_HANDOFF_FAILED',
      '更新助手未确认接管，管理器不会退出。请检查安全软件并重新检查更新，已验证的安装包可以复用。',
    );
  if (
    !asset.signatureIdentity ||
    !Number.isFinite(expiresMs) ||
    !lstatSync(helper).isFile() ||
    !lstatSync(cache).isDirectory() ||
    dirname(realpathSync(cache)) !== realpathSync(updatesDir)
  )
    throw error();
  const expected = digest(helper);
  copyFileSync(helper, detached, constants.COPYFILE_EXCL);
  try {
    try {
      await options.verifyHelper(detached);
    } catch {
      throw failed(
        'WIN_HANDOFF_HELPER_SIGNATURE',
        '独立更新助手签名核验失败，未启动安装器。请从受信发布页获取安装包。',
      );
    }
    if (!lstatSync(detached).isFile() || digest(detached) !== expected) throw error();
    const owner = readSwapLockOwner(lockPath);
    if (
      !owner ||
      owner.pid !== process.pid ||
      owner.lockToken !== lockToken ||
      owner.transactionId !== transactionId ||
      owner.assetFilename !== asset.filename
    )
      throw error();
    options.checkPolicy();
    rmSync(join(updatesDir, HANDOFF_ERROR), { force: true });
    await new Promise<void>((accept, reject) => {
      const child = spawn(detached, ['update-handoff'], {
        cwd: updatesDir,
        detached: true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let done = false;
      let committing = false;
      const finish = (cause?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout.destroy();
        child.stdin.destroy();
        child.unref();
        if (cause) reject(cause);
        else accept();
      };
      const abort = () => finish(error());
      const timer = setTimeout(abort, timeoutMs);
      child.once('error', abort);
      child.once('exit', abort);
      child.stdin.on('error', abort);
      child.stdout.on('error', abort);
      child.stdout.once('end', () => {
        if (!committing) abort();
      });
      let response = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (part: string) => {
        if (done || committing) return;
        response += part;
        if (response.length > 128) return abort();
        if (!response.includes('\n')) return;
        const current = readSwapLockOwner(lockPath);
        if (
          response !== 'READY ' + transactionId + '\n' ||
          current?.pid !== child.pid ||
          current?.lockToken !== lockToken ||
          current.transactionId !== transactionId
        )
          return abort();
        try {
          options.checkPolicy();
          committing = true;
          child.stdin.end('GO\n', () => finish());
        } catch (e) {
          finish(e instanceof Error ? e : error());
        }
      });
      child.once('spawn', () => {
        if (done || !child.pid) return abort();
        try {
          const current = readSwapLockOwner(lockPath);
          if (
            !current ||
            current.lockToken !== lockToken ||
            current.pid !== process.pid ||
            current.transactionId !== transactionId
          )
            return abort();
          // Keep phase init so existing interrupted-init recovery is still applicable after a crash.
          writeAtomicPrivateFile(
            lockPath,
            JSON.stringify({ ...owner, pid: child.pid }, null, 2) + '\n',
          );
          child.stdin.write(
            JSON.stringify({
              parentPid: process.pid,
              transactionId,
              lockToken,
              filename: asset.filename,
              size: asset.sizeBytes,
              sha256: asset.sha256,
              publisher: asset.signatureIdentity,
              expiresMs,
            }) + '\n',
          );
        } catch {
          abort();
        }
      });
    });
  } catch (cause) {
    try {
      rmSync(detached, { force: true });
    } catch {
      /* A terminating helper may hold it until cache GC. */
    }
    throw cause;
  }
}
