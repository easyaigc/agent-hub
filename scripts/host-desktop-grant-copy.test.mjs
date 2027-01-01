import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { AccessGrantStore } from '../apps/host-agent/dist/access-grants.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { HostDesktopServiceController } from '../apps/host-desktop/dist/main/service-controller.js';
import { grantReferences, grantCopyBlock } from '../apps/host-desktop/dist/shared/grant-display.js';

test('restart and copy via live local IPC, preserve one-way legacy, reject locked, revoked and unavailable grants', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-copy-'));
  const hostId = randomUUID(),
    target = { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' };
  writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ hostId }), { mode: 0o600 });
  const grants = new AccessGrantStore(dir),
    connections = new PrivateConnections(dir);
  const options = { directory: dir, connections, grants, target: () => target };
  const admin = await startHostLocalAdminServer(options);
  t.after(() => {
    admin.close();
    connections.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const key = randomBytes(32);
  let locked = false,
    reads = 0;
  const protector = {
    isAvailable: () => !locked,
    encrypt: (text) => {
      const iv = randomBytes(12),
        c = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString(
        'base64',
      );
    },
    decrypt: (data) => {
      reads++;
      const b = Buffer.from(data, 'base64'),
        c = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      c.setAuthTag(b.subarray(-16));
      return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString('utf8');
    },
  };
  const create = () =>
    new HostDesktopServiceController(new DesktopManagerStore(join(dir, 'store'), protector), {
      hostStateDir: dir,
      homeDir: dir,
      unifiedConfigDir: join(dir, 'registry'),
      localAdminEndpointOverride: admin.endpoint,
    });
  const first = create();
  const input = { grantType: 'temporary', allowedAgents: ['codex'], label: '同名' };
  assert.equal((await first.listAccessGrants()).reciprocalSupported, false);
  await assert.rejects(
    first.createAccessGrant({ ...input, direction: 'bidirectional' }),
    /不支持双向/,
  );
  const { created, snapshot } = await first.createAccessGrant(input);
  const id = created.grant.grantId;
  assert.equal(created.grant.direction, 'unidirectional');
  assert.equal(created.codeSaved, true);
  assert.equal(snapshot.grants[0].codeSaved, true);
  const disk = () => readFileSync(join(dir, 'store', 'desktop-manager-state-v1.json'), 'utf8');
  assert.ok(!disk().includes(created.code));
  assert.ok(!JSON.stringify(snapshot).includes(created.grant.codePrefix));
  assert.ok(!JSON.stringify(await first.getDiagnostics()).includes(created.grant.codePrefix));
  const restarted = create();
  assert.equal((await restarted.listAccessGrants()).grants[0].codeSaved, true);
  assert.equal(reads, 0);
  const copies = [];
  await restarted.copyAccessGrant(id, (c) => copies.push(c));
  assert.ok(copies.length === 1 && copies[0] === created.code);
  locked = true;
  await assert.rejects(
    restarted.copyAccessGrant(id, (c) => copies.push(c)),
    /安全存储/,
  );
  const unsaved = await restarted.createAccessGrant(input);
  assert.equal(unsaved.created.codeSaved, false);
  assert.equal(unsaved.snapshot.grants.length, 2);
  locked = false;
  await assert.rejects(
    restarted.copyAccessGrant(unsaved.created.grant.grantId, (c) => copies.push(c)),
    /无法恢复/,
  );
  await restarted.revokeAccessGrant(id);
  await assert.rejects(
    restarted.copyAccessGrant(id, (c) => copies.push(c)),
    /已停用/,
  );
  assert.equal(Object.keys(JSON.parse(disk()).grantCiphertexts).length, 0);
  assert.equal(copies.length, 1);
  options.reciprocal = { issueReciprocalBinding: () => assert.fail() };
  restarted.invalidateInstallationCache();
  assert.equal((await restarted.listAccessGrants()).reciprocalSupported, true);
  const bidirectional = await restarted.createAccessGrant({ ...input, direction: 'bidirectional' });
  assert.equal(bidirectional.created.grant.direction, 'bidirectional');
});

test('copy checks both clocks independently of existing permanent access, ID association survives duplicate notes and missing history', () => {
  const valid = {
    status: 'active',
    claimExpiresAt: null,
    accessExpiresAt: null,
    claimedCount: 1,
    maxClaims: 1,
  };
  assert.equal(grantCopyBlock(valid), undefined);
  for (const key of ['claimExpiresAt', 'accessExpiresAt'])
    assert.ok(grantCopyBlock({ ...valid, [key]: new Date(0).toISOString() }, 1));
  assert.ok(grantCopyBlock({ ...valid, revoked: true }));
  const a = '12345678-aaaa',
    b = '12345678-bbbb',
    c = '22222222-cccc';
  const refs = grantReferences(
    [{ grantId: a, label: '同名' }, { grantId: b, label: '同名' }, { grantId: c }],
    [{ grantId: '33333333-old' }],
  );
  assert.notEqual(refs.id(a), refs.id(b));
  assert.equal(refs.source({ grantId: a, grantLabel: '旧备注' }), '授权码 · 同名 · ' + refs.id(a));
  assert.equal(
    refs.source({ grantId: a, publicKeySha256: 'x' }),
    refs.source({ grantId: a, publicKeySha256: 'y' }),
  );
  assert.match(refs.source({ grantId: c }), /无备注/);
  assert.match(
    refs.source({ grantId: '33333333-old', grantLabel: '已清理' }),
    /历史授权码 · 已清理 · #33333333/,
  );
  assert.equal(refs.source({ hostKeyAuthorized: true }), '主管理密钥');
  assert.equal(refs.source({}), '历史配对');
  assert.equal(refs.source({ reciprocalOrigin: 'issued_via_reciprocal' }), '双向互配');
});
