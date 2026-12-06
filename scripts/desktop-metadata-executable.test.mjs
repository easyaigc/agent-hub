import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopThreadPreparer } from '../packages/codex-adapter/dist/desktop-thread-preparer.js';

test('offline metadata preparation waits for discovery and rejects an unresolved CLI before spawn', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'metadata-executable-'));
  const home = join(directory, 'home');
  await mkdir(home);
  const script = join(directory, 'metadata.mjs');
  const threadId = randomUUID();
  await writeFile(
    script,
    `
import {createInterface} from 'node:readline';
let thread;
createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line);
 if(request.id===undefined)return;
 let result={};
 if(request.method==='thread/start') result={thread:thread={id:${JSON.stringify(threadId)},projectId:null,cwd:request.params.cwd,turns:[]}};
 if(request.method==='thread/read') result={thread};
 process.stdout.write(JSON.stringify({id:request.id,result})+'\\n');
});
process.stdin.on('end',()=>process.exit(0));
`,
    'utf8',
  );
  let selected = 'codex';
  let lookups = 0;
  let spawns = 0;
  const originalSpawn = childProcess.spawn;
  const selectedPath = join(directory, 'discovered.exe');
  childProcess.spawn = (command, args, options) => {
    spawns++;
    assert.equal(command, selectedPath);
    assert.deepEqual(args, ['app-server', '--stdio']);
    assert.equal(options.env.CODEX_HOME, home);
    assert.equal(options.windowsHide, true);
    return originalSpawn(process.execPath, [script], options);
  };
  syncBuiltinESMExports();
  const preparer = new DesktopThreadPreparer(() => {
    lookups++;
    return selected;
  }, home);
  t.after(async () => {
    preparer.close();
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(lookups, 0);
  assert.throws(() => new DesktopThreadPreparer('relative-cli', home));
  assert.throws(() => new DesktopThreadPreparer(() => selectedPath, 'relative-home'));
  const target = { cwd: directory, projectId: null, title: 'synthetic' };
  const noStart = {
    starting() {
      assert.fail('Undiscovered CLI must not start');
    },
    identified() {
      assert.fail('Undiscovered CLI must not create a thread');
    },
    materialized() {},
    exited() {},
  };
  await assert.rejects(preparer.prepare(target, noStart), /固定的官方 CLI/);
  assert.equal(spawns, 0);
  selected = selectedPath;
  let observedPid;
  let exitCode;
  assert.equal(
    await preparer.prepare(target, {
      starting(pid) {
        observedPid = pid;
      },
      identified(id) {
        assert.equal(id, threadId);
      },
      materialized() {},
      exited(code) {
        exitCode = code;
      },
    }),
    threadId,
  );
  assert.equal(spawns, 1);
  assert.equal(exitCode, 0);
  assert.throws(() => process.kill(observedPid, 0), 'Preparation must have exited before handoff');
  // A later failed installation refresh must not reuse the old executable.
  selected = 'codex';
  await assert.rejects(preparer.prepare(target, noStart), /固定的官方 CLI/);
  assert.equal(spawns, 1);
});
