import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { transform } from 'esbuild';
import { defineConfig } from 'vite';
import { buildLibrary } from './scripts/build-library.mjs';

// The app loads the SDK it ships with from lib/v<SDK version>/ at run time.
const { version } = JSON.parse(readFileSync(new URL('../sdk/package.json', import.meta.url), 'utf8'));
const libraryDir = `lib/v${version}`;

export default defineConfig(({ isPreview }) => ({
  base: '/Pix2QR/',
  publicDir: '.library',
  define: { __LIB_VERSION__: JSON.stringify(version) },
  build: {
    rollupOptions: { input: ['index.html', 'app.html', 'guide.html'] },
    // Landing page images load lazily as files instead of inflating its script.
    assetsInlineLimit: 0,
  },
  plugins: [{
    name: 'pix2qr-versioned-library',
    async configResolved() {
      // Vite serves the public assets in dev and copies them during build.
      if (!isPreview) {
        await buildLibrary(version);
        await cp('public', '.library', { recursive: true });
      }
    },
  }, {
    name: 'pix2qr-offline-shell',
    apply: 'build',
    async writeBundle({ dir }, bundle) {
      const libraryAssets = (await readdir(join(dir, libraryDir)))
        .filter(name => /\.(js|wasm)$/.test(name))
        .map(name => `${libraryDir}/${name}`);
      // Everything the pages load: the bundle (pages, scripts, styles, landing page
      // images), the library, and the public files (manifest, icons).
      const assets = [
        ...Object.keys(bundle),
        ...libraryAssets,
        ...await readdir(new URL('./public', import.meta.url)),
      ].sort();
      const source = await readFile(new URL('./app/sw.ts', import.meta.url), 'utf8');
      const revision = createHash('sha256').update(source);
      const files = await Promise.all(assets.map(name => readFile(join(dir, name))));
      for (const [index, file] of files.entries()) {
        revision.update(assets[index]).update('\0').update(file);
      }
      const { code } = await transform(source, {
        loader: 'ts',
        format: 'iife',
        target: 'es2022',
        define: {
          __PRECACHE_ASSETS__: JSON.stringify(assets),
          __CACHE_REVISION__: JSON.stringify(revision.digest('hex')),
        },
      });
      await writeFile(join(dir, 'sw.js'), code);
    },
  }],
}));
