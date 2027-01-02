import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const extRoot = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(extRoot, 'manifest.json'), 'utf8'));
const version = manifest.version || '0.1.0';
const outZip = resolve(
  process.argv[2] || join(tmpdir(), `agent-hub-vault-extension-store-v${version}.zip`),
);
const keepKey = process.argv.includes('--keep-key');

const stage = mkdtempSync(join(tmpdir(), 'ah-vault-ext-stage-'));
try {
  for (const rel of ['background.js', 'content.js', 'popup.html', 'popup.js', 'icons']) {
    cpSync(join(extRoot, rel), join(stage, rel), { recursive: true });
  }
  const storeManifest = { ...manifest };
  if (!keepKey) {
    // Chrome Web Store rejects new listings containing a custom manifest "key" field
    delete storeManifest.key;
  }
  writeFileSync(
    join(stage, 'manifest.json'),
    JSON.stringify(storeManifest, null, 2) + '\n',
    'utf8',
  );
  if (existsSync(outZip)) rmSync(outZip, { force: true });
  mkdirSync(resolve(outZip, '..'), { recursive: true });

  if (process.platform === 'win32') {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${join(stage, '*')}' -DestinationPath '${outZip}' -Force`,
      ],
      { stdio: 'inherit' },
    );
  } else {
    execFileSync('zip', ['-r', '-q', outZip, '.'], { cwd: stage, stdio: 'inherit' });
  }
  console.log(JSON.stringify({ ok: true, version, outZip, strippedKey: !keepKey }));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
