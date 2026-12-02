import type { EcLevel } from '../../sdk/src/index.js';
import { byId } from './dom.js';
import type { Language } from './i18n.js';

export type PrintWidth = 384 | 576;

export interface Settings {
  language: Language;
  printWidth: PrintWidth;
  /** Make URL-mode QR codes, which any phone camera app opens. */
  urlMode: boolean;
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

  const { language, printWidth, urlMode, grayscale, ecLevel } = saved;
  const preferred = navigator.languages.find(locale => /^(ja|en)(-|$)/i.test(locale));
  return {
    language: language === 'ja' || language === 'en' ? language
      : /^en\b/i.test(preferred ?? '') ? 'en' : 'ja',
    printWidth: printWidth === 384 ? 384 : 576,
    urlMode: urlMode === true,
    grayscale: grayscale === true,
    ecLevel: ecLevel === 'L' || ecLevel === 'Q' || ecLevel === 'H' ? ecLevel : 'M',
  };
}

/** Keeps a language chosen on the landing page for the app and the guide. */
export function saveLanguage(language: Language): void {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    localStorage.setItem(STORAGE_KEY, JSON.stringify(
      { ...(saved && typeof saved === 'object' ? saved : {}), language }));
  } catch {
    // Storage may be unavailable; the choice then lasts for this page only.
  }
}

export function connectSettings(onChange: (settings: Settings) => void): Settings {
  const settings = loadSettings();
  const language = byId<HTMLSelectElement>('language');
  const printWidth = byId<HTMLSelectElement>('print-width');
  const urlMode = byId<HTMLInputElement>('url-mode');
  const grayscale = byId<HTMLInputElement>('grayscale');
  const ecLevel = byId<HTMLSelectElement>('ec-level');

  language.value = settings.language;
  printWidth.value = String(settings.printWidth);
  urlMode.checked = settings.urlMode;
  grayscale.checked = settings.grayscale;
  ecLevel.value = settings.ecLevel;

  byId('settings').addEventListener('change', () => {
    const updated: Settings = {
      language: language.value as Language,
      printWidth: Number(printWidth.value) as PrintWidth,
      urlMode: urlMode.checked,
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
