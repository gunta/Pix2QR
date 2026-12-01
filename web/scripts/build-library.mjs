import { spawn } from 'node:child_process';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { build } from 'esbuild';

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} exited with ${signal ?? code}`));
    });
  });
}

export async function buildLibrary(version) {
  await run('npm', ['run', 'build:wasm']);
  const outdir = `.library/lib/v${version}`;
  await rm('.library', { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });
  await run(process.execPath, [
    'node_modules/typescript/bin/tsc', '-p', 'tsconfig.lib.json', '--outDir', outdir,
  ]);
  await build({
    entryPoints: ['lib/index.ts', 'lib/encode-worker.ts', 'lib/read-worker.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    legalComments: 'eof',
    outdir,
  });
  await Promise.all([
    copyFile('.core-target/wasm32-unknown-unknown/release/pix2qr_core.wasm',
      `${outdir}/pix2qr_core.wasm`),
    copyFile('node_modules/@jsquash/avif/codec/enc/avif_enc.wasm', `${outdir}/avif_enc.wasm`),
    copyFile(new URL(import.meta.resolve('zxing-wasm/reader/zxing_reader.wasm')),
      `${outdir}/zxing_reader.wasm`),
    copyFile('THIRD_PARTY_NOTICES', `${outdir}/THIRD_PARTY_NOTICES`),
  ]);
}
