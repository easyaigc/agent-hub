import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import {
  DirectBonjourPublisher,
  directBonjourInstanceName,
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
        endpoint('100.96.0.7', 'vpn'),
        endpoint('[2001:db8::1]'),
      ],
      true,
      {
        en0: [nic('192.168.8.10'), nic('169.254.1.20'), nic('fe80::1'), nic('2001:db8::1')],
        en1: [nic('169.254.3.20'), nic('fe80::3')],
        awdl0: [nic('169.254.4.20'), nic('fe80::2')],
        utun5: [nic('100.96.0.7'), nic('fe80::4')],
      },
    ),
    ['192.168.8.10', 'fe80::1', '169.254.3.20', 'fe80::3'],
  );
  assert.deepEqual(
    directBonjourAddresses([separateLan], false, { en1: [nic('169.254.3.20'), nic('fe80::3')] }),
    ['169.254.3.20'],
  );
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
