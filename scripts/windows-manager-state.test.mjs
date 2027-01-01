import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const dist = resolve(import.meta.dirname, '../apps/host-desktop/dist');
const helper = join(dist, 'windows-native', 'agent-hub-win-helper.exe');
const names = ['.local-vault.key', 'desktop-manager-state-v1.json'];
const state = (root) => join(root, 'manager-state');
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const hashes = (dir) => names.map((name) => digest(join(dir, name)));
const windows = process.platform === 'win32';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-manager-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function powershell(dir, script) {
  return execFileSync(
    join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop';" + script],
    { env: { ...process.env, FIXTURE: dir }, encoding: 'utf8', windowsHide: true },
  ).trim();
}

function audit(dir, directoryOnly = false) {
  const result = powershell(
    dir,
    String.raw`
    $u=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $allowed=@($u,'S-1-5-18','S-1-5-32-544')
    foreach($n in ${directoryOnly ? "@('')" : "@('','.local-vault.key','desktop-manager-state-v1.json')"}){
      $p=if ($n) { Join-Path $env:FIXTURE $n } else { $env:FIXTURE }
      $acl=Get-Acl -LiteralPath $p
      if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) { throw 'owner or protection' }
      $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
      if ($rules.Count -ne 3) { throw 'rule count' }
      foreach ($a in $rules) {
        if ($a.IsInherited -or $a.AccessControlType -ne 'Allow' -or $a.IdentityReference.Value -notin $allowed -or $a.FileSystemRights -ne 'FullControl') { throw 'unexpected ACE' }
      }
      if (@($rules.IdentityReference.Value | Sort-Object -Unique).Count -ne 3) { throw 'incomplete DACL' }
      'ok'
    }
  `,
  );
  assert.deepEqual(result.split(/\r?\n/), directoryOnly ? ['ok'] : ['ok', 'ok', 'ok']);
}

async function openStore(dir) {
  if (windows) process.resourcesPath = dist;
  const { DesktopManagerStore } = await import('../apps/host-desktop/dist/main/store.js');
  return new DesktopManagerStore(dir);
}

function verify(store) {
  assert.equal(store.getCorruptedNote(), undefined);
  assert.equal(store.getInboundAliases().fixture, 'retained');
  assert.equal(store.getManifestPolicy().minAcceptedSequence, 12345);
  assert.equal(store.revealSecret(store.getPeer('fixture').secrets.deviceTokenEnc), 'dummy-only');
}

if (process.argv[2] === '--reopen') {
  verify(await openStore(process.argv[3]));
} else {
  test('fresh manager store and legacy inherited files retain peer, vault and policy over cold starts', async (t) => {
    const fresh = state(fixture(t));
    const store = await openStore(fresh);
    store.setInboundAlias('fixture', 'retained');
    store.updateMinAcceptedSequence(12345);
    store.upsertPeer({
      id: 'fixture',
      secrets: { deviceTokenEnc: store.protectSecret('dummy-only') },
    });
    verify(store);
    const original = hashes(fresh);
    const root = fixture(t);
    const legacy = state(root);
    mkdirSync(legacy);
    for (const name of names) writeFileSync(join(legacy, name), readFileSync(join(fresh, name)));
    if (windows) {
      t.diagnostic('helper sha256 ' + digest(helper));
      t.diagnostic(
        'legacy ' +
          powershell(
            legacy,
            String.raw`
        $a=Get-Acl -LiteralPath $env:FIXTURE
        'adminOwner=' + ($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544') +
        ' inheritedSandbox=' + [bool]($a.Access | Where-Object {$_.IsInherited -and $_.IdentityReference.Value -like '*\CodexSandboxUsers'})
      `,
          ),
      );
    }
    for (const dir of [fresh, legacy, legacy]) {
      execFileSync(process.execPath, [import.meta.filename, '--reopen', dir], { timeout: 20000 });
      assert.deepEqual(hashes(dir), original);
      if (windows) audit(dir);
    }
  });

  test(
    'Windows fallback updater protects existing legacy update and cache directories',
    { skip: !windows },
    async (t) => {
      process.resourcesPath = dist;
      const { HostDesktopUpdater } = await import('../apps/host-desktop/dist/main/updater.js');
      const stateDir = join(fixture(t), 'host-runtime');
      const updates = join(stateDir, 'desktop-updates');
      const cache = join(updates, 'cache');
      mkdirSync(cache, { recursive: true });
      const parentAcl = () => powershell(stateDir, '(Get-Acl -LiteralPath $env:FIXTURE).Sddl');
      const before = parentAcl();
      new HostDesktopUpdater({
        stateDir,
        currentVersion: '0.1.42',
        channel: 'stable',
        deferReconciliation: true,
      });
      audit(updates, true);
      audit(cache, true);
      assert.equal(parentAcl(), before);
    },
  );

  for (const target of [
    'directory',
    ...names,
    'inherited-write',
    'inherited-other-read',
    'explicit-read',
    'deny',
    'hardlink',
    'junction',
  ]) {
    test(
      'manager rejects unsafe ' + target + ' before migrating either file',
      { skip: !windows },
      async (t) => {
        const root = fixture(t);
        const dir = state(root);
        if (target === 'inherited-other-read') {
          execFileSync('icacls.exe', [root, '/grant', '*S-1-1-0:(OI)(CI)(RX)']);
        } else if (target === 'inherited-write') {
          execFileSync('icacls.exe', [root, '/grant', '*S-1-1-0:(OI)(CI)(M)']);
        }
        mkdirSync(dir);
        for (const name of names) writeFileSync(join(dir, name), 'unreadable fixture');
        if (target === 'hardlink') {
          linkSync(join(dir, names[0]), join(root, 'linked'));
        } else if (target === 'junction') {
          const other = join(root, 'other');
          mkdirSync(other);
          const { renameSync, symlinkSync } = await import('node:fs');
          renameSync(dir, join(root, 'old'));
          symlinkSync(other, dir, 'junction');
        } else if (target === 'deny') {
          execFileSync('icacls.exe', [join(dir, names[1]), '/deny', '*S-1-1-0:(WD)']);
        } else if (target === 'explicit-read') {
          execFileSync('icacls.exe', [join(dir, names[0]), '/grant', '*S-1-1-0:(RX)']);
        } else if (!target.startsWith('inherited-')) {
          const path = target === 'directory' ? dir : join(dir, target);
          execFileSync('icacls.exe', [path, '/grant', '*S-1-1-0:(M)']);
        }
        const acl = () =>
          powershell(
            root,
            'Get-ChildItem -Force -Recurse -LiteralPath $env:FIXTURE | ForEach-Object { (Get-Acl -LiteralPath $_.FullName).Sddl }',
          );
        const before = acl();
        const contents = target === 'junction' ? undefined : hashes(dir);
        await assert.rejects(openStore(dir), (e) =>
          String(e.stderr).includes('UNSAFE_WINDOWS_PRIVATE_STATE'),
        );
        assert.equal(acl(), before);
        if (contents) assert.deepEqual(hashes(dir), contents);
      },
    );
  }
}
