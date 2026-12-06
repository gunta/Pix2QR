// Runtime smoke test: node, deno run --allow-read, or bun.
// Prints one JSON line. Uses only the package API and web-standard globals.
const sdk = await import(new URL('../dist/index.js', import.meta.url).href);
const width = 64;
const height = 48;
const data = new Uint8Array(width * height * 4);
for (let at = 0; at < data.length; at += 4) {
  const x = (at / 4) % width;
  const y = Math.floor(at / 4 / width);
  data.set([x * 4, y * 5, (x ^ y) & 8 ? 220 : 40, 255], at);
}
const { payload, image, text } = await sdk.encode({ data, width, height },
  { effort: 'fast', url: 'https://example.test/' });
const decoded = await sdk.decode(text);
const ok = decoded.image.width === image.width && decoded.image.height === image.height &&
  decoded.payload.length === payload.length && decoded.payload.every((byte, at) => byte === payload[at]);
console.log(JSON.stringify({ ok, width: image.width, height: image.height, bytes: payload.length }));
