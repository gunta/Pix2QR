// URL mode: QV bytes as a base42 URL fragment. Every base42 character is in
// the QR alphanumeric set and needs no percent-encoding in a fragment, so a
// phone camera opens the link and the app reads the photo from `#`.

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ$*-./:';
const VALUES = new Map([...ALPHABET].map((char, value) => [char, value]));

/** Characters for `bytes` bytes: 3 per 2-byte group, 2 for a trailing byte. */
export function base42Length(bytes: number): number {
  return 3 * Math.floor(bytes / 2) + 2 * (bytes % 2);
}

export function base42Encode(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 2) {
    if (at + 1 < bytes.length) {
      const value = bytes[at] << 8 | bytes[at + 1];
      text += ALPHABET[Math.floor(value / 1764)] + ALPHABET[Math.floor(value / 42) % 42] +
        ALPHABET[value % 42];
    } else {
      text += ALPHABET[Math.floor(bytes[at] / 42)] + ALPHABET[bytes[at] % 42];
    }
  }
  return text;
}

/** null for characters outside the alphabet, a bad length or an out-of-range group. */
export function base42Decode(text: string): Uint8Array | null {
  if (text.length % 3 === 1) return null;
  const bytes = new Uint8Array(Math.floor(text.length / 3) * 2 + (text.length % 3 ? 1 : 0));
  let out = 0;
  for (let at = 0; at < text.length; at += 3) {
    const group = text.slice(at, at + 3);
    let value = 0;
    for (const char of group) {
      const digit = VALUES.get(char);
      if (digit === undefined) return null;
      value = value * 42 + digit;
    }
    if (group.length === 3) {
      if (value > 0xffff) return null;
      bytes[out++] = value >> 8;
      bytes[out++] = value & 0xff;
    } else {
      if (value > 0xff) return null;
      bytes[out++] = value;
    }
  }
  return bytes;
}

/** `${base}#${base42(payload)}`, replacing any fragment `base` already has. */
export function payloadToUrl(payload: Uint8Array, base: string): string {
  return `${base.split('#')[0]}#${base42Encode(payload)}`;
}

/** The QV payload in the URL's fragment, or null if the text is not a Pix2QR URL. */
export function urlToPayload(text: string): Uint8Array | null {
  const split = text.indexOf('#');
  if (split < 0) return null;
  const bytes = base42Decode(text.slice(split + 1).toUpperCase());
  return bytes && bytes.length >= 2 && bytes[0] === 0x51 && bytes[1] === 0x56 ? bytes : null;
}
