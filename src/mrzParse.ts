/**
 * MRZ parsing for ICAO 9303 TD1, TD2 and TD3 documents.
 *
 * Deliberately does no OCR: recognising glyphs is a camera concern with heavy
 * native dependencies, while turning MRZ *text* into validated BAC credentials
 * is deterministic, dependency-free and belongs here.
 *
 * The point of parsing rather than typing is the check digits. Every field
 * carries one, so an OCR misread can be caught **before** an NFC session is
 * started — otherwise a stray character surfaces as `INVALID_MRZ_KEY` after a
 * failed read, which looks like the reader is broken rather than the input.
 */

import { fromMrzDate, mrzCheckDigit, type BacKey } from './mrz';

/** ICAO 9303 machine-readable document formats. */
export type MrzFormat = 'TD1' | 'TD2' | 'TD3';

/** Names of the check digits a document can carry. */
export type MrzCheckName =
  'documentNumber' | 'birthDate' | 'expiryDate' | 'personalNumber' | 'composite';

export type ParsedMrz = {
  format: MrzFormat;
  /** True when every check digit present in the document verified. */
  valid: boolean;
  /** Which check digits failed. Empty when {@link valid} is true. */
  failedChecks: MrzCheckName[];
  /**
   * Ready to hand to `readPassport({ bacKey })`. Populated even when
   * {@link valid} is false, so a caller may still attempt a read — but a failed
   * check almost always means the read will fail too.
   */
  bacKey: BacKey;
  /** `P` for passport, `I`/`A`/`C` for ID cards, etc. */
  documentCode: string;
  issuingState: string;
  nationality: string;
  /** `M`, `F`, or `<`/`X` when unspecified. */
  sex: string;
  surname: string;
  /** Space-separated. */
  givenNames: string;
  /** Personal number, where the format carries one. */
  personalNumber?: string;
  /** The normalised lines the fields were read from. */
  lines: string[];
};

/** Line geometry per format: line count and exact line length. */
const GEOMETRY: Record<MrzFormat, { lines: number; length: number }> = {
  TD1: { lines: 3, length: 30 },
  TD2: { lines: 2, length: 36 },
  TD3: { lines: 2, length: 44 },
};

/**
 * Parses MRZ text into validated document fields.
 *
 * Input is normalised first: case folded, spaces removed, the `«` ligature
 * expanded to `<<`, blank lines dropped, and trailing fillers restored if OCR
 * clipped them. None of that alters alphanumerics — a misread character is
 * reported through {@link ParsedMrz.failedChecks}, never silently corrected.
 *
 * @throws if the text does not have the line count and length of any known format.
 */
export function parseMrz(text: string): ParsedMrz {
  const lines = normalise(text);
  const format = detectFormat(lines);

  if (!format) {
    throw new Error(
      `Could not recognise this as an MRZ. Expected 3 lines of 30, 2 of 36, or 2 of 44 characters; received ${
        lines.length ? lines.map((line) => line.length).join('/') : 'nothing'
      }.`
    );
  }

  const padded = lines.map((line) => line.padEnd(GEOMETRY[format].length, '<'));
  return format === 'TD1' ? parseTd1(padded) : parseTd2OrTd3(padded, format);
}

/**
 * Locates and parses an MRZ inside noisy text, such as OCR output covering a
 * whole passport page.
 *
 * OCR returns everything it can see — headings, the printed name, the visa page.
 * This picks out the candidate rows and tries the plausible groupings, so a
 * caller can hand over the raw recognised text without pre-cropping.
 *
 * Prefers a grouping whose check digits all verify. If none verify, the
 * best-parsing candidate is returned anyway with
 * {@link ParsedMrz.failedChecks} populated, which is the signal to re-scan.
 *
 * @returns the parsed MRZ, or null if no candidate looks like one.
 */
export function findMrz(text: string): ParsedMrz | null {
  const candidates = normalise(text).filter(isMrzLike);
  let fallback: ParsedMrz | null = null;

  // Three-line windows first: a TD1 document would otherwise have its last two
  // rows misread as a two-line format.
  for (const size of [3, 2]) {
    for (let start = 0; start + size <= candidates.length; start++) {
      const window = candidates.slice(start, start + size);
      let parsed: ParsedMrz;
      try {
        parsed = parseMrz(window.join('\n'));
      } catch {
        continue;
      }
      if (parsed.valid) {
        return parsed;
      }
      fallback ??= parsed;
    }
  }

  // Last resort: a lone TD2/TD3 second row.
  //
  // Everything the BAC key needs — document number, date of birth, expiry — and
  // the composite check digit all live on line 2. Line 1 carries only the name
  // and issuing state, and the chip returns those anyway. Insisting both rows
  // OCR cleanly roughly doubles the failure rate for no gain, so a verified
  // line 2 on its own is accepted, with the name fields left empty.
  for (const candidate of candidates) {
    const length = candidate.length === 44 ? 44 : candidate.length === 36 ? 36 : 0;
    if (!length) {
      continue;
    }
    try {
      // A synthetic, all-filler line 1 of the right width.
      const parsed = parseMrz(`${'<'.repeat(length)}\n${candidate}`);
      if (parsed.valid) {
        return parsed;
      }
      fallback ??= parsed;
    } catch {
      continue;
    }
  }

  return fallback;
}

/** Whether a line plausibly belongs to an MRZ rather than printed page text. */
function isMrzLike(line: string): boolean {
  if (line.length < 25) {
    return false;
  }
  const permitted = line.replace(/[^A-Z0-9<]/g, '').length;
  // MRZ rows are drawn from A-Z, 0-9 and '<' only; allow a little OCR noise.
  return permitted / line.length >= 0.9;
}

function normalise(text: string): string[] {
  return text
    .replace(/«/g, '<<')
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\s+/g, '').toUpperCase())
    .filter((line) => line.length > 0);
}

function detectFormat(lines: string[]): MrzFormat | null {
  for (const [format, geometry] of Object.entries(GEOMETRY) as [
    MrzFormat,
    { lines: number; length: number },
  ][]) {
    // Allow short lines (OCR clips trailing fillers) but never long ones.
    const fits =
      lines.length === geometry.lines && lines.every((line) => line.length <= geometry.length);
    // Require at least one line at full width, so arbitrary short text is not
    // mistaken for a heavily-clipped document.
    const anyFullWidth = lines.some((line) => line.length === geometry.length);
    if (fits && anyFullWidth) {
      return format;
    }
  }
  return null;
}

/** TD2 and TD3 share line 2's layout up to the optional/personal-number field. */
function parseTd2OrTd3(lines: string[], format: 'TD2' | 'TD3'): ParsedMrz {
  const [first, second] = lines as [string, string];
  const failedChecks: MrzCheckName[] = [];

  const documentNumberField = second.slice(0, 9);
  const documentNumberCheck = second.slice(9, 10);
  const nationality = strip(second.slice(10, 13));
  const birthDate = second.slice(13, 19);
  const birthDateCheck = second.slice(19, 20);
  const sex = second.slice(20, 21);
  const expiryDate = second.slice(21, 27);
  const expiryDateCheck = second.slice(27, 28);

  const documentNumber = strip(documentNumberField);
  verify(documentNumberField, documentNumberCheck, 'documentNumber', failedChecks);
  verify(birthDate, birthDateCheck, 'birthDate', failedChecks);
  verify(expiryDate, expiryDateCheck, 'expiryDate', failedChecks);

  // TD3 carries a 14-character personal number with its own check digit;
  // TD2's equivalent field is free-form optional data with no check digit.
  let personalNumber: string | undefined;
  let compositeSource: string;

  if (format === 'TD3') {
    const personalField = second.slice(28, 42);
    const personalCheck = second.slice(42, 43);
    personalNumber = strip(personalField) || undefined;
    // A wholly-empty personal number field uses '<' or '0' as its check digit.
    if (personalNumber !== undefined || (personalCheck !== '<' && personalCheck !== '0')) {
      verify(personalField, personalCheck, 'personalNumber', failedChecks);
    }
    compositeSource = second.slice(0, 10) + second.slice(13, 20) + second.slice(21, 43);
  } else {
    personalNumber = strip(second.slice(28, 35)) || undefined;
    compositeSource = second.slice(0, 10) + second.slice(13, 20) + second.slice(21, 35);
  }

  const compositeCheck = second.slice(GEOMETRY[format].length - 1);
  verify(compositeSource, compositeCheck, 'composite', failedChecks);

  const { surname, givenNames } = parseName(first.slice(5));

  return {
    format,
    valid: failedChecks.length === 0,
    failedChecks,
    bacKey: toBacKey(documentNumber, birthDate, expiryDate),
    documentCode: strip(first.slice(0, 2)),
    issuingState: strip(first.slice(2, 5)),
    nationality,
    sex,
    surname,
    givenNames,
    ...(personalNumber !== undefined ? { personalNumber } : {}),
    lines,
  };
}

function parseTd1(lines: string[]): ParsedMrz {
  const [first, second, third] = lines as [string, string, string];
  const failedChecks: MrzCheckName[] = [];

  const documentNumberField = first.slice(5, 14);
  const documentNumberCheck = first.slice(14, 15);
  const optionalData1 = first.slice(15, 30);

  // ICAO 9303-5: a document number over 9 characters keeps its first 9 in the
  // field, puts a filler in the check-digit position, and carries the remainder
  // plus the check digit for the whole number at the start of optional data 1.
  let documentNumber: string;
  if (documentNumberCheck === '<') {
    const terminated = optionalData1.split('<')[0] ?? '';
    const remainder = terminated.slice(0, -1);
    const fullCheck = terminated.slice(-1);
    documentNumber = strip(documentNumberField) + remainder;
    verify(documentNumber, fullCheck, 'documentNumber', failedChecks);
  } else {
    documentNumber = strip(documentNumberField);
    verify(documentNumberField, documentNumberCheck, 'documentNumber', failedChecks);
  }

  const birthDate = second.slice(0, 6);
  const birthDateCheck = second.slice(6, 7);
  const sex = second.slice(7, 8);
  const expiryDate = second.slice(8, 14);
  const expiryDateCheck = second.slice(14, 15);
  const nationality = strip(second.slice(15, 18));

  verify(birthDate, birthDateCheck, 'birthDate', failedChecks);
  verify(expiryDate, expiryDateCheck, 'expiryDate', failedChecks);

  const compositeSource =
    first.slice(5, 30) + second.slice(0, 7) + second.slice(8, 15) + second.slice(18, 29);
  verify(compositeSource, second.slice(29, 30), 'composite', failedChecks);

  const { surname, givenNames } = parseName(third);

  return {
    format: 'TD1',
    valid: failedChecks.length === 0,
    failedChecks,
    bacKey: toBacKey(documentNumber, birthDate, expiryDate),
    documentCode: strip(first.slice(0, 2)),
    issuingState: strip(first.slice(2, 5)),
    nationality,
    sex,
    surname,
    givenNames,
    lines,
  };
}

function toBacKey(documentNumber: string, birthDate: string, expiryDate: string): BacKey {
  return {
    documentNo: documentNumber,
    birthDate: fromMrzDate(birthDate, { kind: 'birth' }),
    expiryDate: fromMrzDate(expiryDate, { kind: 'expiry' }),
  };
}

/**
 * Splits an MRZ name field into surname and given names.
 *
 * `<<` separates surname from given names and a single `<` separates words, so
 * fillers become spaces before being collapsed — stripping them first would
 * run the given names together.
 */
function parseName(field: string): { surname: string; givenNames: string } {
  const [surnamePart = '', givenPart = ''] = field.split('<<');
  const toWords = (part: string) => part.replace(/</g, ' ').replace(/\s+/g, ' ').trim();
  return { surname: toWords(surnamePart), givenNames: toWords(givenPart) };
}

/** Removes filler characters. */
function strip(field: string): string {
  return field.replace(/</g, '');
}

function verify(
  field: string,
  expected: string,
  name: MrzCheckName,
  failures: MrzCheckName[]
): void {
  let actual: string;
  try {
    actual = mrzCheckDigit(field);
  } catch {
    // A character outside the MRZ alphabet cannot be checksummed, which is
    // itself a failure of this field.
    failures.push(name);
    return;
  }
  if (actual !== expected) {
    failures.push(name);
  }
}
