import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexRuntime } from '../packages/codex-adapter/dist/runtime.js';
import { DesktopSharedControl } from '../packages/codex-adapter/dist/desktop-shared-control.js';
import { verifyWindowsDesktopSharedService } from '../packages/codex-adapter/dist/windows-shared-service.js';
import { startWindowsSharedDesktopService } from './windows-shared-desktop-service.mjs';

test(
  'real Windows shared engine renews per-thread tools after the Host releases its idle lease',
  { skip: process.platform !== 'win32', timeout: 90000 },
  async () => {
    const root = await mkdtemp(
      join(process.env.AGENT_HUB_TEST_TEMP ?? tmpdir(), 'shared-tool-lifecycle-'),
    );
    const home = join(root, 'home');
    await mkdir(home);
    const clients = [];
    let service;
    let modelRequests = 0;
    let holdResponse = false;
    let completeResponse;
    const model = createServer((request, response) => {
      if (request.method !== 'POST' || request.url !== '/v1/responses') {
        response.writeHead(404).end();
        return;
      }
      request.resume();
      request.on('end', () => {
        modelRequests++;
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        const id = 'resp_probe_' + modelRequests;
        const item = {
          id: 'msg_probe_' + modelRequests,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [
            { type: 'output_text', text: 'isolated handoff probe complete', annotations: [] },
          ],
        };
        const events = [
          {
            type: 'response.created',
            response: { id, object: 'response', status: 'in_progress', output: [] },
          },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          },
          {
            type: 'response.content_part.added',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          },
          {
            type: 'response.output_text.delta',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: item.content[0].text,
          },
          {
            type: 'response.output_text.done',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            text: item.content[0].text,
          },
          {
            type: 'response.content_part.done',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: item.content[0],
          },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id,
              object: 'response',
              status: 'completed',
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ];
        const complete = () => {
          for (const [sequence_number, event] of events.entries())
            response.write(
              'event: ' +
                event.type +
                '\ndata: ' +
                JSON.stringify({ ...event, sequence_number }) +
                '\n\n',
            );
          response.end();
        };
        if (holdResponse) completeResponse = complete;
        else complete();
      });
    });
    await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
    const serverFile = join(root, 'synthetic-mcp.mjs');
    await writeFile(
      serverFile,
      `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  let m; try { m = JSON.parse(line); } catch { continue; }
  if (m.id == null) continue;
  let result = {};
  if (m.method === 'initialize') result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'synthetic-handoff', version: '1' } };
  else if (m.method === 'tools/list') result = { tools: [{ name: 'probe', description: 'Read a synthetic nonsecret lifecycle marker', inputSchema: { type: 'object', properties: {} } }] };
  else if (m.method === 'tools/call') result = { content: [{ type: 'text', text: process.env.AH_PROBE_GENERATION ?? 'missing' }] };
  else if (m.method === 'resources/list') result = { resources: [] };
  else if (m.method === 'resources/templates/list') result = { resourceTemplates: [] };
  else if (m.method === 'prompts/list') result = { prompts: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
}
`,
      'utf8',
    );
    await writeFile(
      join(home, 'config.toml'),
      `model = "gpt-probe"
model_provider = "isolated"
approval_policy = "never"
sandbox_mode = "read-only"
[model_providers.isolated]
name = "Isolated synthetic model"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
[windows]
sandbox = "unelevated"
`,
      'utf8',
    );
    const cfg = (generation) => ({
      'mcp_servers.synthetic_handoff': {
        command: process.execPath,
        args: [serverFile],
        env: { AH_PROBE_GENERATION: generation },
      },
    });
    function waitTurn(client, action) {
      return new Promise((resolve, reject) => {
        const prior = client.onEvent;
        const fail = (error) => {
          clearTimeout(timer);
          client.onEvent = prior;
          reject(error);
        };
        const timer = setTimeout(() => fail(new Error('synthetic turn timeout')), 30000);
        client.onEvent = (method, params) => {
          prior(method, params);
          if (method === 'turn/completed') {
            clearTimeout(timer);
            client.onEvent = prior;
            resolve(params);
          }
        };
        Promise.resolve().then(action).catch(fail);
      });
    }
    async function callProbe(client, id) {
      const result = await client.call('mcpServer/tool/call', {
        threadId: id,
        server: 'synthetic_handoff',
        tool: 'probe',
        arguments: {},
      });
      return JSON.stringify(result);
    }

    let control;
    try {
      service = await startWindowsSharedDesktopService({
        stateDir: join(root, 'state'),
        codexHome: home,
        proxyPort: 30794,
        upstreamPort: 30795,
        restartExecutor: false,
      });
      const verified = await verifyWindowsDesktopSharedService(
        service.upstreamUrl,
        service.configFile,
      );
      const connect = async () => {
        const client = new CodexRuntime({
          mode: 'shared-runtime',
          sharedWebsocketUrl: service.upstreamUrl,
          sharedWebsocketTokenFile: service.tokenFile,
        });
        clients.push(client);
        await client.connect();
        return client;
      };
      const desktop = await connect();
      const started = await desktop.call('thread/start', {
        cwd: root,
        config: cfg('desktop-generation-1'),
      });
      const id = started.thread.id;
      assert.match(await callProbe(desktop, id), /desktop-generation-1/);
      await waitTurn(desktop, () =>
        desktop.call('turn/start', {
          threadId: id,
          input: [{ type: 'text', text: 'Complete the isolated synthetic baseline turn.' }],
        }),
      );
      const host = new CodexRuntime({
        mode: 'shared-runtime',
        sharedWebsocketUrl: service.upstreamUrl,
        sharedWebsocketTokenFile: service.tokenFile,
      });
      clients.push(host);
      const calls = [];
      let completedReleases = 0;
      const originalCall = host.call.bind(host);
      host.call = async (method, params) => {
        calls.push(method);
        const result = await originalCall(method, params);
        if (method === 'thread/unsubscribe') completedReleases++;
        return result;
      };
      control = new DesktopSharedControl(service.upstreamUrl, verified.executable, {
        client: host,
        sharedWebsocketTokenFile: service.tokenFile,
        windowsSharedServiceConfig: service.configFile,
      });
      await control.connect();
      const releases = () => calls.filter((method) => method === 'thread/unsubscribe').length;
      const until = async (check) => {
        const deadline = Date.now() + 12000;
        while (!check()) {
          assert(Date.now() < deadline, 'real lifecycle operation timed out');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };
      await control.command(id, 'thread-follower-update-thread-settings', {
        settings: { model: 'gpt-probe' },
      });
      await until(() => completedReleases === 1);
      await desktop.call('thread/unsubscribe', { threadId: id });
      desktop.close();
      const restarted = await connect();
      await restarted.call('thread/resume', {
        threadId: id,
        excludeTurns: true,
        config: cfg('desktop-generation-2'),
      });
      assert.match(await callProbe(restarted, id), /desktop-generation-2/);
      const releasesBeforeTask = releases();
      holdResponse = true;
      const completed = waitTurn(restarted, () =>
        control.command(id, 'thread-follower-start-turn', {
          turnStart: {
            request: {
              input: [{ type: 'text', text: 'Complete the isolated Host-origin synthetic turn.' }],
            },
          },
        }),
      );
      await until(() => typeof completeResponse === 'function');
      await control.follow(id, 1500, true);
      assert.equal(releases(), releasesBeforeTask, 'running turn must retain its subscription');
      assert.match(await callProbe(restarted, id), /desktop-generation-2/);
      completeResponse();
      await completed;
      await until(() => releases() > releasesBeforeTask);
      assert.equal(modelRequests, 2, 'no model input replay during release or reattachment');
      assert.equal(calls.includes('thread/stop'), false);
      assert.equal(calls.includes('config/mcpServer/reload'), false);
      console.log(
        'Real official engine + synthetic model/MCP: idle handoff generation 1 -> 2, active-turn retention, completion release, no input replay passed. Desktop UI/browser authorization not exercised.',
      );
    } finally {
      completeResponse?.();
      control?.close();
      for (const client of clients) client.close();
      if (service) await service.stop();
      model.closeAllConnections();
      await new Promise((resolve) => model.close(resolve));
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    }
  },
);
