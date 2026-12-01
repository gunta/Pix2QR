import type { FittedPhoto, PhotoPixels, PhotoQr, QrMatrix } from '../lib/index.js';
import { byId } from './dom.js';
import { type Message, translate, translatePage } from './i18n.js';
import { connectPhotoImport, readPhoto } from './photo-import.js';
import { connectPrint } from './print.js';
import { connectQrImport } from './qr-import.js';
import { downloadPng, drawQr, nextPngName, toPng } from './qr-output.js';
import { connectSettings } from './settings.js';
import { connectViewer } from './viewer.js';
import './style.css';

declare const __LIB_VERSION__: string;

type Library = typeof import('../lib/index.js');
type Screen = 'create' | 'read';

interface Result {
  qr: QrMatrix;
  fitted: FittedPhoto;
  png?: Blob;
}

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
let cancelImport: (() => void) | undefined;

let settings = connectSettings(updated => {
  const widthChanged = updated.printWidth !== settings.printWidth;
  settings = updated;
  localize();
  if (widthChanged) {
    void renderPng();
    void reader.renderPng();
  }
});
const reader = connectQrImport(() => library, () => screen === 'read', () => settings, printQr);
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
  showStatus(message);
  if (!result) return;

  const fitted = result.fitted;
  const formatter = new Intl.NumberFormat(language);
  const count = translate(language, 'byteCount', {
    used: formatter.format(fitted.payloadBytes), max: formatter.format(fitted.capacity),
  });
  capacity.max = fitted.capacity;
  capacity.value = fitted.payloadBytes;
  capacity.setAttribute('aria-valuetext', count);
  byId('byte-count').textContent = count;
  byId('fit-details').textContent = translate(language, 'fitDetails', {
    width: fitted.width, height: fitted.height, quality: fitted.quality,
  });
  byId('quality-adjusted').hidden = !fitted.qualityAdjusted;
  byId('resolution-adjusted').hidden = !fitted.resolutionAdjusted;
  byId('grayscale-applied').hidden = !fitted.grayscale;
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
  print.disabled = true;

  try {
    drawQr(canvas, current.qr, width);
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
  job?.abort();
  job = undefined;
  result = undefined;
  viewer.clear();
  canvas.width = 0;
  canvas.height = 0;
  enableExports(false);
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

function showResult({ qr, fitted, avif }: PhotoQr) {
  result = { qr, fitted };
  progress.hidden = true;
  resultCard.hidden = false;
  viewer.show(avif);
  showStatus(null);
  localize();
  resultTitle.focus();
  void renderPng();
}

async function encodeSource(source: Blob | PhotoPixels, lib: Library) {
  reset();
  const controller = new AbortController();
  job = controller;
  const { strategy, grayscale, ecLevel } = settings;
  importCard.hidden = true;
  progress.hidden = false;
  byId('cancel-encode').focus();
  showStatus('preparing');
  let photo: PhotoPixels;
  try {
    photo = source instanceof Blob
      ? await readPhoto(source, lib.INITIAL_EDGE, controller.signal) : source;
  } catch {
    if (job === controller) showFailure('importFailed');
    return;
  }
  showStatus('encoding');
  // This handler releases the input as soon as the worker has its copy.
  void finishEncoding(lib.createPhotoQr(photo, {
    strategy, grayscale, ecLevel, signal: controller.signal,
  }), controller, lib);
}

function showFailure(failure: Message) {
  reset();
  showStatus(failure);
  byId('select-file').focus();
}

async function finishEncoding(pending: Promise<PhotoQr>, controller: AbortController, lib: Library) {
  try {
    const generated = await pending;
    if (job === controller) showResult(generated);
  } catch (error) {
    if (job !== controller) return;
    const tooLarge = error instanceof lib.PhotoQrError && error.code === 'TooLarge';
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

async function start() {
  try {
    const lib = await import(
      /* @vite-ignore */ new URL(`lib/v${__LIB_VERSION__}/index.js`, document.baseURI).href
    ) as Library;
    library = lib;
    cancelImport = connectPhotoImport(
      lib.INITIAL_EDGE,
      source => void encodeSource(source, lib),
      showStatus,
      () => screen === 'create' && !job && !result,
    );
    importControls.disabled = false;
    reader.enable();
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
