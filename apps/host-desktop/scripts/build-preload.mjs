import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';

const outDir = resolve(import.meta.dirname, '../dist-preload/preload');
const source = resolve(import.meta.dirname, '../src');
mkdirSync(outDir, { recursive: true });
const styles = readFileSync(resolve(source, 'renderer/styles.css'), 'utf8');
const rescueCss = styles
  .split('/* Renderer crash rescue screen */')[1]
  ?.split('/* End rescue screen */')[0];
if (!rescueCss || !styles.includes('/* End rescue screen */'))
  throw new Error('Missing rescue styles');
const icon = readFileSync(resolve(source, 'renderer/assets/agent-hub-icon.png')).toString('base64');

// Independent builds: sandboxed preloads cannot require shared chunks or the renderer bundle.
for (const entry of ['index', 'rescue', 'quick-fill']) {
  await build({
    configFile: false,
    logLevel: 'warn',
    define:
      entry === 'rescue'
        ? {
            RESCUE_CSS: JSON.stringify(rescueCss),
            RESCUE_ICON: JSON.stringify('data:image/png;base64,' + icon),
          }
        : {},
    build: {
      outDir,
      emptyOutDir: entry === 'index',
      sourcemap: false,
      ssr: resolve(source, 'preload', entry + '.ts'),
      rollupOptions: {
        external: ['electron'],
        output: { format: 'cjs', entryFileNames: entry + '.cjs' },
      },
    },
  });
}
