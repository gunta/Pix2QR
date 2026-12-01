export async function loadWasm(url: URL): Promise<ArrayBuffer> {
  if (url.protocol === 'file:') {
    // Kept dynamic so the browser bundle can also be imported by Node.
    const nodeFs = 'node:fs/promises';
    const { readFile } = await import(nodeFs) as {
      readFile(url: URL): Promise<Uint8Array>;
    };
    return new Uint8Array(await readFile(url)).buffer;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url.pathname} HTTP ${response.status}`);
  return response.arrayBuffer();
}
