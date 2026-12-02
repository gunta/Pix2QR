# pix2qr on Cloudflare Workers

Wrangler imports `.wasm` files as `WebAssembly.Module`, and `init()` takes them as is.

```sh
npm install
npx wrangler deploy            # or: npx wrangler deploy --temporary (no account needed)
curl https://<your-worker>/?effort=fast                       # encode + decode a test image
curl --data-binary @payload.bin https://<your-worker>/decode > photo.avif
```

Measured on 2026-12-03 with a temporary (free plan) account: `GET /?effort=fast`
returned a 2,197 B payload that decoded back to 192×128 AVIF; `POST /decode` returned
an AVIF byte-identical to the SDK's output in Node. `effort=balanced` exceeded the free
plan's CPU limit (error 1102); raise `limits.cpu_ms` on Workers Paid for `balanced`/`max`.
Decoding is cheap on any plan.
