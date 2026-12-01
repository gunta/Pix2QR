import { byId } from './dom.js';
import { translate, translatePage, type Language } from './i18n.js';
import { loadSettings } from './settings.js';
import './style.css';

declare const __LIB_VERSION__: string;

const library = `lib/v${__LIB_VERSION__}/`;
const language = byId<HTMLSelectElement>('guide-language');
const example = byId('library-example');
byId<HTMLAnchorElement>('library-notices').href = `./${library}THIRD_PARTY_NOTICES`;
language.value = loadSettings().language;

function localize() {
  const selected = language.value as Language;
  translatePage(selected);
  example.textContent = translate(selected, 'guideLibraryExample', {
    url: `https://tanep3.github.io/Pix2QR/${library}index.js`,
  });
}

language.addEventListener('change', localize);
localize();
