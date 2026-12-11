import { cryptoRandomBytes, type RandomBytes } from './ids';

/** Crockford Base32: без I, L, O, U — їх легко сплутати при ручному введенні. */
export const LABEL_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const LABEL_LENGTH = 8;

export type LabelKind = 'bin' | 'rack' | 'product' | 'pack';

const PREFIX: Record<LabelKind, string> = { bin: 'B', rack: 'R', product: 'P', pack: 'K' };
const KIND_BY_PREFIX: Record<string, LabelKind> = { B: 'bin', R: 'rack', P: 'product', K: 'pack' };
const LABEL_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

export function generateLabel(random: RandomBytes = cryptoRandomBytes): string {
  return Array.from(random(LABEL_LENGTH), (b) => LABEL_ALPHABET[b & 31]).join('');
}

export function isValidLabel(label: string): boolean {
  return LABEL_RE.test(label);
}

/** Вміст QR: лише префікс типу і незмінна мітка. */
export function encodeQr(kind: LabelKind, label: string): string {
  if (!isValidLabel(label)) throw new Error(`Invalid label: ${label}`);
  return `${PREFIX[kind]}:${label}`;
}

export type ParsedQr = { kind: LabelKind; label: string } | { kind: 'unknown'; raw: string };

/**
 * Розбирає відсканований або введений вручну код.
 * Приймає малі літери, пробіли на краях і дефіси; I, L → 1, O → 0 за правилами Crockford.
 */
export function parseQr(raw: string): ParsedQr {
  const text = raw.trim().toUpperCase();
  const m = /^([BRPK])\s*:\s*([0-9A-Z\s-]+)$/.exec(text);
  if (!m) return { kind: 'unknown', raw };
  const label = m[2]!
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  if (!isValidLabel(label)) return { kind: 'unknown', raw };
  return { kind: KIND_BY_PREFIX[m[1]!]!, label };
}
