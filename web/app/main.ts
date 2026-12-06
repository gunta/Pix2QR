import type { Chroma, EncodeResult, OverlayLayout, QrMatrix, Rgba } from '../../sdk/src/index.js';
import { byId } from './dom.js';
import { type Message, translate, translatePage } from './i18n.js';
import { type Library, loadLibrary } from './library.js';
import { connectOverlayEditor } from './overlay-editor.js';
import { connectPhotoImport, readPhoto, SOURCE_EDGE } from './photo-import.js';
import { cameraReadable, connectPrint } from './print.js';
import { connectQrImport } from './qr-import.js';
import { blobToDataUrl, downloadFile, downloadPng, drawQr, nextOutputName, nextPngName, rgbaToPng, toPng } from './qr-output.js';
import { connectSettings } from './settings.js';
import { connectViewer } from './viewer.js';
import './style.css';

type Screen = 'create' | 'read';

interface Result {
  qr: QrMatrix;
  quietZone?: number;
  details: {
    format: number;
    width: number;
    height: number;
    chroma: Chroma;
    score: number;
    payloadBytes: number;
    capacity: number;
    url: boolean;
  };
  png?: Blob;
  svgBlob?: Blob;
}

const CHROMA_LABEL: Record<Chroma, string> = { 420: '4:2:0', 444: '4:4:4', 400: '4:0:0' };
const CODEC_LABEL: Record<number, string> = { 4: 'AV1', 5: 'VVC', 6: 'SVG' };

const tabs = {
  create: byId<HTMLButtonElement>('create-tab'),
  read: byId<HTMLButtonElement>('read-tab'),
};
const create = byId('create-screen');
const read = byId('read-screen');
const importCard = byId('drop-zone');
const importControls = byId<HTMLFieldSetElement>('import-controls');
const progress = byId('progress');
const resultCard = byId('result');
const resultTitle = byId('result-title');
const capacity = byId<HTMLMeterElement>('capacity');
const canvas = byId<HTMLCanvasElement>('qr');
const save = byId<HTMLButtonElement>('save');
const saveSvg = byId<HTMLButtonElement>('save-svg');
const share = byId<HTMLButtonElement>('share');
const copy = byId<HTMLButtonElement>('copy');
const print = byId<HTMLButtonElement>('print');
const status = byId('status');
const progressStatus = byId('progress-status');
const outputStatus = byId('output-status');
const viewer = connectViewer('avif-preview', 'preview-error');
const printQr = connectPrint();

let screen: Screen = 'create';
let message: Message | null = null;
let library: Library | undefined;
let job: AbortController | undefined;
let result: Result | undefined;
/** Payload budget of the encode in progress or shown. */
let budget = 0;
let cancelImport: (() => void) | undefined;

let settings = connectSettings(updated => {
  const layoutChanged = updated.printWidth !== settings.printWidth || updated.paperMargin !== settings.paperMargin;
  settings = updated;
  localize();
  if (layoutChanged) {
    void renderPng();
    void reader.renderPng();
  }
});
const reader = connectQrImport(() => library, () => screen === 'read', () => settings, printQr);
const editor = connectOverlayEditor(
  () => library,
  () => settings.language,
  ({ photo, overlay }) => {
    if (library) void runEncode(photo, library, overlay);
  },
  () => reset(),
);
localize();

function showStatus(next: Message | null) {
  message = next;
  const text = next ? translate(settings.language, next) : '';
  const target = result ? outputStatus : job ? progressStatus : status;
  for (const region of [status, progressStatus, outputStatus]) {
    const content = region === target ? text : '';
    if (region.textContent !== content) region.textContent = content;
  }
}

function localize() {
  const { language } = settings;
  translatePage(language);
  reader.localize();
  editor.localize();
  showStatus(message);
  if (!result) return;

  const { details } = result;
  const formatter = new Intl.NumberFormat(language);
  const count = translate(language, 'byteCount', {
    used: formatter.format(details.payloadBytes), max: formatter.format(details.capacity),
  });
  capacity.max = details.capacity;
  capacity.value = details.payloadBytes;
  capacity.setAttribute('aria-valuetext', count);
  byId('byte-count').textContent = count;
  byId('fit-details').textContent = translate(language, 'fitDetails', {
    width: details.width, height: details.height,
    codec: CODEC_LABEL[details.format] ?? `#${details.format}`,
    chroma: CHROMA_LABEL[details.chroma],
    score: new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(details.score),
  });
  byId('grayscale-applied').hidden = details.chroma !== '400';
  byId('url-mode-applied').hidden = !details.url;
}

function enableExports(ready: boolean) {
  save.disabled = !ready;
  share.disabled = !ready;
  copy.disabled = !ready;
}

async function renderPng() {
  if (!result) return;
  const current = result;
  const width = settings.printWidth;
  current.png = undefined;
  enableExports(false);
  saveSvg.hidden = true;
  print.disabled = true;

  try {
    drawQr(canvas, current.qr, width, current.quietZone);
    print.disabled = false;
    const png = await toPng(canvas);
    if (result !== current || width !== settings.printWidth) return;
    current.png = png;
    enableExports(true);
    if (message === 'saveFailed') showStatus(null);
  } catch {
    if (result === current && width === settings.printWidth) showStatus('saveFailed');
  }
}

function reset() {
  cancelImport?.();
  editor.close();
  job?.abort();
  job = undefined;
  result = undefined;
  viewer.clear();
  canvas.width = 0;
  canvas.height = 0;
  enableExports(false);
  saveSvg.hidden = true;
  print.disabled = true;
  progress.hidden = true;
  resultCard.hidden = true;
  importCard.hidden = false;
  showStatus(library ? null : message);
}

function openScreen(next: Screen) {
  if (screen === next) return;
  reset();
  reader.reset();
  screen = next;
  const creating = next === 'create';
  create.hidden = !creating;
  read.hidden = creating;
  byId('create-settings').hidden = !creating;
  for (const name of ['create', 'read'] as const) {
    tabs[name].setAttribute('aria-selected', String(next === name));
    tabs[name].tabIndex = next === name ? 0 : -1;
  }
}

for (const name of ['create', 'read'] as const) {
  tabs[name].addEventListener('click', () => openScreen(name));
  tabs[name].addEventListener('keydown', event => {
    const other = name === 'create' ? 'read' : 'create';
    const target = event.key === 'Home' ? 'create' : event.key === 'End' ? 'read'
      : event.key === 'ArrowRight' || event.key === 'ArrowLeft' ? other : null;
    if (!target) return;
    event.preventDefault();
    openScreen(target);
    tabs[target].focus();
  });
}

async function showResult({ qr, image, avif, rgba, svg, overlay, payload, text }: EncodeResult, lib: Library, quietZone: number) {
  const rasterBlob = avif
    ? new Blob([avif as Uint8Array<ArrayBuffer>], { type: 'image/avif' })
    : (rgba ? await rgbaToPng(rgba) : undefined);
  let svgBlob: Blob | undefined;
  let mountedSvg: SVGSVGElement | undefined;
  if (svg) {
    svgBlob = new Blob([svg], { type: 'image/svg+xml' });
  } else if (overlay && rasterBlob) {
    const imageUrl = await blobToDataUrl(rasterBlob);
    mountedSvg = lib.renderOverlaySvg(overlay, { imageUrl, width: image.width, height: image.height });
    svgBlob = lib.overlaySvgToBlob(mountedSvg);
  }
  result = {
    qr,
    quietZone,
    details: {
      format: image.format, width: image.width, height: image.height, chroma: image.chroma, score: image.score,
      payloadBytes: payload.length, capacity: budget, url: text !== undefined,
    },
    svgBlob,
  };
  progress.hidden = true;
  resultCard.hidden = false;
  saveSvg.hidden = !svgBlob;
  if (mountedSvg) {
    viewer.showSvg(mountedSvg);
  } else if (svgBlob) {
    viewer.show(svgBlob);
  } else if (rasterBlob) {
    viewer.show(rasterBlob);
  }
  showStatus(null);
  localize();
  resultTitle.focus();
  void renderPng();
}

/** Links in URL-mode QR codes open this app, which reads the photo from `#`. */
function appUrl(): string {
  return new URL('./', document.baseURI).href;
}

async function encodeSource(source: Blob | Rgba, lib: Library) {
  reset();
  const controller = new AbortController();
  job = controller;
  const { urlMode, layeredEditor, ecLevel, printWidth, paperMargin } = settings;
  const url = urlMode ? appUrl() : undefined;
  const print = cameraReadable(printWidth, paperMargin);
  const maxBytes = lib.maxBytesFor({ ...print, ecLevel, url }).maxBytes;
  importCard.hidden = true;
  progress.hidden = false;
  byId('cancel-encode').focus();
  showStatus('preparing');
  let photo: Rgba;
  try {
    photo = source instanceof Blob ? await readPhoto(source, SOURCE_EDGE, controller.signal) : source;
  } catch {
    if (job === controller) showFailure('importFailed');
    return;
  }
  if (job !== controller) return;
  if (layeredEditor) {
    job = undefined;
    progress.hidden = true;
    showStatus(null);
    await editor.open(photo, maxBytes);
    return;
  }
  void runEncode(photo, lib, undefined, controller);
}

async function runEncode(photo: Rgba, lib: Library, overlay?: OverlayLayout, existing?: AbortController) {
  const controller = existing ?? new AbortController();
  job = controller;
  const { urlMode, svgOnly, effort, vvc, paperMargin, grayscale, ecLevel, printWidth } = settings;
  const url = urlMode ? appUrl() : undefined;
  const print = cameraReadable(printWidth, paperMargin);
  // Phones read a printed code by module size, so the print width sets the budget.
  const maxBytes = lib.maxBytesFor({ ...print, ecLevel, url }).maxBytes;
  budget = maxBytes;
  importCard.hidden = true;
  progress.hidden = false;
  byId('cancel-encode').focus();
  showStatus('encoding');
  // This handler releases the input as soon as the worker has its copy.
  void finishEncoding(lib.encodeInWorker(photo, {
    grayscale, ecLevel, effort, vvc, url, maxBytes, overlay, svgOnly, signal: controller.signal,
  }), controller, lib, print.quietZoneModules);
}

function showFailure(failure: Message) {
  reset();
  showStatus(failure);
  byId('select-file').focus();
}

async function finishEncoding(
  pending: Promise<EncodeResult>,
  controller: AbortController,
  lib: Library,
  quietZone: number,
) {
  try {
    const generated = await pending;
    if (job === controller) await showResult(generated, lib, quietZone);
  } catch (error) {
    if (job !== controller) return;
    const tooLarge = error instanceof lib.CoreError && error.status === lib.PxStatus.TooLarge;
    showFailure(tooLarge ? 'tooLarge' : 'encodeFailed');
  } finally {
    if (job === controller) job = undefined;
  }
}

for (const id of ['reset', 'cancel-encode']) {
  byId(id).addEventListener('click', () => {
    reset();
    byId('select-file').focus();
  });
}
window.addEventListener('pagehide', () => {
  reset();
  reader.reset();
});

save.addEventListener('click', () => {
  if (result?.png) downloadPng(result.png);
});

saveSvg.addEventListener('click', () => {
  if (result?.svgBlob) downloadFile(result.svgBlob, nextOutputName('svg'));
});

print.addEventListener('click', () => {
  if (!result) return;
  try {
    printQr(canvas, settings.printWidth);
  } catch {
    showStatus('printFailed');
  }
});

share.addEventListener('click', async () => {
  const current = result;
  if (!current?.png) return;
  const file = new File([current.png], nextPngName(), { type: 'image/png' });
  const data = { files: [file] };
  if (!navigator.share || !navigator.canShare?.(data)) {
    showStatus('shareUnavailable');
    return;
  }
  showStatus(null);
  try {
    await navigator.share(data);
  } catch (error) {
    if (result === current && !(error instanceof DOMException && error.name === 'AbortError')) {
      showStatus('shareFailed');
    }
  }
});

copy.addEventListener('click', async () => {
  const current = result;
  if (!current?.png) return;
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    showStatus('copyUnavailable');
    return;
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': current.png })]);
    if (result === current) showStatus('copied');
  } catch {
    if (result === current) showStatus('copyFailed');
  }
});

/** A URL-mode QR opens the app with the photo in `#`: show it, offline too. */
function openLink(lib: Library) {
  if (!lib.urlToPayload(location.href)) return;
  openScreen('read');
  void reader.showLink(location.href);
}

async function start() {
  try {
    const lib = await loadLibrary();
    library = lib;
    cancelImport = connectPhotoImport(
      SOURCE_EDGE,
      source => void encodeSource(source, lib),
      showStatus,
      () => screen === 'create' && !job && !result,
    );
    importControls.disabled = false;
    reader.enable();
    openLink(lib);
    window.addEventListener('hashchange', () => openLink(lib));
  } catch {
    showStatus('startupFailed');
    reader.startupFailed();
  }
}

void start();

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register(new URL('./sw.js', document.baseURI))
    .catch(error => console.warn(error));
}
