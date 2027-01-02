import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { sendVaultCliRequest } from './vault-cli-client.js';

export interface CliToolContext {
  configDir?: string | undefined;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  writeRawStdout: (chunk: Buffer) => void;
  writeRawStderr: (chunk: Buffer) => void;
  delegateTopLevel: (argv: string[]) => Promise<number>;
  printBoundedJson: (payload: unknown) => void;
}

export interface CliToolRegistration {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly name: string;
  readonly description: string;
  readonly subcommands: readonly string[];
  readonly usage: string;
  run: (argv: string[], ctx: CliToolContext) => Promise<number>;
}

const VAULT_USAGE = [
  'Agent Hub 密码箱 CLI（agent-hub tools vault）',
  '',
  '安全原则：主密钥与库内明文密码永不离开桌面端主进程；禁止在命令行参数中传递明文密码。',
  '锁定目录：默认开启锁定时元数据查询（allowLockedMetadataList），未解锁也可通过 list/get 查询可见平台与账号摘要（永不含密码、2FA 密钥或备注）。',
  '',
  '子命令：',
  '  agent-hub tools vault status',
  '  agent-hub tools vault list [--query <q>] [--url <url>]... [--app <id|name>] [--username <u>] [--category web|app|secret] [--tag <t>]... [--favorite] [--has-totp] [--limit 50] [--offset 0] [--wait-unlock]',
  '  agent-hub tools vault get --id <itemId> [--wait-unlock]',
  '  agent-hub tools vault audit [--limit 20] [--wait-unlock]',
  '  agent-hub tools vault create --title <t> --username <u> [--category web|app|secret] [--url <u1>]... [--url-match origin|base-domain|host|starts-with|exact|never] [--app-id <id> --app-name <n> --app-platform darwin|win32] [--tag <t>]... [--agent-access inherit|ask|deny] (--generate [--length 20] [--no-upper] [--no-lower] [--no-digits] [--no-symbols] | --password-stdin | --password-file <path> | --password-env <VAR>) [--totp-stdin | --totp-file <path> | --totp-env <VAR>] [--notes-stdin | --notes-file <path>] [--raw-no-trim] [--operation-id <uuid>] [--wait-unlock]',
  '  agent-hub tools vault update --id <itemId> [--title <t>] [--username <u>] [--category web|app|secret] [--url <u1>]... [--url-match <mode>] [--clear-urls] [--app-id <id> ...] [--clear-apps] [--tag <t>]... [--agent-access inherit|ask|deny] [--generate | --password-stdin | --password-file <path> | --password-env <VAR>] [--totp-stdin | --totp-file <path> | --totp-env <VAR> | --clear-totp] [--notes-stdin | --notes-file <path> | --clear-notes] [--raw-no-trim] [--operation-id <uuid>] [--wait-unlock]',
  '  agent-hub tools vault delete --id <itemId> [--operation-id <uuid>] [--wait-unlock]',
  '  agent-hub tools vault fill-web --item <itemId> [--cdp-url <http://127.0.0.1:PORT|ws://127.0.0.1:...>] [--user-data-dir <dir>] [--tab-id <targetId>] [--tab-url <substr>] [--fields auto|username,password,totp] [--username-selector <css>] [--password-selector <css>] [--totp-selector <css>] [--allow-recommended-domain] [--submit] [--submit-selector <css>] [--wait-unlock] [--timeout-ms 15000]',
  '  agent-hub tools vault type --item <itemId> [--mode sequence|username-only|password-only|totp-only] [--expected-app <bundleId|exe>] [--wait-unlock]',
  '  agent-hub tools vault run (--env KEY=ahvault://<itemId>/<field>)... [--env-file <path>] [--wait-unlock] [--timeout-ms 120000] -- <cmd> [args...]',
  '  agent-hub tools vault pipe --item <itemId> [--field password|totp|username|notes] [--wait-unlock] [--timeout-ms 120000] -- <cmd> [args...]',
].join('\n');

const TRANSFER_TOOL_USAGE = [
  'Agent Hub 文件互传工具（agent-hub tools transfer，与顶层 agent-hub transfer 完全等价）',
  '',
  '用法：',
  '  agent-hub tools transfer send --peer <name|alias|hostId> --file <path> [--operation-id <uuid>] [--media-type <mime>]',
  '  agent-hub tools transfer status --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub tools transfer resume --peer <name|alias|hostId> --operation-id <uuid>',
].join('\n');

function assertNoPlaintextSecretArgs(argv: readonly string[]): void {
  for (const raw of argv) {
    if (
      raw === '--password' ||
      raw.startsWith('--password=') ||
      raw === '--totp-secret' ||
      raw.startsWith('--totp-secret=')
    ) {
      throw Object.assign(
        new Error(
          '安全策略禁止通过命令行参数传递明文密码或 2FA 密钥（防止进入上下文与 Shell 历史）；请改用 --generate、--password-stdin、--password-file 或 --password-env',
        ),
        { code: 'PLAINTEXT_SECRET_ARG_FORBIDDEN' },
      );
    }
  }
}

function readProtectedSecretFile(filePath: string, rawNoTrim: boolean): string {
  if (!existsSync(filePath)) {
    throw Object.assign(new Error('指定的秘密输入文件不存在'), { code: 'SECRET_FILE_NOT_FOUND' });
  }
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw Object.assign(new Error('秘密输入路径必须为普通文件，禁止符号链接'), {
      code: 'SECRET_FILE_INVALID',
    });
  }
  if (process.platform !== 'win32') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    if ((uid >= 0 && st.uid !== uid) || (st.mode & 0o077) !== 0) {
      throw Object.assign(new Error('秘密输入文件权限必须为当前用户私有 (0600)'), {
        code: 'SECRET_FILE_PERMISSION_INVALID',
      });
    }
  }
  const content = readFileSync(filePath, 'utf8');
  return rawNoTrim ? content : content.replace(/\r?\n$/, '');
}

function readSecretFromStdin(rawNoTrim: boolean): string {
  const content = readFileSync(0, 'utf8');
  return rawNoTrim ? content : content.replace(/\r?\n$/, '');
}

function readSecretFromEnv(varName: string): string {
  const name = varName.trim();
  if (!name || !(name in process.env)) {
    throw Object.assign(new Error(`指定的环境变量未设置: ${name}`), {
      code: 'SECRET_ENV_NOT_FOUND',
    });
  }
  return process.env[name] ?? '';
}

function parseEnvFileForRun(filePath: string): {
  envRefs: Record<string, string>;
  nonSecretEnv: Record<string, string>;
} {
  if (!existsSync(filePath)) {
    throw Object.assign(new Error('指定的 --env-file 不存在'), { code: 'INVALID_ARGUMENT' });
  }
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw Object.assign(new Error('--env-file 必须为普通文件'), { code: 'INVALID_ARGUMENT' });
  }
  const raw = readFileSync(filePath, 'utf8');
  const envRefs: Record<string, string> = {};
  const nonSecretEnv: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val.startsWith('ahvault://')) {
      envRefs[key] = val;
    } else {
      nonSecretEnv[key] = val;
    }
  }
  return { envRefs, nonSecretEnv };
}

function splitAtDoubleDash(argv: readonly string[]): {
  ownArgs: string[];
  commandArgs: string[];
  hasSeparator: boolean;
} {
  const idx = argv.indexOf('--');
  if (idx === -1) {
    return { ownArgs: [...argv], commandArgs: [], hasSeparator: false };
  }
  return {
    ownArgs: argv.slice(0, idx),
    commandArgs: argv.slice(idx + 1),
    hasSeparator: true,
  };
}

function collectCallerEnvSnapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string') continue;
    if (Buffer.byteLength(v, 'utf8') > 4096) continue;
    out[k] = v;
  }
  return out;
}

async function runVaultTool(argv: string[], ctx: CliToolContext): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    ctx.stdout(VAULT_USAGE);
    return 0;
  }

  const sub = argv[0]!;
  const rest = argv.slice(1);

  if (sub === 'run' || sub === 'pipe') {
    const { ownArgs, commandArgs, hasSeparator } = splitAtDoubleDash(rest);
    if (ownArgs.includes('--help') || ownArgs.includes('-h')) {
      ctx.stdout(VAULT_USAGE);
      return 0;
    }
    assertNoPlaintextSecretArgs(ownArgs);

    const { values } = parseArgs({
      args: ownArgs,
      allowPositionals: false,
      strict: true,
      options: {
        'config-dir': { type: 'string' },
        env: { type: 'string', multiple: true },
        'env-file': { type: 'string' },
        item: { type: 'string' },
        field: { type: 'string' },
        'wait-unlock': { type: 'boolean', default: false },
        'timeout-ms': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });

    if (values.help) {
      ctx.stdout(VAULT_USAGE);
      return 0;
    }
    if (!hasSeparator || commandArgs.length === 0) {
      throw Object.assign(
        new Error(`agent-hub tools vault ${sub} 必须使用 -- <cmd> [args...] 指定目标命令`),
        { code: 'COMMAND_REQUIRED' },
      );
    }

    const command = commandArgs[0]!;
    const cmdArgs = commandArgs.slice(1);
    const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : 120_000;
    const effectiveConfigDir = values['config-dir'] ?? ctx.configDir;
    const ipcTimeoutMs = Math.max(timeoutMs + 75_000, 120_000);

    const envRefs: Record<string, string> = {};
    const explicitNonSecretEnv: Record<string, string> = {};
    if (sub === 'run') {
      if (values['env-file']) {
        const parsedFile = parseEnvFileForRun(values['env-file']);
        Object.assign(envRefs, parsedFile.envRefs);
        Object.assign(explicitNonSecretEnv, parsedFile.nonSecretEnv);
      }
      for (const spec of values.env ?? []) {
        const eq = spec.indexOf('=');
        if (eq <= 0) {
          throw Object.assign(new Error('--env 参数格式必须为 KEY=ahvault://<itemId>/<field>'), {
            code: 'INVALID_ARGUMENT',
          });
        }
        const k = spec.slice(0, eq).trim();
        const v = spec.slice(eq + 1).trim();
        if (v.startsWith('ahvault://')) envRefs[k] = v;
        else explicitNonSecretEnv[k] = v;
      }
    }

    const reqPayload: Record<string, unknown> =
      sub === 'run'
        ? {
            action: 'run',
            command,
            args: cmdArgs,
            cwd: process.cwd(),
            envRefs,
            explicitNonSecretEnv,
            callerEnv: collectCallerEnvSnapshot(),
            waitUnlock: values['wait-unlock'],
            timeoutMs,
          }
        : {
            action: 'pipe',
            itemId: values.item ?? '',
            field: values.field ?? 'password',
            command,
            args: cmdArgs,
            cwd: process.cwd(),
            callerEnv: collectCallerEnvSnapshot(),
            waitUnlock: values['wait-unlock'],
            timeoutMs,
          };

    if (sub === 'pipe' && !values.item) {
      throw Object.assign(new Error('--item <itemId> is required for pipe'), {
        code: 'INVALID_ARGUMENT',
      });
    }

    const res = await sendVaultCliRequest(reqPayload, {
      configDir: effectiveConfigDir,
      timeoutMs: ipcTimeoutMs,
      onStreamChunk: (stream, chunk) => {
        if (stream === 'stderr') ctx.writeRawStderr(chunk);
        else ctx.writeRawStdout(chunk);
      },
    });

    if (res.type === 'result' && res.ok === false) {
      ctx.stderr(
        JSON.stringify({
          status: 'failed',
          error: res.errorCode ?? 'VAULT_CLI_ERROR',
          message: res.message ?? '执行失败',
        }),
      );
      return 1;
    }

    if (res.errorCode) {
      ctx.stderr(
        JSON.stringify({
          status: 'failed',
          error: res.errorCode,
          message: res.message ?? '子进程执行异常',
        }),
      );
    }
    const exitCode = typeof res.exitCode === 'number' ? res.exitCode : res.ok ? 0 : 1;
    return exitCode;
  }

  // Reject plaintext secret CLI arguments BEFORE parseArgs so error code is deterministic
  assertNoPlaintextSecretArgs(rest);

  const { values } = parseArgs({
    args: rest,
    allowPositionals: false,
    strict: true,
    options: {
      'config-dir': { type: 'string' },
      id: { type: 'string' },
      item: { type: 'string' },
      query: { type: 'string' },
      url: { type: 'string', multiple: true },
      'url-match': { type: 'string' },
      app: { type: 'string' },
      'app-id': { type: 'string' },
      'app-name': { type: 'string' },
      'app-platform': { type: 'string' },
      'window-title': { type: 'string' },
      category: { type: 'string' },
      tag: { type: 'string', multiple: true },
      favorite: { type: 'boolean', default: false },
      'has-totp': { type: 'boolean', default: false },
      title: { type: 'string' },
      username: { type: 'string' },
      'agent-access': { type: 'string' },
      generate: { type: 'boolean', default: false },
      length: { type: 'string' },
      'no-upper': { type: 'boolean', default: false },
      'no-lower': { type: 'boolean', default: false },
      'no-digits': { type: 'boolean', default: false },
      'no-symbols': { type: 'boolean', default: false },
      'include-ambiguous': { type: 'boolean', default: false },
      'password-stdin': { type: 'boolean', default: false },
      'password-file': { type: 'string' },
      'password-env': { type: 'string' },
      'totp-stdin': { type: 'boolean', default: false },
      'totp-file': { type: 'string' },
      'totp-env': { type: 'string' },
      'notes-stdin': { type: 'boolean', default: false },
      'notes-file': { type: 'string' },
      'raw-no-trim': { type: 'boolean', default: false },
      'clear-urls': { type: 'boolean', default: false },
      'clear-apps': { type: 'boolean', default: false },
      'clear-totp': { type: 'boolean', default: false },
      'clear-notes': { type: 'boolean', default: false },
      'operation-id': { type: 'string' },
      'cdp-url': { type: 'string' },
      'user-data-dir': { type: 'string' },
      'tab-id': { type: 'string' },
      'tab-url': { type: 'string' },
      fields: { type: 'string' },
      'username-selector': { type: 'string' },
      'password-selector': { type: 'string' },
      'totp-selector': { type: 'string' },
      'submit-selector': { type: 'string' },
      'allow-recommended-domain': { type: 'boolean', default: false },
      submit: { type: 'boolean', default: false },
      mode: { type: 'string' },
      'expected-app': { type: 'string' },
      limit: { type: 'string' },
      offset: { type: 'string' },
      'wait-unlock': { type: 'boolean', default: false },
      'timeout-ms': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    ctx.stdout(VAULT_USAGE);
    return 0;
  }

  const effectiveConfigDir = values['config-dir'] ?? ctx.configDir;
  const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : 15_000;
  // Interactive approval / unlock wait budget must exceed local dialog interaction time
  const ipcTimeoutMs = Math.max(timeoutMs + 75_000, 90_000);

  if (sub === 'status') {
    const res = await sendVaultCliRequest(
      { action: 'status' },
      { configDir: effectiveConfigDir, timeoutMs: 10_000 },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  if (sub === 'list') {
    const urls = values.url && values.url.length > 0 ? values.url : undefined;
    const firstUrl = urls?.[0];
    const tags = values.tag && values.tag.length > 0 ? values.tag : undefined;
    const firstTag = tags?.[0];
    const res = await sendVaultCliRequest(
      {
        action: 'list',
        ...(values.query ? { query: values.query } : {}),
        ...(firstUrl ? { url: firstUrl } : {}),
        ...(urls ? { urls } : {}),
        ...(values.app ? { app: values.app } : {}),
        ...(values.username ? { username: values.username } : {}),
        ...(values.category ? { category: values.category } : {}),
        ...(firstTag ? { tag: firstTag } : {}),
        ...(tags ? { tags } : {}),
        ...(values.favorite ? { favorite: true } : {}),
        ...(values['has-totp'] ? { hasTotp: true } : {}),
        ...(values.limit ? { limit: Number(values.limit) } : {}),
        ...(values.offset ? { offset: Number(values.offset) } : {}),
        waitUnlock: values['wait-unlock'],
        timeoutMs,
      },
      { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  if (sub === 'get') {
    const id = values.id ?? values.item;
    if (!id) {
      throw Object.assign(new Error('--id <itemId> is required'), { code: 'INVALID_ARGUMENT' });
    }
    const res = await sendVaultCliRequest(
      { action: 'get', id, waitUnlock: values['wait-unlock'], timeoutMs },
      { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  if (sub === 'audit') {
    const res = await sendVaultCliRequest(
      {
        action: 'audit',
        ...(values.limit ? { limit: Number(values.limit) } : {}),
        waitUnlock: values['wait-unlock'],
        timeoutMs,
      },
      { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  if (sub === 'create' || sub === 'update') {
    const stdinCount = [
      values['password-stdin'],
      values['totp-stdin'],
      values['notes-stdin'],
    ].filter(Boolean).length;
    if (stdinCount > 1) {
      throw Object.assign(
        new Error('--password-stdin、--totp-stdin 与 --notes-stdin 不能同时使用同一个标准输入流'),
        { code: 'AMBIGUOUS_STDIN_INPUT' },
      );
    }

    const pwdSources = [
      values.generate,
      values['password-stdin'],
      values['password-file'] !== undefined,
      values['password-env'] !== undefined,
    ].filter(Boolean).length;
    if (pwdSources > 1) {
      throw Object.assign(
        new Error('--generate、--password-stdin、--password-file、--password-env 必须互斥'),
        { code: 'AMBIGUOUS_SECRET_INPUT' },
      );
    }

    const totpSources = [
      values['totp-stdin'],
      values['totp-file'] !== undefined,
      values['totp-env'] !== undefined,
      values['clear-totp'],
    ].filter(Boolean).length;
    if (totpSources > 1) {
      throw Object.assign(
        new Error('--totp-stdin、--totp-file、--totp-env 与 --clear-totp 必须互斥'),
        { code: 'AMBIGUOUS_SECRET_INPUT' },
      );
    }

    const notesSources = [
      values['notes-stdin'],
      values['notes-file'] !== undefined,
      values['clear-notes'],
    ].filter(Boolean).length;
    if (notesSources > 1) {
      throw Object.assign(new Error('--notes-stdin、--notes-file 与 --clear-notes 必须互斥'), {
        code: 'AMBIGUOUS_SECRET_INPUT',
      });
    }

    let password: string | undefined;
    let generate: Record<string, unknown> | undefined;
    if (values.generate) {
      generate = {
        ...(values.length ? { length: Number(values.length) } : {}),
        ...(values['no-upper'] ? { uppercase: false } : {}),
        ...(values['no-lower'] ? { lowercase: false } : {}),
        ...(values['no-digits'] ? { digits: false } : {}),
        ...(values['no-symbols'] ? { symbols: false } : {}),
        ...(values['include-ambiguous'] ? { excludeAmbiguous: false } : {}),
      };
    } else if (values['password-stdin']) {
      password = readSecretFromStdin(values['raw-no-trim']);
    } else if (values['password-file'] !== undefined) {
      password = readProtectedSecretFile(values['password-file'], values['raw-no-trim']);
    } else if (values['password-env'] !== undefined) {
      password = readSecretFromEnv(values['password-env']);
    }

    let totpSecret: string | undefined;
    if (values['totp-stdin']) {
      totpSecret = readSecretFromStdin(false).replace(/[\s-]+/g, '');
    } else if (values['totp-file'] !== undefined) {
      totpSecret = readProtectedSecretFile(values['totp-file'], false).replace(/[\s-]+/g, '');
    } else if (values['totp-env'] !== undefined) {
      totpSecret = readSecretFromEnv(values['totp-env']).replace(/[\s-]+/g, '');
    }

    let notes: string | undefined;
    if (values['notes-stdin']) {
      notes = readSecretFromStdin(values['raw-no-trim']);
    } else if (values['notes-file'] !== undefined) {
      notes = readProtectedSecretFile(values['notes-file'], values['raw-no-trim']);
    }

    const matchMode = values['url-match'] ?? 'origin';
    const urls =
      values.url && values.url.length > 0
        ? values.url.map((u) => ({ url: u, matchMode }))
        : undefined;
    const apps = values['app-id']
      ? [
          {
            platform:
              values['app-platform'] === 'win32'
                ? 'win32'
                : values['app-platform'] === 'darwin'
                  ? 'darwin'
                  : process.platform === 'win32'
                    ? 'win32'
                    : 'darwin',
            appIdentifier: values['app-id'],
            displayName: values['app-name'] ?? values['app-id'],
            ...(values['window-title'] ? { windowTitleContains: values['window-title'] } : {}),
          },
        ]
      : undefined;

    if (sub === 'create') {
      if (!values.title) {
        throw Object.assign(new Error('--title <title> is required for create'), {
          code: 'INVALID_ARGUMENT',
        });
      }
      const res = await sendVaultCliRequest(
        {
          action: 'create',
          title: values.title,
          username: values.username ?? '',
          category: values.category ?? (apps && !urls ? 'app' : 'web'),
          ...(urls ? { urls } : {}),
          ...(apps ? { apps } : {}),
          ...(values.tag ? { tags: values.tag } : {}),
          ...(values['agent-access'] ? { agentAccess: values['agent-access'] } : {}),
          ...(generate ? { generate } : {}),
          ...(password !== undefined ? { password } : {}),
          ...(totpSecret !== undefined ? { totpSecret } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          waitUnlock: values['wait-unlock'],
          timeoutMs,
        },
        { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
      );
      ctx.printBoundedJson(res);
      return res.ok ? 0 : 1;
    }

    const id = values.id ?? values.item;
    if (!id) {
      throw Object.assign(new Error('--id <itemId> is required for update'), {
        code: 'INVALID_ARGUMENT',
      });
    }
    const res = await sendVaultCliRequest(
      {
        action: 'update',
        id,
        ...(values.title !== undefined ? { title: values.title } : {}),
        ...(values.username !== undefined ? { username: values.username } : {}),
        ...(values.category !== undefined ? { category: values.category } : {}),
        ...(urls ? { urls } : {}),
        ...(values['clear-urls'] ? { clearUrls: true } : {}),
        ...(apps ? { apps } : {}),
        ...(values['clear-apps'] ? { clearApps: true } : {}),
        ...(values.tag ? { tags: values.tag } : {}),
        ...(values['agent-access'] ? { agentAccess: values['agent-access'] } : {}),
        ...(generate ? { generate } : {}),
        ...(password !== undefined ? { password } : {}),
        ...(totpSecret !== undefined ? { totpSecret } : {}),
        ...(values['clear-totp'] ? { clearTotp: true } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ...(values['clear-notes'] ? { clearNotes: true } : {}),
        ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
        waitUnlock: values['wait-unlock'],
        timeoutMs,
      },
      { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  if (sub === 'delete') {
    const id = values.id ?? values.item;
    if (!id) {
      throw Object.assign(new Error('--id <itemId> is required for delete'), {
        code: 'INVALID_ARGUMENT',
      });
    }
    const res = await sendVaultCliRequest(
      {
        action: 'delete',
        id,
        ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
        waitUnlock: values['wait-unlock'],
        timeoutMs,
      },
      { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  if (sub === 'fill-web') {
    const itemId = values.item ?? values.id;
    if (!itemId) {
      throw Object.assign(new Error('--item <itemId> is required for fill-web'), {
        code: 'INVALID_ARGUMENT',
      });
    }
    const fieldsList =
      values.fields && values.fields !== 'auto'
        ? values.fields
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const selectors =
      values['username-selector'] ||
      values['password-selector'] ||
      values['totp-selector'] ||
      values['submit-selector']
        ? {
            ...(values['username-selector'] ? { username: values['username-selector'] } : {}),
            ...(values['password-selector'] ? { password: values['password-selector'] } : {}),
            ...(values['totp-selector'] ? { totp: values['totp-selector'] } : {}),
            ...(values['submit-selector'] ? { submit: values['submit-selector'] } : {}),
          }
        : undefined;
    const res = await sendVaultCliRequest(
      {
        action: 'fill-web',
        itemId,
        ...(values['cdp-url'] ? { cdpUrl: values['cdp-url'] } : {}),
        ...(values['user-data-dir'] ? { userDataDir: values['user-data-dir'] } : {}),
        ...(values['tab-id'] ? { tabId: values['tab-id'] } : {}),
        ...(values['tab-url'] ? { tabUrl: values['tab-url'] } : {}),
        ...(fieldsList ? { fields: fieldsList } : {}),
        ...(selectors ? { selectors } : {}),
        allowRecommendedDomain: values['allow-recommended-domain'],
        submit: values.submit,
        waitUnlock: values['wait-unlock'],
        timeoutMs,
      },
      { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  if (sub === 'type') {
    const itemId = values.item ?? values.id;
    if (!itemId) {
      throw Object.assign(new Error('--item <itemId> is required for type'), {
        code: 'INVALID_ARGUMENT',
      });
    }
    const res = await sendVaultCliRequest(
      {
        action: 'type',
        itemId,
        mode: values.mode ?? 'sequence',
        ...(values['expected-app'] ? { expectedApp: values['expected-app'] } : {}),
        waitUnlock: values['wait-unlock'],
        timeoutMs,
      },
      { configDir: effectiveConfigDir, timeoutMs: ipcTimeoutMs },
    );
    ctx.printBoundedJson(res);
    return res.ok ? 0 : 1;
  }

  throw Object.assign(
    new Error(
      `未知的 vault 子命令: ${sub}（支持：status | list | get | audit | create | update | delete | fill-web | type | run | pipe）`,
    ),
    { code: 'UNKNOWN_SUBCOMMAND' },
  );
}

export const CLI_TOOLS_REGISTRY: readonly CliToolRegistration[] = [
  {
    id: 'vault',
    aliases: ['password-vault'],
    name: '密码箱 (Password Vault)',
    description:
      '本地零知识密码箱 CLI：无痕写入、Chrome DevTools 零上下文直填 (fill-web)、原生应用盲打 (type) 与受控子进程盲注 (run/pipe)',
    subcommands: [
      'status',
      'list',
      'get',
      'audit',
      'create',
      'update',
      'delete',
      'fill-web',
      'type',
      'run',
      'pipe',
    ],
    usage: VAULT_USAGE,
    run: runVaultTool,
  },
  {
    id: 'transfer',
    aliases: ['file-transfer'],
    name: '文件互传 (File Transfer)',
    description: '跨机文件互传（与顶层 agent-hub transfer send|status|resume 完全等价）',
    subcommands: ['send', 'status', 'resume'],
    usage: TRANSFER_TOOL_USAGE,
    run: async (argv, ctx) => {
      if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
        ctx.stdout(TRANSFER_TOOL_USAGE);
        return 0;
      }
      const forwarded = ['transfer', ...argv];
      if (ctx.configDir && !argv.includes('--config-dir')) {
        forwarded.push('--config-dir', ctx.configDir);
      }
      return await ctx.delegateTopLevel(forwarded);
    },
  },
];

const TOOLS_USAGE = [
  'Agent Hub 统一工具箱 CLI（agent-hub tools）',
  '',
  '用法：',
  '  agent-hub tools list',
  ...CLI_TOOLS_REGISTRY.map(
    (t) =>
      `  agent-hub tools ${t.id} <subcommand> [options]  — ${t.name}${t.aliases.length > 0 ? ` (别名: ${t.aliases.join(', ')})` : ''}`,
  ),
  '',
  '查看单个工具详细用法：agent-hub tools <tool> --help',
].join('\n');

export function resolveCliTool(name: string): CliToolRegistration | undefined {
  const lower = name.trim().toLowerCase();
  return CLI_TOOLS_REGISTRY.find((t) => t.id === lower || t.aliases.includes(lower));
}

/**
 * Extracts leading `--config-dir <dir>` before `tools` if present, without running global strict parseArgs.
 */
export function extractToolsInvocation(argv: readonly string[]): {
  isTools: boolean;
  configDir?: string | undefined;
  rest: string[];
} {
  let i = 0;
  let configDir: string | undefined;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === '--config-dir' && i + 1 < argv.length) {
      configDir = argv[i + 1];
      i += 2;
      continue;
    }
    if (tok.startsWith('--config-dir=')) {
      configDir = tok.slice('--config-dir='.length);
      i += 1;
      continue;
    }
    break;
  }
  if (argv[i] !== 'tools') {
    return { isTools: false, rest: [] };
  }
  return {
    isTools: true,
    configDir,
    rest: argv.slice(i + 1),
  };
}

export async function runToolsCli(argv: string[], ctx: CliToolContext): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    ctx.stdout(TOOLS_USAGE);
    return 0;
  }

  const toolName = argv[0]!;
  if (toolName === 'list') {
    ctx.printBoundedJson({
      operation: 'tools:list',
      count: CLI_TOOLS_REGISTRY.length,
      tools: CLI_TOOLS_REGISTRY.map((t) => ({
        id: t.id,
        aliases: t.aliases,
        name: t.name,
        description: t.description,
        subcommands: t.subcommands,
      })),
    });
    return 0;
  }

  const tool = resolveCliTool(toolName);
  if (!tool) {
    throw Object.assign(
      new Error(`未知工具箱扩展: ${toolName}（运行 agent-hub tools list 查看已注册工具）`),
      { code: 'UNKNOWN_TOOL' },
    );
  }
  return await tool.run(argv.slice(1), ctx);
}
