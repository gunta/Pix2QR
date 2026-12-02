import type { Message } from '../app/i18n.js';

/** What scripts/lp-assets.mjs writes to assets/<id>/meta.json. */
export interface CaseMeta {
  /** Not made by the release engine; the page says so. */
  placeholder?: true;
  bytes?: number;
  width?: number;
  height?: number;
  chroma?: string;
  score?: number;
  qrVersion?: number;
  ecLevel?: string;
}

export interface UseCase {
  id: string;
  title: Message;
  situation: Message;
  display?: string;
  qr?: string;
  qrUrl?: string;
  decoded?: string;
  meta: CaseMeta;
}

// ref.png is the encoder input only, so the page neither loads nor precaches it.
const urls = import.meta.glob<string>('./assets/*/{display.avif,qr.png,qr-url.png,decoded.avif}',
  { eager: true, query: '?url', import: 'default' });
const metas = import.meta.glob<CaseMeta>('./assets/*/meta.json', { eager: true, import: 'default' });

function useCase(id: string, title: Message, situation: Message): UseCase {
  const url = (file: string) => urls[`./assets/${id}/${file}`];
  return {
    id, title, situation,
    display: url('display.avif'),
    qr: url('qr.png'),
    qrUrl: url('qr-url.png'),
    decoded: url('decoded.avif'),
    meta: metas[`./assets/${id}/meta.json`] ?? { placeholder: true },
  };
}

export const CASES: readonly UseCase[] = [
  useCase('hanabi-map', 'caseHanabiTitle', 'caseHanabiSituation'),
  useCase('timetable', 'caseTimetableTitle', 'caseTimetableSituation'),
  useCase('venue-floor', 'caseVenueTitle', 'caseVenueSituation'),
  useCase('hotel-card', 'caseHotelTitle', 'caseHotelSituation'),
  useCase('evacuation', 'caseEvacuationTitle', 'caseEvacuationSituation'),
  useCase('trail-map', 'caseTrailTitle', 'caseTrailSituation'),
  useCase('medical-card', 'caseMedicalTitle', 'caseMedicalSituation'),
  useCase('family-photo', 'caseFamilyTitle', 'caseFamilySituation'),
  useCase('lost-pet', 'caseLostPetTitle', 'caseLostPetSituation'),
];

/** The hero and the camera demo show this case: a photo reads best at QR size. */
export const HERO_CASE = CASES.find(({ id }) => id === 'lost-pet')!;
