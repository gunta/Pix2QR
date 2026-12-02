import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';

const sdk = new URL('../../sdk/', import.meta.url);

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

/** Build the pix2qr SDK and stage its dist/ as the versioned library. */
export async function buildLibrary(version) {
  const prefix = ['--prefix', new URL(sdk).pathname];
  if (!existsSync(new URL('node_modules/', sdk))) await run('npm', ['ci', ...prefix]);
  await run('npm', ['run', 'build', ...prefix]);
  const outdir = `.library/lib/v${version}`;
  await rm('.library', { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });
  await cp(new URL('dist/', sdk), outdir, { recursive: true });
}
