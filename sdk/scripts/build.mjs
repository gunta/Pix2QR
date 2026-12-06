// Build dist/: the core wasm (cargo), the committed AV1 and VVC wasm, the
// zxing reader wasm, one ES module bundle per entry point and declarations.
import { spawn } from 'node:child_process';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const sdk = new URL('../', import.meta.url);
const path = relative => fileURLToPath(new URL(relative, sdk));
const dist = path('dist/');

function run(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', cwd: path('.'), env });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} exited with ${signal ?? code}`));
    });
  });
}

await run('cargo', [
  'build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
  '--manifest-path', path('../core/Cargo.toml'), '--target-dir', path('.core-target'),
], {
  ...process.env,
  // The encoder import is resolved at instantiation. Every current engine has SIMD.
  RUSTFLAGS: '-C link-arg=--allow-undefined -C target-feature=+simd128',
});
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await run(process.execPath, [path('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json',
  '--outDir', dist]);
await build({
  entryPoints: ['index', 'read', 'browser', 'encode-worker', 'read-worker'].map(name => path(`src/${name}.ts`)),
  bundle: true,
  // Shared chunks keep one CoreError class across entry points. They stay next
  // to the entries, where import.meta.url finds the wasm files.
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  legalComments: 'eof',
  outdir: dist,
  logLevel: 'warning',
});
await Promise.all([
  copyFile(path('.core-target/wasm32-unknown-unknown/release/pix2qr_core.wasm'), `${dist}pix2qr_core.wasm`),
  copyFile(path('../encoders/av1/p2q_av1.wasm'), `${dist}p2q_av1.wasm`),
  copyFile(path('../encoders/vvc/p2q_vvc.wasm'), `${dist}p2q_vvc.wasm`),
  copyFile(path('../encoders/vvc/p2q_vvdec.wasm'), `${dist}p2q_vvdec.wasm`),
  copyFile(path('../encoders/sr/span_ch48_x4.f16'), `${dist}span_ch48_x4.f16`),
  copyFile(fileURLToPath(import.meta.resolve('zxing-wasm/reader/zxing_reader.wasm')), `${dist}zxing_reader.wasm`),
  copyFile(path('THIRD_PARTY_NOTICES'), `${dist}THIRD_PARTY_NOTICES`),
]);
