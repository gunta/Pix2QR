import type { DecodedImage, ImageMime, ParsedOverlay, QrMatrix, Rgba } from '../../sdk/src/index.js';
import type { QrRead } from '../../sdk/src/read.js';
import { byId } from './dom.js';
import { translate, type Message } from './i18n.js';
import { type Library, payloadOf } from './library.js';
import { clipboardImage, readPhoto } from './photo-import.js';
import {
  blobToDataUrl, downloadFile, downloadPng, drawQr, nextOutputName, nextPngName,
  type OutputExtension, rgbaToPng, toPng,
} from './qr-output.js';
import type { PrintWidth, Settings } from './settings.js';
import { connectViewer } from './viewer.js';

interface ReadResult {
  photo: Blob;
  extension: OutputExtension;
  rasterBlob: Blob;
  rgba?: Rgba;
  overlay?: ParsedOverlay;
  qr?: QrMatrix;
  png?: Blob;
  enhanced: boolean;
}

const EXTENSION: Record<ImageMime, OutputExtension> = {
  'image/avif': 'avif', 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg',
};

export function connectQrImport(
  getLibrary: () => Library | undefined,
  isActive: () => boolean,
  getSettings: () => Settings,
  printQr: (canvas: HTMLCanvasElement, width: PrintWidth) => void,
) {
  const inputCard = byId('read-input');
  const controls = byId<HTMLFieldSetElement>('read-controls');
  const file = byId<HTMLInputElement>('qr-file-input');
  const selectFile = byId<HTMLButtonElement>('select-qr');
  const pasteBox = byId('paste-qr');
  const startCamera = byId<HTMLButtonElement>('start-qr-camera');
  const stopCamera = byId<HTMLButtonElement>('stop-qr-camera');
  const cameraPanel = byId('qr-camera-panel');
  const video = byId<HTMLVideoElement>('qr-camera-preview');
  const resultCard = byId('read-result');
  const rescue = byId('rescue-qr');
  const canvas = byId<HTMLCanvasElement>('rescue-canvas');
  const saveQr = byId<HTMLButtonElement>('save-rescue');
  const shareQr = byId<HTMLButtonElement>('share-rescue');
  const print = byId<HTMLButtonElement>('print-rescue');
  const enhanceDetail = byId<HTMLButtonElement>('enhance-detail');
  const status = byId('read-status');
  const resultStatus = byId('read-result-status');
  const viewer = connectViewer('read-preview', 'read-preview-error');

  let scan: AbortController | undefined;
  let cameraTimer: number | undefined;
  let stream: MediaStream | undefined;
  let result: ReadResult | undefined;
  let message: Message | null = null;

  function localize() {
    const text = message ? translate(getSettings().language, message) : '';
    status.textContent = result ? '' : text;
    resultStatus.textContent = result ? text : '';
  }

  function report(next: Message | null) {
    message = next;
    localize();
  }

  function stopScan() {
    scan?.abort();
    scan = undefined;
    window.clearTimeout(cameraTimer);
    cameraTimer = undefined;
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    video.srcObject = null;
    cameraPanel.hidden = true;
    startCamera.disabled = false;
  }

  function reset() {
    stopScan();
    result = undefined;
    file.value = '';
    viewer.clear();
    canvas.width = 0;
    canvas.height = 0;
    print.disabled = true;
    enhanceDetail.disabled = false;
    enhanceDetail.hidden = false;
    resultCard.hidden = true;
    inputCard.hidden = false;
    report(getLibrary() ? null : message);
  }

  function beginScan() {
    reset();
    scan = new AbortController();
    return scan;
  }

  async function renderPng() {
    const current = result;
    if (!current?.qr) return;
    const width = getSettings().printWidth;
    current.png = undefined;
    saveQr.disabled = true;
    shareQr.disabled = true;
    print.disabled = true;
    try {
      drawQr(canvas, current.qr, width);
      print.disabled = false;
      const png = await toPng(canvas);
      if (result !== current || width !== getSettings().printWidth) return;
      current.png = png;
      saveQr.disabled = false;
      shareQr.disabled = false;
      if (message === 'saveFailed') report(null);
    } catch {
      if (result === current && width === getSettings().printWidth) report('saveFailed');
    }
  }

  function fail(run: AbortController, error: Message) {
    if (scan !== run) return;
    stopScan();
    report(error);
    selectFile.focus();
  }

  async function showPhoto(
    lib: Library,
    image: DecodedImage,
    overlay: ParsedOverlay | undefined,
    qr: QrMatrix | undefined,
    rescueError: Message | null,
    run: AbortController,
  ) {
    let rasterBlob: Blob;
    let extension: OutputExtension;
    if (image.rgba) {
      rasterBlob = await rgbaToPng(image.rgba);
      extension = 'png';
    } else if (image.mime) {
      rasterBlob = new Blob([image.file as Uint8Array<ArrayBuffer>], { type: image.mime });
      extension = EXTENSION[image.mime];
    } else {
      throw new Error('Unsupported image format');
    }
    if (scan !== run) return;

    let photo = rasterBlob;
    let svg: SVGSVGElement | undefined;
    if (overlay && image.width && image.height) {
      const imageUrl = await blobToDataUrl(rasterBlob);
      if (scan !== run) return;
      svg = lib.renderOverlaySvg(overlay, { imageUrl, width: image.width, height: image.height });
      photo = lib.overlaySvgToBlob(svg);
      extension = 'svg';
    }

    stopScan();
    result = { photo, extension, rasterBlob, rgba: image.rgba, overlay, qr, enhanced: false };
    enhanceDetail.disabled = false;
    enhanceDetail.hidden = image.format === 6;
    if (svg) viewer.showSvg(svg);
    else viewer.show(result.photo);
    inputCard.hidden = true;
    resultCard.hidden = false;
    rescue.hidden = !qr;
    report(rescueError);
    byId('read-result-title').focus();
    void renderPng();
  }

  /** Binary QRs hold QV bytes; URL-mode QRs hold a link with QV in base42 after `#`. */
  async function acceptQr(lib: Library, run: AbortController, read: QrRead) {
    const found = payloadOf(lib, read);
    if (!found) throw new Error('Not a Pix2QR code');
    // Decoding validates the entire QV payload before it returns the image.
    const { image, overlay } = await lib.decode(found.payload);
    run.signal.throwIfAborted();
    if (!image) throw new Error('No photo in the QR code');
    let qr: QrMatrix | undefined;
    let rescueError: Message | null = 'rescueNoLevel';
    if (read.ecLevel) {
      try {
        qr = found.url ? lib.urlToQr(found.url, read.ecLevel) : lib.payloadToQr(found.payload, read.ecLevel);
        rescueError = null;
      } catch {
        rescueError = 'rescueFailed';
      }
    }
    await showPhoto(lib, image, overlay, qr, rescueError, run);
  }

  /** Show the photo of a URL-mode link. The link carries no correction level to rescue. */
  async function showLink(text: string) {
    const lib = getLibrary();
    if (!lib) return;
    const run = beginScan();
    report('readingQr');
    try {
      const { image, overlay } = await lib.decode(text);
      if (scan !== run) return;
      if (!image) throw new Error('No photo in the link');
      await showPhoto(lib, image, overlay, undefined, null, run);
    } catch {
      fail(run, 'readFailed');
    }
  }

  async function readFile(image: File, lib: Library) {
    const run = beginScan();
    report('readingQr');
    try {
      // Preserve the pixels of dense QR codes, including print-optimized PNGs.
      const pixels = await readPhoto(image, Infinity, run.signal);
      const decode = lib.createQrReader(run.signal);
      const qr = await decode(pixels);
      if (qr) await acceptQr(lib, run, qr);
      else fail(run, 'readFailed');
    } catch {
      fail(run, 'readFailed');
    }
  }

  selectFile.addEventListener('click', () => file.click());
  file.addEventListener('change', () => {
    const image = file.files?.[0];
    file.value = '';
    const lib = getLibrary();
    if (image && lib && isActive()) void readFile(image, lib);
  });

  document.addEventListener('paste', event => {
    const lib = getLibrary();
    if (!lib || !isActive() || result) return;
    const image = clipboardImage(event.clipboardData);
    const inside = event.target instanceof Node && pasteBox.contains(event.target);
    if (image || inside) event.preventDefault();
    if (image) void readFile(image, lib);
    else if (inside) report('noClipboardImage');
  });
  // The editable target opens the system paste menu on touch devices.
  pasteBox.addEventListener('beforeinput', event => event.preventDefault());
  pasteBox.addEventListener('drop', event => event.preventDefault());

  startCamera.addEventListener('click', async () => {
    const lib = getLibrary();
    if (!lib) return;
    const run = beginScan();
    const { signal } = run;
    startCamera.disabled = true;
    cameraPanel.hidden = false;
    stopCamera.focus();
    report('cameraStarting');

    try {
      // A photo QR is version 40 (185 modules with the quiet zone). Reads become
      // reliable from about 4 camera pixels per module (bench/print_scan.py), which
      // 1080p only reaches when the phone is closer than most cameras can focus.
      const opened = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 3840 }, height: { ideal: 2160 } },
        audio: false,
      });
      if (signal.aborted) {
        opened.getTracks().forEach(track => track.stop());
        return;
      }
      stream = opened;
      for (const track of stream.getVideoTracks()) {
        track.addEventListener('ended', () => fail(run, 'cameraFailed'), { once: true, signal });
      }
      video.srcObject = stream;
      await video.play();
    } catch {
      fail(run, 'cameraFailed');
      return;
    }
    if (signal.aborted) return;

    try {
      const frame = document.createElement('canvas');
      const context = frame.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Canvas is unavailable');
      signal.addEventListener('abort', () => {
        frame.width = 0;
        frame.height = 0;
      }, { once: true });
      const decode = lib.createQrReader(signal);
      report('scanningQr');

      const scanFrame = async () => {
        if (signal.aborted) return;
        try {
          if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
              video.videoWidth > 0 && video.videoHeight > 0) {
            const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight));
            const width = Math.max(1, Math.round(video.videoWidth * scale));
            const height = Math.max(1, Math.round(video.videoHeight * scale));
            if (frame.width !== width || frame.height !== height) {
              frame.width = width;
              frame.height = height;
            }
            context.drawImage(video, 0, 0, width, height);
            const qr = await decode(context.getImageData(0, 0, width, height));
            if (signal.aborted) return;
            if (qr) {
              await acceptQr(lib, run, qr);
              return;
            }
          }
          // Only schedule another frame once the current decode has finished.
          cameraTimer = window.setTimeout(() => void scanFrame(), 200);
        } catch {
          fail(run, 'readFailed');
        }
      };
      void scanFrame();
    } catch {
      fail(run, 'readFailed');
    }
  });

  for (const button of [stopCamera, byId('reset-read')]) {
    button.addEventListener('click', () => {
      reset();
      selectFile.focus();
    });
  }
  byId('save-photo').addEventListener('click', () => {
    if (result) downloadFile(result.photo, nextOutputName(result.extension));
  });
  enhanceDetail.addEventListener('click', async () => {
    const lib = getLibrary();
    const current = result;
    if (!lib || !current || current.enhanced) return;
    enhanceDetail.disabled = true;
    report('enhancingDetail');
    try {
      const source = current.rgba ?? await readPhoto(current.rasterBlob, Infinity, new AbortController().signal);
      if (result !== current) return;
      const upscaled = await lib.upscaleSr(source);
      if (result !== current) return;
      const enhancedPng = await rgbaToPng(upscaled);
      if (result !== current) return;
      if (current.overlay) {
        const imageUrl = await blobToDataUrl(enhancedPng);
        if (result !== current) return;
        const svg = lib.renderOverlaySvg(current.overlay, {
          imageUrl, width: upscaled.width, height: upscaled.height,
        });
        current.photo = lib.overlaySvgToBlob(svg);
        current.extension = 'svg';
        viewer.showSvg(svg);
      } else {
        current.photo = enhancedPng;
        current.extension = 'png';
        viewer.show(enhancedPng);
      }
      current.enhanced = true;
      enhanceDetail.hidden = true;
      report(null);
    } catch {
      if (result === current) {
        enhanceDetail.disabled = false;
        report('enhanceFailed');
      }
    }
  });
  saveQr.addEventListener('click', () => {
    if (result?.png) downloadPng(result.png);
  });
  print.addEventListener('click', () => {
    if (!result?.qr) return;
    try {
      printQr(canvas, getSettings().printWidth);
    } catch {
      report('printFailed');
    }
  });
  shareQr.addEventListener('click', async () => {
    const current = result;
    if (!current?.png) return;
    const data = { files: [new File([current.png], nextPngName(), { type: 'image/png' })] };
    if (!navigator.share || !navigator.canShare?.(data)) {
      report('shareUnavailable');
      return;
    }
    report(null);
    try {
      await navigator.share(data);
    } catch (error) {
      if (result === current && !(error instanceof DOMException && error.name === 'AbortError')) {
        report('shareFailed');
      }
    }
  });

  return {
    reset, localize, renderPng, showLink,
    enable() {
      controls.disabled = false;
      pasteBox.contentEditable = 'plaintext-only';
    },
    startupFailed() {
      report('readStartupFailed');
    },
  };
}
