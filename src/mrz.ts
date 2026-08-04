/**
 * MRZ / BAC key derivation.
 *
 * This lives in TypeScript on purpose. The BAC key is derived from three MRZ
 * fields via ICAO 9303's 7-3-1 check-digit scheme; implementing it once here
 * means iOS and Android receive already-normalised values and perform no date
 * parsing of their own. Keeping two native implementations in sync is how the
 * predecessor library ended up with divergent padding and lenient date
 * formatters that silently produced wrong keys.
 */

/** Document-number field width in the MRZ. */
const DOCUMENT_NUMBER_LENGTH = 9;

/** ICAO 9303 check-digit weights, applied cyclically. */
const WEIGHTS = [7, 3, 1] as const;

const MRZ_DATE_INPUT = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Numeric value of an MRZ character: digits are themselves, A-Z are 10-35,
 * and the filler `<` is zero.
 */
function mrzCharacterValue(character: string): number {
  if (character >= '0' && character <= '9') {
    return character.charCodeAt(0) - 48;
  }
  if (character >= 'A' && character <= 'Z') {
    return character.charCodeAt(0) - 55; // 'A' -> 10
  }
  if (character === '<') {
    return 0;
  }
  throw new Error(`Invalid MRZ character ${JSON.stringify(character)}`);
}

/**
 * ICAO 9303 check digit for an MRZ field, returned as a single character.
 */
export function mrzCheckDigit(field: string): string {
  let sum = 0;
  for (let index = 0; index < field.length; index++) {
    sum += mrzCharacterValue(field[index]!) * WEIGHTS[index % WEIGHTS.length]!;
  }
  return String(sum % 10);
}

/**
 * Converts an ISO `YYYY-MM-DD` date to the MRZ's `yyMMdd` form.
 *
 * Validation is strict: a calendar-invalid date throws rather than rolling over
 * into the next month, because a silently shifted date yields a BAC key that
 * fails authentication with no indication of why.
 */
export function toMrzDate(isoDate: string): string {
  const match = MRZ_DATE_INPUT.exec(isoDate);
  if (!match) {
    throw new Error(`Expected a date in YYYY-MM-DD format, received ${JSON.stringify(isoDate)}`);
  }

  const [, year, month, day] = match as unknown as [string, string, string, string];
  const yearNumber = Number(year);
  const monthNumber = Number(month);
  const dayNumber = Number(day);

  // Round-trip through UTC to reject things like 2015-02-30 and 2015-13-01.
  const asDate = new Date(Date.UTC(yearNumber, monthNumber - 1, dayNumber));
  const isRealDate =
    asDate.getUTCFullYear() === yearNumber &&
    asDate.getUTCMonth() === monthNumber - 1 &&
    asDate.getUTCDate() === dayNumber;

  if (!isRealDate) {
    throw new Error(`${isoDate} is not a valid date`);
  }

  return `${year.slice(2)}${month}${day}`;
}

const MRZ_DATE_STORED = /^\d{6}$/;

/** Which century convention applies when expanding a two-digit MRZ year. */
export type MrzDateKind = 'birth' | 'expiry';

export type FromMrzDateOptions = {
  kind: MrzDateKind;
  /**
   * Year the sliding window for birth dates is measured against. Defaults to
   * the current year; pass it explicitly for deterministic behaviour.
   */
  referenceYear?: number;
};

/**
 * Expands a stored `yyMMdd` MRZ date into ISO `YYYY-MM-DD`.
 *
 * The chip stores two-digit years, so the century has to be inferred:
 * - `expiry` is always this century. A document that expired last century is
 *   not one anybody is presenting.
 * - `birth` uses a sliding window against `referenceYear`: a two-digit year
 *   after the reference year must be last century. This cannot distinguish
 *   1926 from 2026 — with two digits, nothing can.
 *
 * @throws if the input is not six digits or is not a real calendar date.
 */
export function fromMrzDate(stored: string, options: FromMrzDateOptions): string {
  if (!MRZ_DATE_STORED.test(stored)) {
    throw new Error(`Expected an MRZ date of six digits, received ${JSON.stringify(stored)}`);
  }

  const twoDigitYear = Number(stored.slice(0, 2));
  const month = stored.slice(2, 4);
  const day = stored.slice(4, 6);

  const referenceYear = options.referenceYear ?? new Date().getUTCFullYear();
  const currentCentury = Math.floor(referenceYear / 100) * 100;

  let year: number;
  if (options.kind === 'expiry') {
    year = currentCentury + twoDigitYear;
  } else {
    const referenceTwoDigitYear = referenceYear % 100;
    year =
      twoDigitYear > referenceTwoDigitYear
        ? currentCentury - 100 + twoDigitYear
        : currentCentury + twoDigitYear;
  }

  const isoDate = `${String(year).padStart(4, '0')}-${month}-${day}`;
  // Reuse the strict validator so both directions reject impossible dates.
  toMrzDate(isoDate);
  return isoDate;
}

/** The three MRZ fields a caller reads off the document. */
export type BacKey = {
  /** Document number exactly as printed in the MRZ. */
  documentNo: string;
  /** Date of birth, `YYYY-MM-DD`. */
  birthDate: string;
  /** Document expiry date, `YYYY-MM-DD`. */
  expiryDate: string;
};

/** Normalised BAC inputs plus the composed 24-character MRZ key. */
export type BacCredentials = {
  /** Document number padded to the 9-character MRZ field width. */
  documentNo: string;
  /** Date of birth as `yyMMdd`. */
  birthDate: string;
  /** Expiry date as `yyMMdd`. */
  expiryDate: string;
  /** `documentNo + check + birthDate + check + expiryDate + check`. */
  mrzKey: string;
};

/**
 * Normalises the MRZ fields and composes the BAC key material.
 *
 * @throws if the document number is absent or too long for the MRZ field, or
 * if either date is not a real `YYYY-MM-DD` date.
 */
export function deriveBacCredentials(bacKey: BacKey): BacCredentials {
  const rawDocumentNo = bacKey.documentNo?.trim().toUpperCase() ?? '';
  if (rawDocumentNo.length === 0) {
    throw new Error('A document number is required to derive the BAC key');
  }
  if (rawDocumentNo.length > DOCUMENT_NUMBER_LENGTH) {
    // ICAO spreads over-long document numbers across the optional-data field
    // with a second check digit. Padding or truncating here would produce a
    // wrong key, so refuse rather than guess.
    throw new Error(
      `Document numbers longer than ${DOCUMENT_NUMBER_LENGTH} characters are not supported yet (received ${rawDocumentNo.length})`
    );
  }

  const documentNo = rawDocumentNo.padEnd(DOCUMENT_NUMBER_LENGTH, '<');

  let birthDate: string;
  try {
    birthDate = toMrzDate(bacKey.birthDate);
  } catch (cause) {
    throw new Error(`Invalid birthDate: ${(cause as Error).message}`);
  }

  let expiryDate: string;
  try {
    expiryDate = toMrzDate(bacKey.expiryDate);
  } catch (cause) {
    throw new Error(`Invalid expiryDate: ${(cause as Error).message}`);
  }

  const mrzKey =
    `${documentNo}${mrzCheckDigit(documentNo)}` +
    `${birthDate}${mrzCheckDigit(birthDate)}` +
    `${expiryDate}${mrzCheckDigit(expiryDate)}`;

  return { documentNo, birthDate, expiryDate, mrzKey };
}
