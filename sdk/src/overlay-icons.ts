// Built-in 32-icon vector pictogram catalog (5-bit iconId, 0..31) on a 24x24 viewBox.
// Zero QR payload bytes per icon definition; each stamp only stores its 5-bit ID (~4.5 B total).

export const ICON_NAMES = [
  'first_aid',       // 0
  'restroom',        // 1
  'lost_child',      // 2
  'running_exit',    // 3
  'shelter',         // 4
  'tsunami',         // 5
  'map_pin',         // 6
  'star',            // 7
  'phone',           // 8
  'blood_drop',      // 9
  'allergy_peanut',  // 10
  'pill',            // 11
  'cafe',            // 12
  'stairs',          // 13
  'elevator',        // 14
  'arrow_right',     // 15
  'arrow_left',      // 16
  'arrow_up',        // 17
  'arrow_down',      // 18
  'info',            // 19
  'warning',         // 20
  'prohibited',      // 21
  'parking',         // 22
  'train',           // 23
  'bus',             // 24
  'hospital',        // 25
  'wheelchair',      // 26
  'wifi',            // 27
  'water',           // 28
  'fire',            // 29
  'flag',            // 30
  'cross_x',         // 31
] as const;

export type IconName = (typeof ICON_NAMES)[number];

export const ICON_ID: Record<IconName, number> = Object.fromEntries(
  ICON_NAMES.map((name, i) => [name, i]),
) as Record<IconName, number>;

export const ICON_SVG: Record<string, string> = {
  first_aid: `<path fill="currentColor" d="M9.2 3.2h5.6v6h6v5.6h-6v6H9.2v-6h-6V9.2h6z"/>`,

  restroom: `<g fill="currentColor">
    <circle cx="6.2" cy="4.8" r="1.9"/>
    <path d="M3.7 8.4c0-.7.6-1.2 1.3-1.2h2.4c.7 0 1.3.5 1.3 1.2v5.1h-1.2v6.7H4.9v-6.7H3.7z"/>
    <rect x="11.55" y="3.2" width="0.9" height="17.6" rx="0.45"/>
    <circle cx="17.8" cy="4.8" r="1.9"/>
    <path d="M16.1 7.2h3.4c.5 0 .9.3 1.1.8l1.6 5.4h-1.5l-.9-3.2-.5 1.6 1.5 4.2h-1.8v4.2h-2.4V16h-1.8l1.5-4.2-.5-1.6-.9 3.2h-1.5l1.6-5.4c.2-.5.6-.8 1.1-.8z"/>
  </g>`,

  restroom_dual: `<g>
    <g fill="currentColor">
      <circle cx="6.2" cy="4.8" r="1.9"/>
      <path d="M3.7 8.4c0-.7.6-1.2 1.3-1.2h2.4c.7 0 1.3.5 1.3 1.2v5.1h-1.2v6.7H4.9v-6.7H3.7z"/>
    </g>
    <rect x="11.55" y="3.2" width="0.9" height="17.6" rx="0.45" fill="#222"/>
    <g fill="#e53935">
      <circle cx="17.8" cy="4.8" r="1.9"/>
      <path d="M16.1 7.2h3.4c.5 0 .9.3 1.1.8l1.6 5.4h-1.5l-.9-3.2-.5 1.6 1.5 4.2h-1.8v4.2h-2.4V16h-1.8l1.5-4.2-.5-1.6-.9 3.2h-1.5l1.6-5.4c.2-.5.6-.8 1.1-.8z"/>
    </g>
  </g>`,

  lost_child: `<g fill="currentColor">
    <circle cx="8.8" cy="6.4" r="2.9"/>
    <path d="M3.4 19.6c0-4.4 2.4-7.6 5.4-7.6 2.1 0 3.9 1.4 4.8 3.7l.7 3.9H3.4z"/>
    <circle cx="16.8" cy="11.4" r="2.2"/>
    <path d="M13.2 19.6c.2-2.9 1.7-5 3.8-5 2.2 0 3.7 2.1 3.9 5h-7.7z"/>
  </g>`,

  running_exit: `<g fill="currentColor">
    <circle cx="15.2" cy="4.6" r="2.3"/>
    <path d="M9.6 8.3l3.9-1.1c1-.3 2 .2 2.4 1.1l1.2 2.6 3.1.8c.8.2 1.2 1 1 1.7-.2.8-1 1.2-1.7 1l-3.9-1c-.4-.1-.8-.4-1-.8l-.6-1.3-1.4 2.8 3.2 2.9c.4.4.6.9.5 1.5l-.7 3.7c-.2.8-.9 1.3-1.7 1.1-.8-.1-1.3-.9-1.1-1.7l.5-2.8-3.4-2.8-1.4 2.8c-.3.5-.8.8-1.4.8H3.8c-.8 0-1.5-.7-1.5-1.5s.7-1.5 1.5-1.5h2.6l2.3-4.6-1.4-1.2-1.5 1.9c-.5.6-1.4.7-2 .2s-.7-1.4-.2-2l2.4-3c.4-.5 1-.7 1.6-.5l2 .6z"/>
  </g>`,

  shelter: `<g fill="currentColor">
    <ellipse cx="10.2" cy="19.6" rx="8.2" ry="2.6"/>
    <circle cx="15.2" cy="4.2" r="2.0"/>
    <path d="M10.4 7.3l3.5-.9c.9-.2 1.8.2 2.2 1l1 2.2 2.6.6c.7.2 1.1.8.9 1.5-.2.7-.8 1.1-1.5.9l-3.3-.8c-.4-.1-.7-.3-.9-.7l-.5-1.1-1.2 2.3 2.7 2.4c.4.3.5.8.4 1.3l-.5 2.7c-.1.7-.8 1.1-1.5 1-.7-.1-1.1-.8-1-1.5l.4-2-2.9-2.4-1.2 2.3c-.2.4-.7.7-1.2.7H6.2c-.7 0-1.3-.6-1.3-1.3s.6-1.3 1.3-1.3h1.8l1.9-3.7-1.1-1-1.3 1.5c-.4.5-1.2.6-1.7.1s-.6-1.2-.1-1.7l2-2.4c.4-.4.9-.6 1.5-.5l1.2.3z"/>
  </g>`,

  tsunami: `<path fill="currentColor" d="M2.2 18.6c2.6-2.4 4.4-5.9 5.5-9.2C8.9 5.9 11.8 4 15.1 4c3.2 0 5.6 2.1 5.6 5.1 0 1.9-1 3.3-2.5 3.6.7-1.1.4-2.6-.7-3.3-1.4-.9-3.3-.2-4.1 1.4-.8 1.6-.4 3.8 1 5.1 1.4 1.3 3.7 1.8 6.4 1.4.6-.1 1 .4 1 1v1.2H2.2v-.9z"/>`,

  map_pin: `<g>
    <path fill="currentColor" d="M12 2.2c-4.3 0-7.8 3.5-7.8 7.8 0 5.4 7.8 12.2 7.8 12.2s7.8-6.8 7.8-12.2c0-4.3-3.5-7.8-7.8-7.8z"/>
    <circle cx="12" cy="9.8" r="3.1" fill="#fff"/>
  </g>`,

  star: `<path fill="currentColor" d="M12 2.1l2.9 6.1 6.7.9-4.9 4.7 1.2 6.7L12 17.3l-5.9 3.2 1.2-6.7-4.9-4.7 6.7-.9z"/>`,

  phone: `<path fill="currentColor" d="M6.6 3.5c.7-.5 1.7-.4 2.2.3l2.1 2.7c.5.7.4 1.6-.2 2.2l-1.3 1.2c.9 1.9 2.5 3.5 4.4 4.4l1.2-1.3c.6-.6 1.5-.7 2.2-.2l2.7 2.1c.7.5.8 1.5.3 2.2l-1.2 1.6c-.8 1-2.1 1.5-3.4 1.2-5.4-1.3-10.3-6.2-11.6-11.6-.3-1.3.2-2.6 1.2-3.4z"/>`,

  blood_drop: `<g>
    <path fill="currentColor" d="M12 2.2S5.2 10 5.2 14.8c0 3.8 3 6.8 6.8 6.8s6.8-3 6.8-6.8C18.8 10 12 2.2 12 2.2z"/>
    <path fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" d="M8.5 14.6c.2 2.1 1.5 3.5 3.2 3.9"/>
  </g>`,

  allergy_peanut: `<g>
    <g transform="rotate(-40 12 12)">
      <path fill="#d4882a" stroke="#7d4a10" stroke-width="0.9" d="M8.7 9.4c-1.8 0-3.1 1.2-3.1 2.6s1.3 2.6 3.1 2.6c1.2 0 2-.5 2.6-1 .6.5 1.4 1 2.6 1 1.8 0 3.1-1.2 3.1-2.6s-1.3-2.6-3.1-2.6c-1.2 0-2 .5-2.6 1-.6-.5-1.4-1-2.6-1z"/>
      <path fill="none" stroke="#8c5416" stroke-width="0.7" d="M7.6 11.2h8.8M8.3 12.8h7.4"/>
    </g>
    <circle cx="12" cy="12" r="9.4" fill="none" stroke="currentColor" stroke-width="2.1"/>
    <line x1="5.4" y1="5.4" x2="18.6" y2="18.6" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>
  </g>`,

  pill: `<g transform="rotate(-45 12 12)">
    <rect x="3.2" y="7.4" width="17.6" height="9.2" rx="4.6" fill="#fff" stroke="currentColor" stroke-width="1.8"/>
    <path fill="currentColor" d="M12 7.4h4.2a4.6 4.6 0 0 1 0 9.2H12z"/>
  </g>`,

  cafe: `<g fill="currentColor">
    <path d="M5.2 10.2h10.8v4.2c0 2.5-2 4.5-4.5 4.5H9.7c-2.5 0-4.5-2-4.5-4.5v-4.2z"/>
    <path fill="none" stroke="currentColor" stroke-width="1.7" d="M16 11.4h1.7c1.2 0 2.1.9 2.1 2s-.9 2-2.1 2H16"/>
    <rect x="4" y="19.6" width="14.5" height="1.5" rx="0.75"/>
    <path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M9.4 7.8c-.4-1 .5-1.8 0-2.9M12.6 7.8c-.4-1 .5-1.8 0-2.9"/>
  </g>`,

  stairs: `<g>
    <path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square" stroke-linejoin="miter" d="M3.5 19.5h4.2v-3.8h4v-3.8h4V8.1h4.2"/>
    <path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M5.5 11.5l5.2-5.2m0 0H7.5m3.2 0v3.2"/>
  </g>`,

  elevator: `<g>
    <polygon fill="currentColor" points="8.5,6.8 6.3,3.5 10.7,3.5"/>
    <polygon fill="currentColor" points="15.5,3.5 13.3,6.8 17.7,6.8"/>
    <rect x="4.5" y="8.8" width="15" height="12.2" rx="1.2" fill="#e0e0e0" stroke="currentColor" stroke-width="1.6"/>
    <line x1="12" y1="8.8" x2="12" y2="21" stroke="currentColor" stroke-width="1.3"/>
  </g>`,

  arrow_right: `<path fill="currentColor" d="M3 9.2h10.2V5.3L21 12l-7.8 6.7v-3.9H3z"/>`,
  arrow_left: `<path fill="currentColor" d="M21 9.2H10.8V5.3L3 12l7.8 6.7v-3.9H21z"/>`,
  arrow_up: `<path fill="currentColor" d="M9.2 21V10.8H5.3L12 3l6.7 7.8h-3.9V21z"/>`,
  arrow_down: `<path fill="currentColor" d="M9.2 3v10.2H5.3L12 21l6.7-7.8h-3.9V3z"/>`,

  info: `<g>
    <circle cx="12" cy="12" r="9.5" fill="currentColor"/>
    <circle cx="12" cy="7.5" r="1.4" fill="#fff"/>
    <rect x="10.7" y="10.4" width="2.6" height="7" rx="1" fill="#fff"/>
  </g>`,

  warning: `<g>
    <path fill="currentColor" d="M12 2.6L2.2 20.2h19.6z"/>
    <rect x="10.8" y="8.6" width="2.4" height="6" rx="1" fill="#fff"/>
    <circle cx="12" cy="17.2" r="1.3" fill="#fff"/>
  </g>`,

  prohibited: `<g fill="none" stroke="currentColor" stroke-width="2.4">
    <circle cx="12" cy="12" r="9"/>
    <line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/>
  </g>`,

  parking: `<g>
    <rect x="3" y="3" width="18" height="18" rx="3" fill="currentColor"/>
    <path fill="#fff" d="M8.5 17.8V6.2h4.4c2.5 0 4 1.4 4 3.6s-1.5 3.6-4 3.6h-2v4.4H8.5zm2.4-6.4h1.8c1.1 0 1.8-.6 1.8-1.6s-.7-1.6-1.8-1.6h-1.8v3.2z"/>
  </g>`,

  train: `<g fill="currentColor">
    <rect x="5.5" y="3.5" width="13" height="14" rx="2.5"/>
    <rect x="7.5" y="6" width="9" height="5" rx="0.8" fill="#fff"/>
    <circle cx="8.5" cy="14.2" r="1.1" fill="#fff"/>
    <circle cx="15.5" cy="14.2" r="1.1" fill="#fff"/>
    <path stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M8 18.5l-2 2.5M16 18.5l2 2.5"/>
  </g>`,

  bus: `<g fill="currentColor">
    <rect x="4" y="4" width="16" height="13.5" rx="2"/>
    <rect x="6" y="6.2" width="12" height="5.5" rx="0.8" fill="#fff"/>
    <circle cx="7.5" cy="14.5" r="1.2" fill="#fff"/>
    <circle cx="16.5" cy="14.5" r="1.2" fill="#fff"/>
    <rect x="5.5" y="17.5" width="2.6" height="2.4" rx="0.8"/>
    <rect x="15.9" y="17.5" width="2.6" height="2.4" rx="0.8"/>
  </g>`,

  hospital: `<g>
    <rect x="3" y="3" width="18" height="18" rx="3" fill="currentColor"/>
    <path fill="#fff" d="M7.6 6.2h2.6v4.6h3.6V6.2h2.6v11.6h-2.6v-4.6h-3.6v4.6H7.6z"/>
  </g>`,

  wheelchair: `<g fill="currentColor">
    <circle cx="12.6" cy="5.2" r="2"/>
    <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12.2 8.2v5.4h4.8l2 4.6"/>
    <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M10.5 11.4a4.8 4.8 0 1 0 4.6 6.2"/>
  </g>`,

  wifi: `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
    <path d="M3.5 9.2a12 12 0 0 1 17 0"/>
    <path d="M6.8 12.8a7.4 7.4 0 0 1 10.4 0"/>
    <path d="M10.1 16.2a2.8 2.8 0 0 1 3.8 0"/>
    <circle cx="12" cy="19.2" r="1.2" fill="currentColor" stroke="none"/>
  </g>`,

  water: `<path fill="currentColor" d="M12 2.6S5.6 10.1 5.6 14.6a6.4 6.4 0 0 0 12.8 0C18.4 10.1 12 2.6 12 2.6z"/>`,

  fire: `<path fill="currentColor" d="M12.6 2.4c.4 3.4-2.1 5.1-2.1 7.6 0 1.2.8 2.1 1.9 2.1 1.5 0 2.3-1.4 2.2-3.4 2.6 1.8 4.2 4.3 4.2 7.1A6.8 6.8 0 0 1 5.2 15.8c0-3.4 2.2-6.1 4.4-8.2 1.2-1.2 2.5-2.7 3-5.2z"/>`,

  flag: `<g fill="currentColor">
    <rect x="5.4" y="3.2" width="2" height="17.8" rx="0.8"/>
    <path d="M7.4 4.2h11.4l-2.8 4.2 2.8 4.2H7.4z"/>
  </g>`,

  cross_x: `<path fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" d="M5.5 5.5l13 13M18.5 5.5l-13 13"/>`,
};
