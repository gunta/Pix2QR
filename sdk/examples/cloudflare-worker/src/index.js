// The pix2qr SDK on Cloudflare Workers. Wrangler imports .wasm files as
// WebAssembly.Module, which init() accepts directly.
//   GET  /            encode a generated test image, decode it back, report JSON
//   POST /decode      body = QV payload bytes -> the photo as image/avif
import { init, encode, decode } from 'pix2qr';
import core from 'pix2qr/pix2qr_core.wasm';
import av1 from 'pix2qr/p2q_av1.wasm';

const ready = init({ core, av1 });

/** A 192x128 gradient with a disc, so the encoder has edges and flat areas. */
function testImage(width = 192, height = 128) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      const inDisc = (x - 120) ** 2 + (y - 64) ** 2 < 40 ** 2;
      data[i] = inDisc ? 230 : (x * 255) / width;
      data[i + 1] = inDisc ? 80 : (y * 255) / height;
      data[i + 2] = inDisc ? 60 : 160;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

export default {
  async fetch(request) {
    await ready;
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/decode') {
      const { image } = await decode(new Uint8Array(await request.arrayBuffer()));
      if (!image) return new Response('no image section', { status: 422 });
      return new Response(image.file, { headers: { 'content-type': image.mime } });
    }
    const effort = url.searchParams.get('effort') ?? 'fast';
    const started = Date.now();
    const encoded = await encode(testImage(), { ecLevel: 'M', effort });
    const encodeMs = Date.now() - started;
    const decoded = await decode(encoded.payload);
    return Response.json({
      runtime: 'Cloudflare Workers',
      effort,
      encodeMs,
      payloadBytes: encoded.payload.length,
      image: { width: encoded.image.width, height: encoded.image.height,
        chroma: encoded.image.chroma, score: Number(encoded.image.score.toFixed(2)) },
      qrVersion: encoded.qr.version,
      decoded: { format: decoded.image?.format, width: decoded.image?.width,
        height: decoded.image?.height, mime: decoded.image?.mime, bytes: decoded.image?.file.length },
    });
  },
};
