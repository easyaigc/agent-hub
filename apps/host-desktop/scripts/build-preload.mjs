import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';

const outDir = resolve(import.meta.dirname, '../dist-preload/preload');
mkdirSync(outDir, { recursive: true });

await build({
  configFile: false,
  logLevel: 'warn',
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    ssr: resolve(import.meta.dirname, '../src/preload/index.ts'),
    rollupOptions: {
      external: ['electron'],
      output: {
        format: 'cjs',
        entryFileNames: 'index.cjs',
      },
    },
  },
});
