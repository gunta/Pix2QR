// init() sources and other runtimes, each in its own process because init()
// is idempotent within one.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dist } from './helpers.mjs';

const run = promisify(execFile);
const smoke = fileURLToPath(new URL('smoke.mjs', import.meta.url));

async function node(source) {
  const script = `
    import { readFileSync } from 'node:fs';
    const sdk = await import(${JSON.stringify(new URL('index.js', dist).href)});
    const url = name => new URL(name, ${JSON.stringify(dist.href)});
    const bytes = name => readFileSync(url(name));
    ${source}
    const data = new Uint8Array(32 * 24 * 4).fill(128);
    const { payload } = await sdk.encode({ data, width: 32, height: 24 }, { effort: 'fast' });
    const { image } = await sdk.decode(payload);
    console.log(JSON.stringify({ width: image.width, height: image.height }));
  `;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script]);
  return JSON.parse(stdout);
}

test('init accepts every WasmSource kind', async () => {
  const sources = {
    'default URLs': 'await sdk.init();',
    'file URLs': "await sdk.init({ core: url('pix2qr_core.wasm'), av1: url('p2q_av1.wasm') });",
    'URL strings': "await sdk.init({ core: url('pix2qr_core.wasm').href, av1: url('p2q_av1.wasm').href });",
    'ArrayBuffer and view': `const core = bytes('pix2qr_core.wasm');
      await sdk.init({ core: core.buffer.slice(core.byteOffset, core.byteOffset + core.length),
        av1: new DataView(bytes('p2q_av1.wasm').buffer) });`,
    'WebAssembly.Module': `await sdk.init({ core: new WebAssembly.Module(bytes('pix2qr_core.wasm')),
      av1: await WebAssembly.compile(bytes('p2q_av1.wasm')) });`,
    'Response and Promise<Response>': `await sdk.init({ core: new Response(bytes('pix2qr_core.wasm')),
      av1: Promise.resolve(new Response(bytes('p2q_av1.wasm'))) });`,
    'a retry after a failed init': `await sdk.init({ core: url('missing.wasm') }).then(
        () => { throw new Error('expected a failure'); }, () => {});
      await sdk.init({ core: bytes('pix2qr_core.wasm') });
      await sdk.init({ core: url('missing.wasm') }); // idempotent once ready`,
  };
  await Promise.all(Object.entries(sources).map(async ([name, source]) => {
    assert.deepEqual(await node(source), { width: 32, height: 24 }, name);
  }));
});

for (const [runtime, args] of [['deno', ['run', '--allow-read', smoke]], ['bun', [smoke]]]) {
  const available = await run(runtime, ['--version']).then(() => true, () => false);
  test(`${runtime} encodes and decodes a URL-mode photo`, { skip: !available && `${runtime} not installed` },
    async () => {
      const { stdout } = await run(runtime, args);
      assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)),
        { ok: true, width: 64, height: 48, bytes: JSON.parse((await run(process.execPath, [smoke])).stdout).bytes });
    });
}

// Cloudflare Workers (workerd through Miniflare): the wasm files are imported
// as modules and handed to init(). Set MINIFLARE to a miniflare package path
// when it is not installed here.
const miniflare = (() => {
  try {
    return createRequire(import.meta.url)(process.env.MINIFLARE ?? 'miniflare');
  } catch {
    return null;
  }
})();
test('Cloudflare Workers encode and decode with imported wasm modules',
  { skip: !miniflare && 'miniflare not installed (set MINIFLARE)' }, async () => {
    const root = fileURLToPath(dist);
    const worker = `
      import core from './pix2qr_core.wasm';
      import av1 from './p2q_av1.wasm';
      import { decode, encode, init } from './index.js';
      export default {
        async fetch() {
          await init({ core, av1 });
          const data = new Uint8Array(32 * 24 * 4).fill(128);
          const { text, image } = await encode({ data, width: 32, height: 24 },
            { effort: 'fast', url: 'https://example.test/' });
          const decoded = await decode(text);
          return Response.json({ width: decoded.image.width, height: decoded.image.height, chroma: image.chroma });
        },
      };`;
    const modules = [{ type: 'ESModule', path: `${root}cf-worker.mjs`, contents: worker },
      ...readdirSync(root).filter(name => /\.(js|wasm)$/.test(name)).map(name => ({
        type: name.endsWith('.wasm') ? 'CompiledWasm' : 'ESModule',
        path: `${root}${name}`,
        contents: readFileSync(`${root}${name}`),
      }))];
    const { Miniflare, convertV4MiniflareOptions = options => options } = miniflare;
    const mf = new Miniflare(convertV4MiniflareOptions({ modules, modulesRoot: root, compatibilityDate: '2026-09-01' }));
    try {
      const response = await mf.dispatchFetch('http://localhost/');
      assert.deepEqual(await response.json(), { width: 32, height: 24, chroma: '420' });
    } finally {
      await mf.dispose();
    }
  });
