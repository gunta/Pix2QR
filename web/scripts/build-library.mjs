import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const sdk = new URL('../../sdk/', import.meta.url);

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} exited with ${signal ?? code}`));
    });
  });
}

/** Build the pix2qr SDK and stage its dist/ as the versioned library. */
export async function buildLibrary(version) {
  const inSdk = { cwd: fileURLToPath(sdk) };
  // vite build sets NODE_ENV=production, which would skip the SDK's build tools.
  if (!existsSync(new URL('node_modules/', sdk))) await run('npm', ['ci', '--include=dev'], inSdk);
  await run('npm', ['run', 'build'], inSdk);
  const outdir = `.library/lib/v${version}`;
  await rm('.library', { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });
  await cp(new URL('dist/', sdk), outdir, { recursive: true });
}
