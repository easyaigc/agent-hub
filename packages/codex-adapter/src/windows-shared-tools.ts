import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface WindowsSharedToolExecutables {
  nodeReplExecutable?: string;
  mcpNodeExecutable?: string;
}

function regularPath(path: string): boolean {
  if (!isAbsolute(path) || !existsSync(path) || !lstatSync(path).isFile()) return false;
  for (let current = path; ; current = dirname(current)) {
    if (lstatSync(current).isSymbolicLink()) return false;
    if (dirname(current) === current) return true;
  }
}

function digest(path: string): string {
  const before = lstatSync(path, { bigint: true });
  const fd = openSync(path, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    let bytes = 0n;
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      hash.update(chunk.subarray(0, count));
      bytes += BigInt(count);
    }
    const after = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true });
    if (
      bytes !== before.size ||
      [after, current].some(
        (value) =>
          value.dev !== before.dev ||
          value.ino !== before.ino ||
          value.size !== before.size ||
          value.mtimeNs !== before.mtimeNs ||
          value.ctimeNs !== before.ctimeNs,
      )
    )
      throw new Error('Windows shared desktop tool changed during inspection');
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** Only the bounded official staging directory, and only exact package bytes. */
export function resolveWindowsSharedToolExecutables(
  bundled: WindowsSharedToolExecutables,
  localData = process.env.LOCALAPPDATA,
): WindowsSharedToolExecutables {
  const { nodeReplExecutable, mcpNodeExecutable } = bundled;
  if (!nodeReplExecutable || !mcpNodeExecutable || !localData) return bundled;
  if (!isAbsolute(localData)) throw new Error('Absolute local data directory required');
  if (!regularPath(nodeReplExecutable) || !regularPath(mcpNodeExecutable))
    throw new Error('Windows shared desktop tool executable rejected');
  const root = join(localData, 'OpenAI', 'Codex', 'runtimes', 'cua_node');
  if (!existsSync(root)) return bundled;
  const entries = readdirSync(root, { withFileTypes: true });
  if (entries.length > 128) throw new Error('Windows shared desktop tool discovery limit');
  const nodeHash = digest(mcpNodeExecutable);
  const replHash = digest(nodeReplExecutable);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^[a-f0-9]{8,64}$/i.test(entry.name)) continue;
    const bin = join(root, entry.name, 'bin');
    const node = join(bin, 'node.exe');
    const repl = join(bin, 'node_repl.exe');
    if (
      regularPath(node) &&
      regularPath(repl) &&
      digest(node) === nodeHash &&
      digest(repl) === replHash
    )
      return { nodeReplExecutable: resolve(repl), mcpNodeExecutable: resolve(node) };
  }
  return bundled;
}

/** Deterministic local launch context, never another desktop's random tool pipe. */
export function windowsSharedDesktopToolLaunch(
  tools: WindowsSharedToolExecutables,
  codexHome: string,
  environment: NodeJS.ProcessEnv,
): { args: string[]; environment: NodeJS.ProcessEnv } {
  if (!isAbsolute(codexHome)) throw new Error('Absolute Codex home required');
  const child = { ...environment };
  const desktopEnvironment = new Set([
    'CODEX_CLI_PATH',
    'CODEX_APP_SERVER_FORCE_CLI',
    'CODEX_APP_SERVER_WS_URL',
    'CODEX_APP_TOOLS_PIPE_PATH',
    'CODEX_DESKTOP_MCP_BINDINGS',
    'CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY',
    'BROWSER_USE_ACCESS_PIPE_PATH',
    'BROWSER_USE_ACCESS_EXECUTOR_ID',
    'BROWSER_USE_ACCESS_VERIFYING_IDENTITY',
    'CODEX_MCP_NODE_PATH',
  ]);
  // Windows environment keys are case-insensitive. None of these values may
  // bind a new executor to the previous desktop instance or its signing key.
  for (const key of Object.keys(child))
    if (desktopEnvironment.has(key.toUpperCase())) delete child[key];
  child.CODEX_HOME = codexHome;
  const args: string[] = [];
  if (tools.nodeReplExecutable) {
    if (!isAbsolute(tools.nodeReplExecutable)) throw new Error('Absolute Node REPL path required');
    for (const server of ['node_repl', 'artifact_session'])
      args.push('--mcp-launch-cwd', server, tools.nodeReplExecutable, codexHome);
  }
  if (tools.mcpNodeExecutable) {
    if (!isAbsolute(tools.mcpNodeExecutable)) throw new Error('Absolute MCP Node path required');
    child.CODEX_MCP_NODE_PATH = tools.mcpNodeExecutable;
    args.push(
      '--plugin-mcp-launch-cwd',
      'unified-computer-use@openai-bundled',
      'cua_repl',
      codexHome,
    );
  }
  return { args, environment: child };
}
