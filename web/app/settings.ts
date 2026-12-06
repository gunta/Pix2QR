import type { EcLevel, Effort } from '../../sdk/src/index.js';
import { byId } from './dom.js';
import type { Language } from './i18n.js';

export type PrintWidth = 384 | 576;

export interface Settings {
  language: Language;
  printWidth: PrintWidth;
  /** Make URL-mode QR codes, which any phone camera app opens. */
  urlMode: boolean;
  /** Open the interactive Layered SVG v2 editor (sharp text, icons, routes) before encoding. */
  layeredEditor: boolean;
  /** Encode as pure SVG-Only + gradients/filters (QV format 6, zero raster). */
  svgOnly: boolean;
  /** Compression effort: balanced (AV1), max or exhaustive (AV1 + VVC). */
  effort: Effort;
  /** Allow VVC (format 5) at max/exhaustive for higher quality on maps and text. */
  vvc: boolean;
  /** Use blank roll paper outside the 48 mm M02S print width as the quiet zone (+183 B). */
  paperMargin: boolean;
  grayscale: boolean;
  ecLevel: EcLevel;
}

const STORAGE_KEY = 'pix2qr-settings';

export function loadSettings(): Settings {
  let saved: Partial<Settings> = {};
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (value && typeof value === 'object') saved = value;
  } catch {
    // Storage may be unavailable, or contain an older or malformed value.
  }

  const { language, printWidth, urlMode, layeredEditor, svgOnly, effort, vvc, paperMargin, grayscale, ecLevel } = saved;
  const preferred = navigator.languages.find(locale => /^(ja|en)(-|$)/i.test(locale));
  return {
    language: language === 'ja' || language === 'en' ? language
      : /^en\b/i.test(preferred ?? '') ? 'en' : 'ja',
    printWidth: printWidth === 384 ? 384 : 576,
    urlMode: urlMode === true,
    layeredEditor: layeredEditor === true,
    svgOnly: svgOnly === true,
    effort: effort === 'fast' || effort === 'max' || effort === 'exhaustive' ? effort : 'balanced',
    vvc: vvc !== false,
    paperMargin: paperMargin === true,
    grayscale: grayscale === true,
    ecLevel: ecLevel === 'L' || ecLevel === 'Q' || ecLevel === 'H' ? ecLevel : 'M',
  };
}

export function connectSettings(onChange: (settings: Settings) => void): Settings {
  const settings = loadSettings();
  const language = byId<HTMLSelectElement>('language');
  const printWidth = byId<HTMLSelectElement>('print-width');
  const urlMode = byId<HTMLInputElement>('url-mode');
  const layeredEditor = byId<HTMLInputElement>('layered-editor');
  const svgOnly = byId<HTMLInputElement>('svg-only');
  const effort = byId<HTMLSelectElement>('effort');
  const vvc = byId<HTMLInputElement>('vvc-mode');
  const paperMargin = byId<HTMLInputElement>('paper-margin');
  const grayscale = byId<HTMLInputElement>('grayscale');
  const ecLevel = byId<HTMLSelectElement>('ec-level');

  language.value = settings.language;
  printWidth.value = String(settings.printWidth);
  urlMode.checked = settings.urlMode;
  layeredEditor.checked = settings.layeredEditor;
  svgOnly.checked = settings.svgOnly;
  effort.value = settings.effort;
  vvc.checked = settings.vvc;
  paperMargin.checked = settings.paperMargin;
  grayscale.checked = settings.grayscale;
  ecLevel.value = settings.ecLevel;

  byId('settings').addEventListener('change', () => {
    const updated: Settings = {
      language: language.value as Language,
      printWidth: Number(printWidth.value) as PrintWidth,
      urlMode: urlMode.checked,
      layeredEditor: layeredEditor.checked,
      svgOnly: svgOnly.checked,
      effort: effort.value as Effort,
      vvc: vvc.checked,
      paperMargin: paperMargin.checked,
      grayscale: grayscale.checked,
      ecLevel: ecLevel.value as EcLevel,
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // Keep the current session usable when settings cannot be persisted.
    }
    onChange(updated);
  });
  return settings;
}
