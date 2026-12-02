import { byId } from '../app/dom.js';
import { type Language, type Message, translate, translatePage } from '../app/i18n.js';
import { loadSettings, saveLanguage } from '../app/settings.js';
import { CASES, HERO_CASE, type UseCase } from './cases.js';
import { connectCompare } from './compare.js';
import { mountSwipe, reference, referenceBox } from './swipe.js';
import '../app/style.css';
import './style.css';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
}

type Offline = 'checking' | 'saving' | 'ready' | 'unsupported' | 'dev' | 'failed';
const OFFLINE_TEXT: Record<Offline, Message> = {
  checking: 'offlineChecking',
  saving: 'offlineSaving',
  ready: 'offlineReady',
  unsupported: 'offlineUnsupported',
  dev: 'offlineDev',
  failed: 'offlineFailed',
};

let lang: Language = loadSettings().language;
let offline: Offline = 'checking';
let opened: UseCase | undefined;
const dialog = byId<HTMLDialogElement>('case-dialog');
const dialogSwipe = mountSwipe(byId('dialog-swipe'));
const localizeCompare = connectCompare(Object.fromEntries(CASES.map(({ id, display }) => [id, display])));

function setImage(id: string, src: string | undefined, alt?: string) {
  const image = byId<HTMLImageElement>(id);
  if (alt !== undefined) image.alt = alt;
  if (src) image.src = src;
  else image.removeAttribute('src');
}

function stats(useCase: UseCase, list: HTMLElement, withQr = false) {
  const { meta } = useCase;
  const formatter = new Intl.NumberFormat(lang);
  const rows: Array<[Message, string]> = [];
  if (meta.bytes) rows.push(['statBytes', translate(lang, 'bytesValue', { bytes: formatter.format(meta.bytes) })]);
  if (meta.width && meta.height) rows.push(['statSize', translate(lang, 'sizeValue', { width: meta.width, height: meta.height })]);
  if (meta.score !== undefined) rows.push(['statScore', meta.score.toFixed(1)]);
  if (withQr && meta.qrVersion) {
    rows.push(['statQr', translate(lang, 'qrValue', { version: meta.qrVersion, ecLevel: meta.ecLevel ?? '' })]);
  }
  list.replaceChildren(...rows.map(([term, value]) => {
    const group = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = translate(lang, term);
    const dd = document.createElement('dd');
    dd.textContent = value;
    group.append(dt, dd);
    return group;
  }));
}

function caseCard(useCase: UseCase) {
  const title = translate(lang, useCase.title);
  const item = document.createElement('li');
  item.className = 'case';
  item.innerHTML = `
    <div class="case-original"><img loading="lazy" decoding="async"></div>
    <div class="case-body">
      <h3></h3>
      <p class="case-situation"></p>
      <div class="case-pair">
        <figure><img class="qr-pixels" loading="lazy"><figcaption></figcaption></figure>
        <figure><img class="decoded" loading="lazy"><figcaption></figcaption></figure>
      </div>
      <dl class="stats"></dl>
      <button type="button" class="case-open"></button>
    </div>`;
  const [original, qr, decoded] = item.querySelectorAll('img');
  original.alt = title;
  if (useCase.display) original.src = useCase.display;
  qr.alt = translate(lang, 'caseQrAlt', { title });
  if (useCase.qr) qr.src = useCase.qr;
  decoded.alt = translate(lang, 'caseDecodedAlt', { title });
  if (useCase.decoded) decoded.src = useCase.decoded;
  item.querySelector('h3')!.textContent = title;
  item.querySelector('.case-situation')!.textContent = translate(lang, useCase.situation);
  const [qrCaption, decodedCaption] = item.querySelectorAll('figcaption');
  qrCaption.textContent = translate(lang, 'caseQrApp');
  decodedCaption.textContent = translate(lang, 'caseDecoded');
  stats(useCase, item.querySelector('dl')!);
  const open = item.querySelector('button')!;
  open.textContent = translate(lang, 'caseOpen');
  open.addEventListener('click', () => openCase(useCase));
  return item;
}

function fillDialog(useCase: UseCase) {
  const title = translate(lang, useCase.title);
  byId('dialog-title').textContent = title;
  byId('dialog-situation').textContent = translate(lang, useCase.situation);
  void compareInDialog(useCase);
  setImage('dialog-qr', useCase.qr, translate(lang, 'caseQrAlt', { title }));
  setImage('dialog-qr-url', useCase.qrUrl, translate(lang, 'caseQrAlt', { title }));
  stats(useCase, byId('dialog-stats'), true);
  byId('dialog-preview').hidden = !useCase.meta.placeholder;
  const save = byId<HTMLAnchorElement>('dialog-save');
  save.hidden = !useCase.qr;
  if (useCase.qr) save.href = useCase.qr;
  save.download = `pix2qr-${useCase.id}.png`;
}

/** The original against the photo read from the QR, at the same size. */
async function compareInDialog(useCase: UseCase) {
  const original = useCase.display ? await reference(useCase.display).catch(() => undefined) : undefined;
  if (opened !== useCase) return;
  const title = translate(lang, useCase.title);
  const { width = 1, height = 1 } = useCase.meta;
  dialogSwipe.show(lang, original ?? referenceBox({ width, height }), [
    { name: translate(lang, 'caseOriginal'), picture: original && { src: original.src, alt: title }, facts: [] },
    {
      name: translate(lang, 'caseDecoded'),
      picture: useCase.decoded ? { src: useCase.decoded, alt: translate(lang, 'caseDecodedAlt', { title }) } : undefined,
      facts: [],
    },
  ]);
}

function openCase(useCase: UseCase) {
  opened = useCase;
  fillDialog(useCase);
  dialog.showModal();
}

function printCase() {
  if (!opened) return;
  const title = translate(lang, opened.title);
  byId('print-title').textContent = title;
  setImage('print-qr', opened.qr);
  setImage('print-qr-url', opened.qrUrl);
  byId('print-note').textContent = translate(lang, 'printNote', { site: new URL('./', document.baseURI).href });
  document.body.classList.add('printing');
  window.print();
}
window.addEventListener('afterprint', () => document.body.classList.remove('printing'));

function renderOffline() {
  const status = byId('offline-status');
  status.dataset.state = offline;
  const away = offline === 'ready' && !navigator.onLine;
  status.classList.toggle('away', away);
  byId('offline-text').textContent = translate(lang, away ? 'offlineNow' : OFFLINE_TEXT[offline]);
}

function localize() {
  translatePage(lang);
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-lang]')) {
    button.setAttribute('aria-pressed', String(button.dataset.lang === lang));
  }
  renderOffline();
  setImage('hero-qr', HERO_CASE.qr);
  setImage('hero-photo', HERO_CASE.decoded);
  setImage('scan-qr', HERO_CASE.qrUrl);
  const { meta } = HERO_CASE;
  byId('hero-stats').textContent = meta.bytes && meta.width && meta.height
    ? `${translate(lang, 'bytesValue', { bytes: new Intl.NumberFormat(lang).format(meta.bytes) })}, `
      + translate(lang, 'sizeValue', { width: meta.width, height: meta.height })
    : '';
  byId('case-list').replaceChildren(...CASES.map(caseCard));
  byId('cases-preview').hidden = !CASES.some(({ meta }) => meta.placeholder);
  if (opened) fillDialog(opened);
  localizeCompare(lang);
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-lang]')) {
  button.addEventListener('click', () => {
    lang = button.dataset.lang as Language;
    saveLanguage(lang);
    localize();
  });
}

byId('dialog-close').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', event => {
  // A click on the backdrop lands on the dialog element itself.
  if (event.target === dialog) dialog.close();
});
dialog.addEventListener('close', () => { opened = undefined; });
byId('dialog-print').addEventListener('click', printCase);

const install = byId<HTMLButtonElement>('install');
let installPrompt: BeforeInstallPromptEvent | undefined;
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event as BeforeInstallPromptEvent;
  install.hidden = false;
});
window.addEventListener('appinstalled', () => { install.hidden = true; });
install.addEventListener('click', async () => {
  const pending = installPrompt;
  installPrompt = undefined;
  install.hidden = true;
  await pending?.prompt();
});

window.addEventListener('online', renderOffline);
window.addEventListener('offline', renderOffline);
if (!('serviceWorker' in navigator)) {
  offline = 'unsupported';
} else if (!import.meta.env.PROD) {
  offline = 'dev';
} else {
  // The install step precaches the whole site, so an active worker means offline-ready.
  offline = navigator.serviceWorker.controller ? 'ready' : 'saving';
  navigator.serviceWorker.register(new URL('./sw.js', document.baseURI)).catch(error => {
    console.warn(error);
    offline = 'failed';
    renderOffline();
  });
  void navigator.serviceWorker.ready.then(() => {
    offline = 'ready';
    renderOffline();
  });
}

localize();
