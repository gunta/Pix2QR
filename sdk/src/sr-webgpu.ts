// Zero-dependency WebGPU WGSL inference for fused SPAN-ch48 x4 (P2SR v1 FP16 weights).
// Uses standard WGSL f32 compute shaders (zero f16-extension requirement, works on every WebGPU adapter).

const CH = 48;
const BLOCKS = 6;
const SCALE = 4;
const MEAN = [0.4488 * 255.0, 0.4371 * 255.0, 0.4040 * 255.0];

// Minimal WebGPU type aliases so SDK builds cleanly without @webgpu/types.
interface GpuLike {
  requestAdapter(): Promise<GpuAdapterLike | null>;
}
interface GpuAdapterLike {
  requestDevice(): Promise<GpuDeviceLike>;
}
interface GpuDeviceLike {
  createBuffer(desc: { size: number; usage: number; mappedAtCreation?: boolean }): GpuBufferLike;
  createShaderModule(desc: { code: string }): unknown;
  createComputePipeline(desc: unknown): GpuPipelineLike;
  createBindGroup(desc: unknown): unknown;
  createCommandEncoder(): GpuEncoderLike;
  queue: {
    writeBuffer(buf: GpuBufferLike, offset: number, data: ArrayBufferView): void;
    submit(cmds: unknown[]): void;
  };
}
interface GpuBufferLike {
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  mapAsync(mode: number): Promise<void>;
  destroy(): void;
}
interface GpuPipelineLike {
  getBindGroupLayout(index: number): unknown;
}
interface GpuEncoderLike {
  beginComputePass(): {
    setPipeline(p: GpuPipelineLike): void;
    setBindGroup(idx: number, bg: unknown): void;
    dispatchWorkgroups(x: number, y?: number, z?: number): void;
    end(): void;
  };
  copyBufferToBuffer(src: GpuBufferLike, sOff: number, dst: GpuBufferLike, dOff: number, size: number): void;
  finish(): unknown;
}

const GPUBuf = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
};

function f16ToF32(bits: number): number {
  const sign = (bits >>> 15) ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x3ff;
  if (exp === 0) return sign * (mant * 2 ** -24);
  if (exp === 31) return mant ? NaN : sign * Infinity;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

interface ParsedLayer {
  w: Float32Array;
  b: Float32Array;
}

function parseP2sr(bytes: Uint8Array): ParsedLayer[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 16 || bytes[0] !== 0x50 || bytes[1] !== 0x32 || bytes[2] !== 0x53 || bytes[3] !== 0x52) {
    throw new Error('Invalid P2SR weights');
  }
  const version = view.getUint32(4, true);
  const scale = view.getUint32(8, true);
  const ch = view.getUint32(12, true);
  if (version !== 1 || scale !== SCALE || ch !== CH) throw new Error('Unsupported P2SR header');

  let at = 16;
  const readLayer = (inC: number, k: number): ParsedLayer => {
    const wLen = CH * inC * k * k;
    const w = new Float32Array(wLen);
    for (let i = 0; i < wLen; i++, at += 2) w[i] = f16ToF32(view.getUint16(at, true));
    const b = new Float32Array(CH);
    for (let i = 0; i < CH; i++, at += 4) b[i] = view.getFloat32(at, true);
    return { w, b };
  };

  const layers: ParsedLayer[] = [readLayer(3, 3)];
  for (let b = 0; b < BLOCKS * 3; b++) layers.push(readLayer(CH, 3));
  layers.push(readLayer(CH, 3)); // conv_2
  layers.push(readLayer(CH * 4, 1)); // conv_cat
  layers.push(readLayer(CH, 3)); // upsampler.0
  return layers;
}

const WGSL_CONV3X3 = /* wgsl */ `
struct Params { w: u32, h: u32, in_c: u32, act: u32 };
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> inp: array<f32>;
@group(0) @binding(2) var<storage, read> weight: array<f32>;
@group(0) @binding(3) var<storage, read> bias: array<f32>;
@group(0) @binding(4) var<storage, read_write> out: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  let oc = gid.z;
  if (x >= p.w || y >= p.h || oc >= 48u) { return; }
  var acc: f32 = bias[oc];
  let wBase = oc * p.in_c * 9u;
  for (var ic: u32 = 0u; ic < p.in_c; ic = ic + 1u) {
    let wIc = wBase + ic * 9u;
    for (var ky: i32 = -1; ky <= 1; ky = ky + 1) {
      let ny = i32(y) + ky;
      if (ny < 0 || ny >= i32(p.h)) { continue; }
      for (var kx: i32 = -1; kx <= 1; kx = kx + 1) {
        let nx = i32(x) + kx;
        if (nx < 0 || nx >= i32(p.w)) { continue; }
        let idx = (u32(ny) * p.w + u32(nx)) * p.in_c + ic;
        let kIdx = u32((ky + 1) * 3 + (kx + 1));
        acc = fma(inp[idx], weight[wIc + kIdx], acc);
      }
    }
  }
  if (p.act == 1u) {
    acc = acc / (1.0 + exp(-acc));
  }
  out[(y * p.w + x) * 48u + oc] = acc;
}
`;

const WGSL_SPAB_GATE = /* wgsl */ `
struct Params { n: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> t3: array<f32>;
@group(0) @binding(2) var<storage, read_write> cur: array<f32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= p.n) { return; }
  let v = t3[i];
  cur[i] = (v + cur[i]) * (1.0 / (1.0 + exp(-v)) - 0.5);
}
`;

const WGSL_CONV1X1_CAT4 = /* wgsl */ `
struct Params { pixels: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> a: array<f32>;
@group(0) @binding(2) var<storage, read> b: array<f32>;
@group(0) @binding(3) var<storage, read> c: array<f32>;
@group(0) @binding(4) var<storage, read> d: array<f32>;
@group(0) @binding(5) var<storage, read> weight: array<f32>;
@group(0) @binding(6) var<storage, read> bias: array<f32>;
@group(0) @binding(7) var<storage, read_write> out: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pix = gid.x;
  let oc = gid.y;
  if (pix >= p.pixels || oc >= 48u) { return; }
  var acc: f32 = bias[oc];
  let base = pix * 48u;
  let wBase = oc * 192u;
  for (var ic: u32 = 0u; ic < 48u; ic = ic + 1u) {
    acc = fma(a[base + ic], weight[wBase + ic], acc);
    acc = fma(b[base + ic], weight[wBase + 48u + ic], acc);
    acc = fma(c[base + ic], weight[wBase + 96u + ic], acc);
    acc = fma(d[base + ic], weight[wBase + 144u + ic], acc);
  }
  out[base + oc] = acc;
}
`;

export interface WebGpuSpanRunner {
  upscale(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): Promise<Uint8Array<ArrayBuffer>>;
}

export async function createWebGpuSpanRunner(weightsBytes: Uint8Array): Promise<WebGpuSpanRunner | null> {
  const gpu = (globalThis.navigator as { gpu?: GpuLike } | undefined)?.gpu;
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter();
  if (!adapter) return null;
  const device = await adapter.requestDevice();

  const layers = parseP2sr(weightsBytes);
  const upload = (arr: Float32Array): GpuBufferLike => {
    const buf = device.createBuffer({ size: arr.byteLength, usage: GPUBuf.STORAGE | GPUBuf.COPY_DST });
    device.queue.writeBuffer(buf, 0, arr);
    return buf;
  };
  const gpuLayers = layers.map(l => ({ w: upload(l.w), b: upload(l.b) }));

  const pipeConv = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_CONV3X3 }), entryPoint: 'main' },
  });
  const pipeGate = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_SPAB_GATE }), entryPoint: 'main' },
  });
  const pipeCat = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_CONV1X1_CAT4 }), entryPoint: 'main' },
  });

  const makeUniform = (a: number, b: number, c: number, d: number) => {
    const u = device.createBuffer({ size: 16, usage: GPUBuf.UNIFORM | GPUBuf.COPY_DST });
    device.queue.writeBuffer(u, 0, new Uint32Array([a, b, c, d]));
    return u;
  };

  return {
    async upscale(rgba, width, height) {
      const pixels = width * height;
      const featBytes = pixels * CH * 4;
      const inData = new Float32Array(pixels * 3);
      for (let p = 0; p < pixels; p++) {
        inData[p * 3] = rgba[p * 4] - MEAN[0];
        inData[p * 3 + 1] = rgba[p * 4 + 1] - MEAN[1];
        inData[p * 3 + 2] = rgba[p * 4 + 2] - MEAN[2];
      }

      const bIn = upload(inData);
      const allocFeat = () => device.createBuffer({ size: featBytes, usage: GPUBuf.STORAGE | GPUBuf.COPY_SRC | GPUBuf.COPY_DST });
      const bC1 = allocFeat();
      const bCur = allocFeat();
      const bT1 = allocFeat();
      const bT2 = allocFeat();
      const bT3 = allocFeat();
      const bB1 = allocFeat();
      const bB6C1 = allocFeat();
      const bRead = device.createBuffer({ size: featBytes, usage: GPUBuf.COPY_DST | GPUBuf.MAP_READ });

      const uConvIn = makeUniform(width, height, 3, 0);
      const uConvSilu = makeUniform(width, height, CH, 1);
      const uConvLin = makeUniform(width, height, CH, 0);
      const uGate = makeUniform(pixels * CH, 0, 0, 0);
      const uCat = makeUniform(pixels, 0, 0, 0);

      const wx = Math.ceil(width / 8);
      const wy = Math.ceil(height / 8);
      const enc = device.createCommandEncoder();

      const runConv = (uBuf: GpuBufferLike, src: GpuBufferLike, layerIdx: number, dst: GpuBufferLike) => {
        const bg = device.createBindGroup({
          layout: pipeConv.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uBuf } },
            { binding: 1, resource: { buffer: src } },
            { binding: 2, resource: { buffer: gpuLayers[layerIdx].w } },
            { binding: 3, resource: { buffer: gpuLayers[layerIdx].b } },
            { binding: 4, resource: { buffer: dst } },
          ],
        });
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeConv);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(wx, wy, CH);
        pass.end();
      };

      const runGate = (t3: GpuBufferLike, cur: GpuBufferLike) => {
        const bg = device.createBindGroup({
          layout: pipeGate.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uGate } },
            { binding: 1, resource: { buffer: t3 } },
            { binding: 2, resource: { buffer: cur } },
          ],
        });
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeGate);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(Math.ceil((pixels * CH) / 256));
        pass.end();
      };

      try {
        runConv(uConvIn, bIn, 0, bC1);
        enc.copyBufferToBuffer(bC1, 0, bCur, 0, featBytes);

        for (let b = 0; b < BLOCKS; b++) {
          const base = 1 + b * 3;
          runConv(uConvSilu, bCur, base, bT1);
          if (b === BLOCKS - 1) enc.copyBufferToBuffer(bT1, 0, bB6C1, 0, featBytes);
          runConv(uConvSilu, bT1, base + 1, bT2);
          runConv(uConvLin, bT2, base + 2, bT3);
          runGate(bT3, bCur);
          if (b === 0) enc.copyBufferToBuffer(bCur, 0, bB1, 0, featBytes);
        }

        // conv_2 -> bT1
        runConv(uConvLin, bCur, 19, bT1);
        // conv_cat(c1, conv_2, b1_out, b6_c1) -> bT2
        {
          const bg = device.createBindGroup({
            layout: pipeCat.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: uCat } },
              { binding: 1, resource: { buffer: bC1 } },
              { binding: 2, resource: { buffer: bT1 } },
              { binding: 3, resource: { buffer: bB1 } },
              { binding: 4, resource: { buffer: bB6C1 } },
              { binding: 5, resource: { buffer: gpuLayers[20].w } },
              { binding: 6, resource: { buffer: gpuLayers[20].b } },
              { binding: 7, resource: { buffer: bT2 } },
            ],
          });
          const pass = enc.beginComputePass();
          pass.setPipeline(pipeCat);
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(Math.ceil(pixels / 64), CH);
          pass.end();
        }
        // upsampler.0 -> bT3
        runConv(uConvLin, bT2, 21, bT3);
        enc.copyBufferToBuffer(bT3, 0, bRead, 0, featBytes);
        device.queue.submit([enc.finish()]);

        await bRead.mapAsync(GPUBuf.MAP_READ);
        const feat = new Float32Array(bRead.getMappedRange().slice(0));
        bRead.unmap();

        const outW = width * SCALE;
        const outH = height * SCALE;
        const out = new Uint8Array(new ArrayBuffer(outW * outH * 4));
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const fOff = (y * width + x) * CH;
            for (let dy = 0; dy < SCALE; dy++) {
              const oy = y * SCALE + dy;
              for (let dx = 0; dx < SCALE; dx++) {
                const ox = x * SCALE + dx;
                const dst = (oy * outW + ox) * 4;
                const sub = dy * SCALE + dx;
                const r = feat[fOff + sub];
                const g = feat[fOff + 16 + sub];
                const b = feat[fOff + 32 + sub];
                out[dst] = Math.max(0, Math.min(255, Math.floor((r < 0 ? 0 : r > 1 ? 1 : r) * 255 + 0.5)));
                out[dst + 1] = Math.max(0, Math.min(255, Math.floor((g < 0 ? 0 : g > 1 ? 1 : g) * 255 + 0.5)));
                out[dst + 2] = Math.max(0, Math.min(255, Math.floor((b < 0 ? 0 : b > 1 ? 1 : b) * 255 + 0.5)));
                out[dst + 3] = 255;
              }
            }
          }
        }
        return out;
      } finally {
        for (const buf of [bIn, bC1, bCur, bT1, bT2, bT3, bB1, bB6C1, bRead, uConvIn, uConvSilu, uConvLin, uGate, uCat]) {
          buf.destroy();
        }
      }
    },
  };
}
