type WasmBytesSource =
  | URL | string // fetched (http/https) or read (file:) URL
  | ArrayBuffer | ArrayBufferView // raw wasm bytes
  | Response | Promise<Response>;

/** Where a WebAssembly module comes from. */
export type WasmSource =
  | WasmBytesSource
  | WebAssembly.Module; // e.g. Cloudflare Workers `import m from './x.wasm'`

async function readUrl(url: URL): Promise<ArrayBuffer> {
  if (url.protocol === 'file:') {
    // Kept dynamic so bundlers and browsers never resolve the Node module.
    const nodeFs = 'node:fs/promises';
    const { readFile } = await import(nodeFs) as { readFile(url: URL): Promise<Uint8Array> };
    const bytes = await readFile(url);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  return readResponse(await fetch(url));
}

async function readResponse(response: Response): Promise<ArrayBuffer> {
  if (!response.ok) throw new Error(`${response.url || 'wasm'} HTTP ${response.status}`);
  return response.arrayBuffer();
}

/** Resolve a source to wasm bytes. Strings resolve against `base`. */
export async function wasmBytes(source: WasmBytesSource, base: string | URL):
Promise<ArrayBuffer | ArrayBufferView> {
  const resolved = await source;
  if (typeof resolved === 'string' || resolved instanceof URL) return readUrl(new URL(resolved, base));
  if (resolved instanceof Response) return readResponse(resolved);
  // WebAssembly.compile takes typed arrays but not every view (DataView).
  return ArrayBuffer.isView(resolved)
    ? new Uint8Array(resolved.buffer, resolved.byteOffset, resolved.byteLength)
    : resolved;
}

/** Compile a source, resolving strings against `base`. */
export async function compileWasm(source: WasmSource, base: string | URL): Promise<WebAssembly.Module> {
  if (source instanceof WebAssembly.Module) return source;
  return WebAssembly.compile(await wasmBytes(source as WasmBytesSource, base) as BufferSource);
}
