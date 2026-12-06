declare const __LIB_VERSION__: string;

type Index = typeof import('../../sdk/src/index.js');
type Browser = typeof import('../../sdk/src/browser.js');

/** The versioned pix2qr library this build ships, loaded at run time. */
export type Library = Index & Browser;

export async function loadLibrary(): Promise<Library> {
  const directory = new URL(`lib/v${__LIB_VERSION__}/`, document.baseURI);
  const [index, browser] = await Promise.all(['index.js', 'browser.js'].map(name =>
    import(/* @vite-ignore */ new URL(name, directory).href)));
  return { ...index, ...browser } as Library;
}

/** The QR payload behind a read QR: binary QV bytes, or a Pix2QR URL's fragment. */
export function payloadOf(lib: Library, { bytes, text }: { bytes: Uint8Array; text: string }):
{ payload: Uint8Array; url?: string } | null {
  if (bytes[0] === 0x51 && bytes[1] === 0x56) return { payload: bytes };
  const payload = lib.urlToPayload(text);
  return payload ? { payload, url: text } : null;
}
