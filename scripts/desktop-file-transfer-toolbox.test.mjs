import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { FileTransfers } from '../apps/host-agent/dist/file-transfers.js';
import { UserSettingsStore } from '../packages/service-runtime/dist/user-settings.js';
import {
  parseMacPlistFilenames,
  parseWin32CfHdropBuffer,
  parseWin32FileNameWBuffer,
} from '../apps/host-desktop/dist/main/clipboard-files.js';
import {
  resolveOverviewShortcutTools,
  resolvePinnedTools,
  resolveRecentTools,
} from '../apps/host-desktop/dist/shared/toolbox-registry.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';

function makeManifest(hostId, name, bytes) {
  return {
    hostId,
    id: randomUUID(),
    name,
    mediaType: 'application/octet-stream',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function* singleChunk(buf) {
  yield buf;
}

test('FileTransfers hot-reloads destination directory without breaking historical or in-flight receipts', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ft-hot-reload-')));
  try {
    const hostId = randomUUID();
    const stateDir = join(root, 'state');
    const dir1 = join(root, 'dir1');
    const dir2 = join(root, 'dir2');
    const linkDir = join(root, 'link-dir');
    await mkdir(stateDir, { mode: 0o700 });
    await mkdir(dir2, { recursive: true });
    await symlink(dir2, linkDir);

    const store = new FileTransfers(hostId, stateDir, dir1);

    // 1. Complete file A in dir1
    const bytesA = Buffer.from('alpha payload');
    const manifestA = makeManifest(hostId, 'alpha.txt', bytesA);
    await store.prepare(manifestA);
    const doneA = await store.upload(manifestA.id, singleChunk(bytesA));
    assert.equal(doneA.phase, 'completed');
    assert.ok(doneA.destinationPath.startsWith(dir1));

    // 2. Prepare in-flight file B in dir1 before switching
    const bytesB = Buffer.from('beta payload');
    const manifestB = makeManifest(hostId, 'beta.txt', bytesB);
    const prepB = await store.prepare(manifestB);
    assert.ok(prepB.destinationPath.startsWith(dir1));

    // 3. Reject symlink and system/root directories
    await assert.rejects(() => store.setDestinationDirectory(linkDir), {
      code: 'TRANSFER_DESTINATION_UNSAFE',
    });
    await assert.rejects(() => store.setDestinationDirectory('/'), {
      code: 'INVALID_TRANSFER_DIRECTORY',
    });
    if (process.platform !== 'win32') {
      await assert.rejects(() => store.setDestinationDirectory('/etc'), {
        code: 'INVALID_TRANSFER_DIRECTORY',
      });
    }

    // 4. Hot-switch to dir2
    const applied = await store.setDestinationDirectory(dir2);
    assert.equal(applied, dir2);
    assert.equal(store.destinationDirectory, dir2);

    // 5. Historical receipt A remains valid and readable
    const statusA = await store.status(manifestA.id);
    assert.equal(statusA.phase, 'completed');
    assert.equal(statusA.destinationPath, doneA.destinationPath);

    // 6. In-flight transfer B still completes in its original dir1
    const doneB = await store.upload(manifestB.id, singleChunk(bytesB));
    assert.equal(doneB.phase, 'completed');
    assert.ok(doneB.destinationPath.startsWith(dir1));

    // 7. New transfer C lands in dir2
    const bytesC = Buffer.from('gamma payload');
    const manifestC = makeManifest(hostId, 'gamma.txt', bytesC);
    await store.prepare(manifestC);
    const doneC = await store.upload(manifestC.id, singleChunk(bytesC));
    assert.equal(doneC.phase, 'completed');
    assert.ok(doneC.destinationPath.startsWith(dir2));
    assert.deepEqual(await readFile(doneC.destinationPath), bytesC);

    // 8. Catalog and listLocalReceived return all 3 cleanly, tracking fileExists accurately
    const cat = await store.catalog();
    assert.equal(cat.destinationDirectory, dir2);
    assert.equal(cat.files.length, 3);

    await rm(doneA.destinationPath);
    const received = await store.listLocalReceived(10);
    assert.equal(received.length, 3);
    const recA = received.find((f) => f.id === manifestA.id);
    const recC = received.find((f) => f.id === manifestC.id);
    assert.equal(recA?.fileExists, false);
    assert.equal(recC?.fileExists, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('UserSettingsStore preserves backward compatibility for fileTransfer.receiveDirectory', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'settings-ft-')));
  try {
    const configDir = join(root, 'config');
    await mkdir(configDir, { mode: 0o700 });
    const legacyPath = join(configDir, 'user-settings-v1.json');
    await writeFile(
      legacyPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        defaultModels: {
          antigravity: { model: 'gemini-4-neon', effort: 'high' },
          codex: { model: null, effort: null },
          easywork: { model: null, effort: null },
        },
        customExtra: { keepMe: true },
      }),
      { mode: 0o600 },
    );

    const store = new UserSettingsStore({ configDir });
    const initial = store.read();
    assert.equal(initial.fileTransfer.receiveDirectory, null);
    assert.equal(initial.defaultModels.antigravity.model, 'gemini-4-neon');

    const updated = store.update({
      fileTransfer: { receiveDirectory: '/Users/example/Desktop/Incoming' },
    });
    assert.equal(updated.fileTransfer.receiveDirectory, '/Users/example/Desktop/Incoming');
    assert.equal(updated.defaultModels.antigravity.model, 'gemini-4-neon');

    const rawAfter = JSON.parse(await readFile(legacyPath, 'utf8'));
    assert.deepEqual(rawAfter.customExtra, { keepMe: true });

    const reset = store.update({ fileTransfer: { receiveDirectory: null } });
    assert.equal(reset.fileTransfer.receiveDirectory, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Clipboard parsers handle macOS XML plist and Windows CF_HDROP multi-file buffers', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<array>
  <string>/Users/alice/Documents/Report &amp; Summary.pdf</string>
  <string>/Users/alice/Downloads/archive (1).zip</string>
</array>
</plist>`;
  assert.deepEqual(parseMacPlistFilenames(Buffer.from(xml, 'utf8')), [
    '/Users/alice/Documents/Report & Summary.pdf',
    '/Users/alice/Downloads/archive (1).zip',
  ]);

  // Construct valid Win32 DROPFILES (20-byte header + UTF-16LE double-NUL-terminated paths)
  const header = Buffer.alloc(20);
  header.writeUInt32LE(20, 0); // pFiles offset
  header.writeUInt32LE(1, 16); // fWide = TRUE
  const payload = Buffer.from(
    'C:\\Users\\alice\\Desktop\\a.txt\0C:\\Users\\alice\\Desktop\\b.zip\0\0',
    'utf16le',
  );
  assert.deepEqual(parseWin32CfHdropBuffer(Buffer.concat([header, payload])), [
    'C:\\Users\\alice\\Desktop\\a.txt',
    'C:\\Users\\alice\\Desktop\\b.zip',
  ]);

  assert.deepEqual(parseWin32FileNameWBuffer(Buffer.from('D:\\Work\\single.png\0', 'utf16le')), [
    'D:\\Work\\single.png',
  ]);
});

test('Toolbox registry and DesktopManagerStore persist recent tools and individual tool pins safely', async () => {
  const defaultRecent = resolveRecentTools([]);
  assert.equal(defaultRecent[0]?.id, 'file-transfer');

  assert.deepEqual(resolvePinnedTools([]), []);
  const pinnedOnly = resolvePinnedTools(['password-vault', 'password-vault']);
  assert.deepEqual(
    pinnedOnly.map((tool) => tool.id),
    ['password-vault'],
  );

  // Overview shortcuts: empty when neither pinned nor used; pinned first, then recent by frequency desc
  assert.deepEqual(resolveOverviewShortcutTools([], []), []);
  const freqOrdered = resolveOverviewShortcutTools(
    [],
    [
      { toolId: 'file-transfer', lastUsedAt: '2027-01-02T09:00:00.000Z', useCount: 2 },
      { toolId: 'password-vault', lastUsedAt: '2027-01-02T08:00:00.000Z', useCount: 5 },
    ],
  );
  assert.deepEqual(
    freqOrdered.map((entry) => ({ id: entry.tool.id, pinned: entry.pinned })),
    [
      { id: 'password-vault', pinned: false },
      { id: 'file-transfer', pinned: false },
    ],
  );
  const pinnedThenFreq = resolveOverviewShortcutTools(
    ['file-transfer'],
    [
      { toolId: 'file-transfer', lastUsedAt: '2027-01-02T09:00:00.000Z', useCount: 1 },
      { toolId: 'password-vault', lastUsedAt: '2027-01-02T08:00:00.000Z', useCount: 5 },
    ],
  );
  assert.deepEqual(
    pinnedThenFreq.map((entry) => ({ id: entry.tool.id, pinned: entry.pinned })),
    [
      { id: 'file-transfer', pinned: true },
      { id: 'password-vault', pinned: false },
    ],
  );

  const root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-store-tb-')));
  try {
    const store = new DesktopManagerStore(root);
    assert.deepEqual(store.getToolboxState().recentTools, []);
    assert.deepEqual(store.getToolboxState().pinnedTools, []);

    const after = store.recordToolUsage('file-transfer');
    assert.equal(after.recentTools.length, 1);
    assert.equal(after.recentTools[0]?.useCount, 1);
    store.setLastFileTransferPeerId('peer-win-1');

    const pinned = store.toggleToolPin('password-vault');
    assert.deepEqual(pinned.pinnedTools, ['password-vault']);

    // Simulate legacy v0.1.45 persisted state with pinToolboxToOverview: true
    const stateFile = join(root, 'desktop-manager-state-v1.json');
    const rawState = JSON.parse(await readFile(stateFile, 'utf8'));
    rawState.toolbox.pinToolboxToOverview = true;
    await writeFile(stateFile, JSON.stringify(rawState, null, 2), 'utf8');

    const reloaded = new DesktopManagerStore(root);
    assert.equal(reloaded.getToolboxState().recentTools[0]?.toolId, 'file-transfer');
    assert.deepEqual(reloaded.getToolboxState().pinnedTools, ['password-vault']);
    assert.equal('pinToolboxToOverview' in reloaded.getToolboxState(), false);
    assert.equal(reloaded.getToolboxState().lastFileTransferPeerId, 'peer-win-1');

    const unpinned = reloaded.toggleToolPin('password-vault');
    assert.deepEqual(unpinned.pinnedTools, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
