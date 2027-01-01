import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import {
  DirectBonjourPublisher,
  WindowsNativeMdnsWorker,
  directBonjourInstanceName,
  selectDirectBonjourOptions,
} from '../apps/host-agent/dist/direct-bonjour.js';
import { directBonjourAddresses } from '../apps/host-agent/dist/direct-endpoints.js';

const target = {
  name: '测试电脑'.repeat(30),
  hostId: '88be8046-11f4-4eb0-baff-ccf36ea81491',
  port: 8796,
};
const until = async (condition) => {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('Publication lifecycle did not settle');
};
class ControlledWorker extends EventEmitter {
  sent = [];
  terminated = 0;
  postMessage(message) {
    this.sent.push(message);
  }
  terminate() {
    this.terminated++;
    return new Promise(() => {});
  }
  unref() {}
}

test('instance labels fit DNS UTF-8 bytes and vary independently of the machine target', () => {
  const a = directBonjourInstanceName(target, '00112233');
  const b = directBonjourInstanceName(target, '44556677');
  assert(Buffer.byteLength(a) <= 63);
  assert(a.endsWith('-00112233-8796'));
  assert.notEqual(a, b);
  assert.equal(Buffer.from(a).toString(), a);
  assert(!directBonjourInstanceName({ ...target, name: 'bad.name\n' }, '00112233').includes('.'));
  assert.throws(() => directBonjourInstanceName({ ...target, port: 0 }, '00112233'));
});

test('inactive publication waits for worker exit, changes hint only, and fences late results', async () => {
  const workers = [],
    inputs = [],
    reports = [];
  const publisher = new DirectBonjourPublisher(
    target,
    (value) => {
      reports.push(value);
      throw Error('sink');
    },
    {
      createWorker(input) {
        const worker = new ControlledWorker();
        workers.push(worker);
        inputs.push(input);
        return worker;
      },
      retryDelayMs: 5,
      shutdownGraceMs: 1000,
    },
  );
  publisher.setAddresses(['192.168.8.10']);
  workers[0].emit('message', {
    instanceName: inputs[0].instanceName,
    phase: 'failed',
    code: 'SECRET_SENTINEL',
  });
  assert.deepEqual(workers[0].sent, [{ kind: 'close' }]);
  await delay(20);
  assert.equal(workers.length, 1, 'a submitted stop is not confirmed retirement');
  workers[0].emit('exit', 0);
  await until(() => workers.length === 2);
  assert.notEqual(inputs[0].instanceName, inputs[1].instanceName);
  assert.equal(inputs[1].hostId, target.hostId);
  assert.equal(inputs[1].port, target.port);
  assert.equal(inputs[1].dnsHost, inputs[0].dnsHost);
  workers[0].emit('message', { instanceName: inputs[0].instanceName, phase: 'announced-local' });
  assert.equal(publisher.snapshot().phase, 'starting');
  workers[1].emit('message', { instanceName: inputs[1].instanceName, phase: 'announced-local' });
  assert.equal(publisher.snapshot().phase, 'announced-local');
  assert.equal(publisher.snapshot().localPublicationOnly, true);
  assert(!JSON.stringify(reports).includes('SECRET_SENTINEL'));
  const closed = publisher.close();
  workers[1].emit('exit', 0);
  await closed;
  await delay(20);
  assert.equal(workers.length, 2);
  assert.equal(publisher.snapshot().phase, 'closed');
});

test('an unconfirmed worker termination never starts another publisher', async () => {
  const worker = new ControlledWorker();
  worker.terminate = () => {
    worker.terminated++;
    return Promise.reject(Error('SECRET_STOP_DETAIL'));
  };
  let count = 0,
    input;
  const publisher = new DirectBonjourPublisher(target, undefined, {
    createWorker(value) {
      count++;
      input = value;
      return worker;
    },
    retryDelayMs: 5,
    shutdownGraceMs: 5,
  });
  publisher.setAddresses(['192.168.8.10']);
  worker.emit('message', { instanceName: input.instanceName, phase: 'failed', code: 'EADDRINUSE' });
  await until(() => publisher.snapshot().phase === 'stop-unconfirmed');
  assert.equal(count, 1);
  const closed = publisher.close();
  worker.emit('exit', 1);
  await closed;
  assert.equal(publisher.snapshot().phase, 'closed');
  assert(!JSON.stringify(publisher.snapshot()).includes('SECRET_STOP_DETAIL'));
});

test('an actual DNS worker crash does not close the independently owned HTTP listener', async () => {
  const server = createServer((_request, response) => response.end('still available'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let starts = 0;
  const publisher = new DirectBonjourPublisher(target, undefined, {
    createWorker() {
      starts++;
      return new Worker("setTimeout(() => { throw Error('SECRET_NATIVE_DETAIL'); }, 5)", {
        eval: true,
      });
    },
    retryDelayMs: 1000,
  });
  try {
    publisher.setAddresses(['192.168.8.10']);
    await until(() => publisher.snapshot().phase === 'retry-wait');
    const response = await fetch(`http://127.0.0.1:${server.address().port}`);
    assert.equal(await response.text(), 'still available');
    assert.equal(starts, 1);
    assert.equal(publisher.snapshot().lastFailureCode, 'MDNS_WORKER_FAILED');
    assert(!JSON.stringify(publisher.snapshot()).includes('SECRET_NATIVE_DETAIL'));
  } finally {
    await publisher.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('DNS records exclude global IPv6, VPN and unrelated interfaces while keeping LAN and its scoped IPv6', () => {
  const endpoint = (address, networkKind = 'lan') => ({
    endpoint: `https://${address}:8796`,
    networkKind,
  });
  const nic = (address) => ({ address, internal: false, mac: 'c4:d5:e6:f7:08:19' });
  const lan = endpoint('192.168.8.10');
  const sameInterfaceFallback = endpoint('169.254.1.20');
  const separateLan = endpoint('169.254.3.20');
  const auxiliary = endpoint('169.254.4.20', 'unknown');
  assert.deepEqual(
    directBonjourAddresses(
      [
        lan,
        sameInterfaceFallback,
        separateLan,
        auxiliary,
        endpoint('172.22.80.1'),
        endpoint('100.96.0.7', 'vpn'),
        endpoint('[2001:db8::1]'),
      ],
      true,
      {
        en0: [nic('192.168.8.10'), nic('169.254.1.20'), nic('fe80::1'), nic('2001:db8::1')],
        en1: [nic('169.254.3.20'), nic('fe80::3')],
        'vEthernet (WSL)': [nic('172.22.80.1')],
        'VMware Network Adapter VMnet8': [nic('192.168.12.1')],
        'VirtualBox Host-Only Network': [nic('192.168.56.1')],
        'br-a1b2c3d4e5f6': [nic('172.18.0.1')],
        awdl0: [nic('169.254.4.20'), nic('fe80::2')],
        utun5: [nic('100.96.0.7'), nic('fe80::4')],
      },
    ),
    ['192.168.8.10', 'fe80::1', '169.254.3.20', 'fe80::3'],
  );
  // External Hyper-V bridge (vEthernet (<switch>)) or br-lan serves as fallback when no physical NIC carries an IP.
  assert.deepEqual(
    directBonjourAddresses(
      [{ networkKind: 'lan', endpoint: 'https://192.168.8.216:8796' }],
      false,
      { 'vEthernet (External)': [nic('192.168.8.216')], 'vEthernet (WSL)': [nic('172.22.80.1')] },
    ),
    ['192.168.8.216'],
  );
  assert.deepEqual(
    directBonjourAddresses([separateLan], false, { en1: [nic('169.254.3.20'), nic('fe80::3')] }),
    ['169.254.3.20'],
  );
});

test('selectDirectBonjourOptions binds INADDR_ANY with preferred LAN IPv4 on Windows/Linux', () => {
  assert.equal(selectDirectBonjourOptions(['192.168.8.216'], 'darwin'), undefined);
  assert.deepEqual(
    selectDirectBonjourOptions(['fe80::1', '169.254.1.10', '100.96.0.6', '192.168.8.216'], 'win32'),
    { bind: '0.0.0.0', interface: '192.168.8.216' },
  );
  assert.deepEqual(selectDirectBonjourOptions(['169.254.1.10'], 'win32'), {
    bind: '0.0.0.0',
    interface: '169.254.1.10',
  });
});

test('Windows native mDNS helper falls back to JS Bonjour worker if native registration fails before announcement', async () => {
  const nativeCalls = [];
  const jsCalls = [];
  let nativeWorker;
  let jsWorker;
  const publisher = new DirectBonjourPublisher(target, undefined, {
    platform: 'win32',
    resolveNativeHelper: () => 'C:\\agent-hub\\bin\\agent-hub-win-helper.exe',
    createNativeWorker(helperPath, input) {
      nativeCalls.push({ helperPath, input });
      nativeWorker = new ControlledWorker();
      return nativeWorker;
    },
    createWorker(input) {
      jsCalls.push(input);
      jsWorker = new ControlledWorker();
      return jsWorker;
    },
    retryDelayMs: 5,
    shutdownGraceMs: 50,
  });
  publisher.setAddresses(['192.168.8.216']);
  assert.equal(nativeCalls.length, 1);
  assert.equal(jsCalls.length, 0);
  nativeWorker.emit('exit', 2);
  await until(() => jsCalls.length === 1);
  jsWorker.emit('message', { instanceName: jsCalls[0].instanceName, phase: 'announced-local' });
  assert.equal(publisher.snapshot().phase, 'announced-local');
  const closed = publisher.close();
  jsWorker.emit('exit', 0);
  await closed;
});

test('setAddresses refresh during Windows native probing does not lock in JS fallback', async () => {
  const nativeCalls = [];
  const jsCalls = [];
  const nativeWorkers = [];
  const publisher = new DirectBonjourPublisher(target, undefined, {
    platform: 'win32',
    resolveNativeHelper: () => 'C:\\agent-hub\\bin\\agent-hub-win-helper.exe',
    createNativeWorker(_helperPath, input) {
      nativeCalls.push(input);
      const w = new ControlledWorker();
      nativeWorkers.push(w);
      return w;
    },
    createWorker(input) {
      jsCalls.push(input);
      return new ControlledWorker();
    },
    retryDelayMs: 5,
    shutdownGraceMs: 50,
  });
  publisher.setAddresses(['192.168.8.216']);
  nativeWorkers[0].emit('message', { instanceName: nativeCalls[0].instanceName, phase: 'probing' });
  // Address changes before announced-local: retiring cleanly with exit(0) must still use native next run.
  publisher.setAddresses(['192.168.8.217']);
  assert.deepEqual(nativeWorkers[0].sent, [{ kind: 'close' }]);
  nativeWorkers[0].emit('exit', 0);
  await until(() => nativeCalls.length === 2);
  assert.equal(jsCalls.length, 0);
  const closed = publisher.close();
  nativeWorkers[1].emit('exit', 0);
  await closed;
});

test('real WindowsNativeMdnsWorker handles ENOENT spawn failure, UTF-8 chunk split, and early exit without EPIPE crash', async () => {
  const jsCalls = [];
  const jsWorkers = [];
  const missingPublisher = new DirectBonjourPublisher(target, undefined, {
    platform: 'win32',
    resolveNativeHelper: () => '/nonexistent-dir-agent-hub/missing-agent-hub-win-helper.exe',
    createNativeWorker: (helperPath, input) => new WindowsNativeMdnsWorker(helperPath, input),
    createWorker(input) {
      jsCalls.push(input);
      const w = new ControlledWorker();
      jsWorkers.push(w);
      return w;
    },
    retryDelayMs: 5,
    shutdownGraceMs: 50,
  });
  missingPublisher.setAddresses(['192.168.8.216']);
  await until(() => jsCalls.length === 1);
  const closedMissing = missingPublisher.close();
  jsWorkers[0].emit('exit', 0);
  await closedMissing;

  const dir = await mkdtemp(join(tmpdir(), 'win-mdns-worker-'));
  try {
    const fakeHelper = join(dir, 'fake-helper.mjs');
    await writeFile(
      fakeHelper,
      [
        'import { setTimeout as sleep } from "node:timers/promises";',
        'let buf = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", async (d) => {',
        '  buf += d;',
        '  const idx = buf.indexOf("\\n");',
        '  if (idx < 0) return;',
        '  const req = JSON.parse(buf.slice(0, idx));',
        '  const msg = JSON.stringify({ phase: "failed", instanceName: req.instanceName, code: "MDNS_PUBLICATION_FAILED" }) + "\\n";',
        '  const bytes = Buffer.from(msg, "utf8");',
        '  // Split right inside a Chinese UTF-8 multibyte character and exit immediately before parent sends close.',
        '  const split = msg.indexOf("测试") > 0 ? Buffer.byteLength(msg.slice(0, msg.indexOf("测试"))) + 1 : Math.floor(bytes.length / 2);',
        '  process.stdout.write(bytes.subarray(0, split));',
        '  await sleep(10);',
        '  process.stdout.write(bytes.subarray(split));',
        '  process.exit(1);',
        '});',
      ].join('\n'),
    );

    const fallbackJsCalls = [];
    const fallbackJsWorkers = [];
    const epipePublisher = new DirectBonjourPublisher(target, undefined, {
      platform: 'win32',
      resolveNativeHelper: () => fakeHelper,
      createNativeWorker: (helperPath, input) =>
        new WindowsNativeMdnsWorker(process.execPath, input, [helperPath, 'mdns-register']),
      createWorker(input) {
        fallbackJsCalls.push(input);
        const w = new ControlledWorker();
        fallbackJsWorkers.push(w);
        return w;
      },
      retryDelayMs: 5,
      shutdownGraceMs: 50,
    });
    epipePublisher.setAddresses(['192.168.8.216']);
    await until(() => fallbackJsCalls.length === 1);
    assert.equal(epipePublisher.snapshot().lastFailureCode, 'MDNS_PUBLICATION_FAILED');
    const closedEpipe = epipePublisher.close();
    fallbackJsWorkers[0].emit('exit', 0);
    await closedEpipe;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an address renewal withdraws the old records before the same Host is announced again', async () => {
  const inputs = [],
    workers = [];
  const publisher = new DirectBonjourPublisher(target, undefined, {
    createWorker(input) {
      inputs.push(input);
      const worker = new ControlledWorker();
      workers.push(worker);
      return worker;
    },
  });
  publisher.start();
  assert.equal(publisher.snapshot().phase, 'waiting-addresses');
  publisher.setAddresses(['192.168.8.10']);
  publisher.setAddresses(['192.168.8.11']);
  assert.deepEqual(workers[0].sent, [{ kind: 'close' }]);
  assert.equal(inputs.length, 1);
  workers[0].emit('exit', 0);
  assert.deepEqual(inputs[1].addresses, ['192.168.8.11']);
  assert.equal(inputs[1].hostId, inputs[0].hostId);
  const closed = publisher.close();
  workers[1].emit('exit', 0);
  await closed;
});
