import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  resolveWindowsSharedToolExecutables,
  windowsSharedDesktopToolLaunch,
} from '../packages/codex-adapter/dist/windows-shared-tools.js';

test('shared tool launch preserves local context without inheriting a stale desktop pipe or override', () => {
  const root = join(tmpdir(), 'shared-tools-context');
  const home = join(root, 'home');
  const tools = {
    nodeReplExecutable: join(root, 'node_repl.exe'),
    mcpNodeExecutable: join(root, 'node.exe'),
  };
  const input = {
    CODEX_CLI_PATH: 'legacy-wrapper',
    CODEX_APP_TOOLS_PIPE_PATH: 'another-runtime-pipe',
    CODEX_APP_SERVER_FORCE_CLI: '1',
    CODEX_APP_SERVER_WS_URL: 'ws://127.0.0.1:18794',
    CODEX_MCP_NODE_PATH: 'old-node',
    CODEX_DESKTOP_MCP_BINDINGS: 'previous-native-bindings',
    CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY: 'previous-workspace-key',
    BROWSER_USE_ACCESS_PIPE_PATH: 'previous-browser-pipe',
    BROWSER_USE_ACCESS_EXECUTOR_ID: 'previous-executor',
    BROWSER_USE_ACCESS_VERIFYING_IDENTITY: 'previous-browser-key',
    codex_app_tools_pipe_path: 'previous-lowercase-pipe',
    Browser_Use_Access_Verifying_Identity: 'previous-mixed-case-key',
    BROWSER_USE_SECURITY_MODE: 'preserve-policy',
    KEEP_LOCAL: 'preserve',
  };
  const launch = windowsSharedDesktopToolLaunch(tools, home, input);
  assert.equal(launch.environment.CODEX_APP_TOOLS_PIPE_PATH, undefined);
  assert.equal(launch.environment.CODEX_CLI_PATH, undefined);
  assert.equal(launch.environment.CODEX_APP_SERVER_FORCE_CLI, undefined);
  assert.equal(launch.environment.CODEX_APP_SERVER_WS_URL, undefined);
  for (const key of [
    'CODEX_DESKTOP_MCP_BINDINGS',
    'CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY',
    'BROWSER_USE_ACCESS_PIPE_PATH',
    'BROWSER_USE_ACCESS_EXECUTOR_ID',
    'BROWSER_USE_ACCESS_VERIFYING_IDENTITY',
    'codex_app_tools_pipe_path',
    'Browser_Use_Access_Verifying_Identity',
  ])
    assert.equal(launch.environment[key], undefined);
  assert.equal(launch.environment.BROWSER_USE_SECURITY_MODE, 'preserve-policy');
  assert.equal(launch.environment.KEEP_LOCAL, 'preserve');
  assert.equal(launch.environment.CODEX_MCP_NODE_PATH, tools.mcpNodeExecutable);
  assert.equal(launch.environment.CODEX_HOME, home);
  assert.equal(input.CODEX_APP_TOOLS_PIPE_PATH, 'another-runtime-pipe');
  assert.deepEqual(launch.args, [
    '--mcp-launch-cwd',
    'node_repl',
    tools.nodeReplExecutable,
    home,
    '--mcp-launch-cwd',
    'artifact_session',
    tools.nodeReplExecutable,
    home,
    '--plugin-mcp-launch-cwd',
    'unified-computer-use@openai-bundled',
    'cua_repl',
    home,
  ]);
  assert.deepEqual(windowsSharedDesktopToolLaunch({}, home, input).args, []);
  assert.throws(
    () => windowsSharedDesktopToolLaunch({ nodeReplExecutable: 'relative.exe' }, home, {}),
    /Absolute/,
  );
});

test('tool staging never selects stale helpers or a pair with one modified executable', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-hub-tool-resolution-'));
  const bin = join(root, 'package', 'bin');
  const localData = join(root, 'local');
  const staged = join(localData, 'OpenAI', 'Codex', 'runtimes', 'cua_node', 'aaaaaaaa', 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(staged, { recursive: true });
  const bundled = {
    nodeReplExecutable: join(bin, 'node_repl.exe'),
    mcpNodeExecutable: join(bin, 'node.exe'),
  };
  try {
    writeFileSync(bundled.nodeReplExecutable, 'repl-current', 'utf8');
    writeFileSync(bundled.mcpNodeExecutable, 'node-current', 'utf8');
    writeFileSync(join(staged, 'node_repl.exe'), 'repl-current', 'utf8');
    writeFileSync(join(staged, 'node.exe'), 'node-stale', 'utf8');
    assert.deepEqual(resolveWindowsSharedToolExecutables(bundled, localData), bundled);
    writeFileSync(join(staged, 'node.exe'), 'node-current', 'utf8');
    assert.deepEqual(resolveWindowsSharedToolExecutables(bundled, localData), {
      nodeReplExecutable: join(staged, 'node_repl.exe'),
      mcpNodeExecutable: join(staged, 'node.exe'),
    });
    writeFileSync(bundled.nodeReplExecutable, 'repl-upgraded', 'utf8');
    assert.deepEqual(resolveWindowsSharedToolExecutables(bundled, localData), bundled);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
