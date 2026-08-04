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
   * Corrections applied to recover from OCR misreads, as
   * `"field: before -> after"`. Each was accepted only because it made the
   * field's check digit verify, so nothing here is a guess — but the list exists
   * so repairs are visible rather than silent.
   */
  repairs: string[];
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

/**
 * Glyph groups OCR confuses in OCR-B.
 *
 * Each group is mutually substitutable; the digit comes first so numeric fields
 * can be coerced towards it. These are the pairs that actually show up reading
 * MRZ strips — not a general homoglyph table.
 */
const CONFUSION_GROUPS = [
  ['0', 'O', 'D', 'Q', 'U'],
  ['1', 'I', 'L', 'T'],
  ['2', 'Z'],
  ['4', 'A'],
  ['5', 'S'],
  ['6', 'G', 'C'],
  ['7', 'T'],
  ['8', 'B'],
  ['9', 'G', 'Q'],
] as const;

/**
 * Confusion pairs ranked by how often they actually occur, 1 being most likely.
 *
 * Ranking matters because a check digit is only one digit and the composite is
 * only one more, so two different substitutions can both satisfy both — and they
 * genuinely do: correcting `L8989O2C3` by `L->T` shifts the composite by +56 and
 * by `O->0` shifts it by -24, which are congruent mod 10. Without a likelihood
 * order, the arbitrary choice wins and produces a wrong document number.
 *
 * Any pair not listed falls back to {@link DEFAULT_RANK}.
 */
const CONFUSION_RANKS: Record<string, number> = {
  '0O': 1,
  '1I': 1,
  '5S': 2,
  '8B': 2,
  '2Z': 2,
  '6G': 3,
  '0D': 4,
  '0Q': 4,
  '1L': 4,
  '4A': 4,
  '9G': 5,
  '0U': 5,
  '1T': 5,
  '7T': 5,
  '6C': 5,
  '9Q': 5,
};

const DEFAULT_RANK = 6;

function confusionRank(a: string, b: string): number {
  return CONFUSION_RANKS[`${a}${b}`] ?? CONFUSION_RANKS[`${b}${a}`] ?? DEFAULT_RANK;
}

/** Which characters a field is allowed to contain. */
type CharClass = 'numeric' | 'alphanumeric';

/** Alternatives OCR might have meant, most plausible first. */
function alternatives(character: string): string[] {
  const result = new Set<string>();
  for (const group of CONFUSION_GROUPS) {
    if ((group as readonly string[]).includes(character)) {
      for (const member of group) {
        if (member !== character) {
          result.add(member);
        }
      }
    }
  }
  return [...result].sort((a, b) => confusionRank(character, a) - confusionRank(character, b));
}

/**
 * Forces a field into its allowed character class.
 *
 * A letter in a date field is unambiguously a misread — dates are six digits —
 * so mapping it to the digit it was confused with is safe and needs no guessing.
 */
function coerce(field: string, charClass: CharClass): string {
  if (charClass !== 'numeric') {
    return field;
  }
  return [...field]
    .map((character) => {
      if (character >= '0' && character <= '9') {
        return character;
      }
      const group = CONFUSION_GROUPS.find((candidate) =>
        (candidate as readonly string[]).includes(character)
      );
      // group[0] is the digit member.
      return group ? group[0] : character;
    })
    .join('');
}

/**
 * Repairs a field so it satisfies its check digit, if a single substitution can.
 *
 * The check digit is a strong constraint, so this corrects the common
 * single-character misread instead of throwing the whole frame away. A repair is
 * accepted **only** when the check digit then verifies — no value is ever
 * invented, and a field needing two corrections is left alone and reported.
 */
function repairCandidates(field: string, expectedCheck: string, charClass: CharClass): string[] {
  const checks = (candidate: string) => {
    try {
      return mrzCheckDigit(candidate) === expectedCheck;
    } catch {
      return false;
    }
  };

  const coerced = coerce(field, charClass);
  if (checks(coerced)) {
    return [coerced];
  }

  // Every single-character substitution that satisfies the check digit. There is
  // often more than one — a check digit is a single digit, so roughly one in ten
  // wrong substitutions satisfies it by chance. Returning them all lets the
  // caller disambiguate with the composite check digit instead of picking
  // arbitrarily, which is how L8989O2C3 was "repaired" to T8989O2C3.
  const scored: { candidate: string; rank: number }[] = [];
  for (let index = 0; index < coerced.length; index++) {
    const original = coerced[index]!;
    for (const replacement of alternatives(original)) {
      if (charClass === 'numeric' && (replacement < '0' || replacement > '9')) {
        continue;
      }
      const candidate = coerced.slice(0, index) + replacement + coerced.slice(index + 1);
      if (checks(candidate)) {
        scored.push({ candidate, rank: confusionRank(original, replacement) });
      }
    }
  }

  // Most plausible misread first, so a caller taking the head gets the best
  // available explanation rather than the leftmost one.
  return scored.sort((a, b) => a.rank - b.rank).map((entry) => entry.candidate);
}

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

  // Repair the three BAC-relevant fields before checking them: a single glyph
  // misread is recoverable, and the check digits prove the correction.
  //
  // Where a field's own check digit admits several candidates, the composite
  // check digit — which spans all three fields — decides between them. Only if
  // that still leaves it ambiguous is the field left alone and reported, because
  // guessing at key material is worse than retrying the frame.
  const repairs: string[] = [];
  const chosen = chooseRepairs(
    {
      documentNumber: repairCandidates(documentNumberField, documentNumberCheck, 'alphanumeric'),
      birthDate: repairCandidates(birthDate, birthDateCheck, 'numeric'),
      expiryDate: repairCandidates(expiryDate, expiryDateCheck, 'numeric'),
    },
    { documentNumber: documentNumberField, birthDate, expiryDate },
    (fields) => {
      const rebuilt =
        fields.documentNumber +
        second.slice(9, 13) +
        fields.birthDate +
        second.slice(19, 21) +
        fields.expiryDate +
        second.slice(27);
      const source =
        format === 'TD3'
          ? rebuilt.slice(0, 10) + rebuilt.slice(13, 20) + rebuilt.slice(21, 43)
          : rebuilt.slice(0, 10) + rebuilt.slice(13, 20) + rebuilt.slice(21, 35);
      try {
        return mrzCheckDigit(source) === second.slice(GEOMETRY[format].length - 1);
      } catch {
        return false;
      }
    },
    repairs
  );

  const documentNumberFixed = chosen.documentNumber;
  const birthDateFixed = chosen.birthDate;
  const expiryDateFixed = chosen.expiryDate;

  const documentNumber = strip(documentNumberFixed);
  verify(documentNumberFixed, documentNumberCheck, 'documentNumber', failedChecks);
  verify(birthDateFixed, birthDateCheck, 'birthDate', failedChecks);
  verify(expiryDateFixed, expiryDateCheck, 'expiryDate', failedChecks);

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

  // The composite spans the repaired fields, so check it against those.
  const repairedSecond =
    documentNumberFixed +
    second.slice(9, 13) +
    birthDateFixed +
    second.slice(19, 21) +
    expiryDateFixed +
    second.slice(27);
  compositeSource =
    format === 'TD3'
      ? repairedSecond.slice(0, 10) + repairedSecond.slice(13, 20) + repairedSecond.slice(21, 43)
      : repairedSecond.slice(0, 10) + repairedSecond.slice(13, 20) + repairedSecond.slice(21, 35);

  const compositeCheck = second.slice(GEOMETRY[format].length - 1);
  verify(compositeSource, compositeCheck, 'composite', failedChecks);

  const { surname, givenNames } = parseName(first.slice(5));

  return {
    format,
    valid: failedChecks.length === 0,
    failedChecks,
    repairs,
    bacKey: toBacKey(documentNumber, birthDateFixed, expiryDateFixed),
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

type RepairFields = { documentNumber: string; birthDate: string; expiryDate: string };

/**
 * Picks one repair per field, using the composite check digit to disambiguate.
 *
 * Prefers a combination that satisfies the composite. Failing that, falls back to
 * fields whose own check digit admitted exactly one candidate — an ambiguous
 * field keeps its original value and is reported as failing.
 */
function chooseRepairs(
  candidates: Record<keyof RepairFields, string[]>,
  original: RepairFields,
  compositeHolds: (fields: RepairFields) => boolean,
  repairs: string[]
): RepairFields {
  const options = (key: keyof RepairFields) =>
    candidates[key].length > 0 ? candidates[key] : [original[key]];

  for (const documentNumber of options('documentNumber')) {
    for (const birthDate of options('birthDate')) {
      for (const expiryDate of options('expiryDate')) {
        const combination = { documentNumber, birthDate, expiryDate };
        if (compositeHolds(combination)) {
          record(combination, original, repairs);
          return combination;
        }
      }
    }
  }

  // No combination satisfies the composite — it may itself be misread. Accept
  // only fields where the correction was unambiguous.
  const settled: RepairFields = {
    documentNumber:
      candidates.documentNumber.length === 1
        ? candidates.documentNumber[0]!
        : original.documentNumber,
    birthDate: candidates.birthDate.length === 1 ? candidates.birthDate[0]! : original.birthDate,
    expiryDate:
      candidates.expiryDate.length === 1 ? candidates.expiryDate[0]! : original.expiryDate,
  };
  record(settled, original, repairs);
  return settled;
}

function record(chosen: RepairFields, original: RepairFields, repairs: string[]): void {
  for (const key of Object.keys(chosen) as (keyof RepairFields)[]) {
    if (chosen[key] !== original[key]) {
      repairs.push(`${key}: ${original[key]} -> ${chosen[key]}`);
    }
  }
}

/** Repairs a single field where no composite is available to disambiguate. */
function applyRepair(
  field: string,
  expectedCheck: string,
  charClass: CharClass,
  name: MrzCheckName,
  repairs: string[]
): string {
  const candidates = repairCandidates(field, expectedCheck, charClass);
  // Only an unambiguous correction is accepted here.
  if (candidates.length !== 1 || candidates[0] === field) {
    return candidates.length === 1 ? candidates[0]! : field;
  }
  repairs.push(`${name}: ${field} -> ${candidates[0]}`);
  return candidates[0]!;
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
  const repairs: string[] = [];
  let documentNumber: string;
  if (documentNumberCheck === '<') {
    const terminated = optionalData1.split('<')[0] ?? '';
    const remainder = terminated.slice(0, -1);
    const fullCheck = terminated.slice(-1);
    documentNumber = applyRepair(
      strip(documentNumberField) + remainder,
      fullCheck,
      'alphanumeric',
      'documentNumber',
      repairs
    );
    verify(documentNumber, fullCheck, 'documentNumber', failedChecks);
  } else {
    const fixed = applyRepair(
      documentNumberField,
      documentNumberCheck,
      'alphanumeric',
      'documentNumber',
      repairs
    );
    documentNumber = strip(fixed);
    verify(fixed, documentNumberCheck, 'documentNumber', failedChecks);
  }

  const birthDateCheck = second.slice(6, 7);
  const sex = second.slice(7, 8);
  const expiryDateCheck = second.slice(14, 15);
  const nationality = strip(second.slice(15, 18));

  const birthDate = applyRepair(
    second.slice(0, 6),
    birthDateCheck,
    'numeric',
    'birthDate',
    repairs
  );
  const expiryDate = applyRepair(
    second.slice(8, 14),
    expiryDateCheck,
    'numeric',
    'expiryDate',
    repairs
  );

  verify(birthDate, birthDateCheck, 'birthDate', failedChecks);
  verify(expiryDate, expiryDateCheck, 'expiryDate', failedChecks);

  const compositeSource =
    first.slice(5, 30) +
    birthDate +
    birthDateCheck +
    expiryDate +
    expiryDateCheck +
    second.slice(18, 29);
  verify(compositeSource, second.slice(29, 30), 'composite', failedChecks);

  const { surname, givenNames } = parseName(third);

  return {
    format: 'TD1',
    valid: failedChecks.length === 0,
    failedChecks,
    repairs,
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
