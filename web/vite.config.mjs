import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { buildLibrary } from './scripts/build-library.mjs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig(({ isPreview }) => ({
  base: './',
  publicDir: '.library',
  define: { __LIB_VERSION__: JSON.stringify(version) },
  plugins: [{
    name: 'pix2qr-versioned-library',
    async configResolved() {
      // Vite serves the public assets in dev and copies them during build.
      if (!isPreview) await buildLibrary(version);
    },
  }],
}));
