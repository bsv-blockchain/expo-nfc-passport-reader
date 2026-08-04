import { findMrz, parseMrz } from '../mrzParse';

// Canonical ICAO 9303 specimen documents (Anna Maria Eriksson, Utopia).
const TD3 = [
  'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
  'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
].join('\n');

const TD2 = ['I<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<', 'D231458907UTO7408122F1204159<<<<<<<6'].join(
  '\n'
);

const TD1 = [
  'I<UTOD231458907<<<<<<<<<<<<<<<',
  '7408122F1204159UTO<<<<<<<<<<<6',
  'ERIKSSON<<ANNA<MARIA<<<<<<<<<<',
].join('\n');

describe('TD3 (passport, 2x44)', () => {
  it('extracts the fields', () => {
    const mrz = parseMrz(TD3);
    expect(mrz.format).toBe('TD3');
    expect(mrz.documentCode).toBe('P');
    expect(mrz.issuingState).toBe('UTO');
    expect(mrz.nationality).toBe('UTO');
    expect(mrz.sex).toBe('F');
    expect(mrz.surname).toBe('ERIKSSON');
    expect(mrz.givenNames).toBe('ANNA MARIA');
    expect(mrz.personalNumber).toBe('ZE184226B');
  });

  it('produces a bacKey readPassport can consume directly', () => {
    expect(parseMrz(TD3).bacKey).toEqual({
      documentNo: 'L898902C3',
      birthDate: '1974-08-12',
      expiryDate: '2012-04-15',
    });
  });

  it('verifies every check digit including the composite', () => {
    const mrz = parseMrz(TD3);
    expect(mrz.failedChecks).toEqual([]);
    expect(mrz.valid).toBe(true);
  });
});

describe('TD2 (ID card, 2x36)', () => {
  it('extracts the fields and validates', () => {
    const mrz = parseMrz(TD2);
    expect(mrz.format).toBe('TD2');
    expect(mrz.surname).toBe('ERIKSSON');
    expect(mrz.givenNames).toBe('ANNA MARIA');
    expect(mrz.bacKey).toEqual({
      documentNo: 'D23145890',
      birthDate: '1974-08-12',
      expiryDate: '2012-04-15',
    });
    expect(mrz.failedChecks).toEqual([]);
  });
});

describe('TD1 (ID card, 3x30)', () => {
  it('extracts the fields and validates', () => {
    const mrz = parseMrz(TD1);
    expect(mrz.format).toBe('TD1');
    expect(mrz.issuingState).toBe('UTO');
    expect(mrz.nationality).toBe('UTO');
    expect(mrz.sex).toBe('F');
    expect(mrz.surname).toBe('ERIKSSON');
    expect(mrz.givenNames).toBe('ANNA MARIA');
    expect(mrz.bacKey).toEqual({
      documentNo: 'D23145890',
      birthDate: '1974-08-12',
      expiryDate: '2012-04-15',
    });
    expect(mrz.failedChecks).toEqual([]);
  });
});

describe('catching OCR errors before an NFC session', () => {
  it('reports a misread that no single substitution can explain', () => {
    // 2 -> 3 in the birth date. Those glyphs are not confusable in OCR-B, so
    // this cannot be repaired and must be reported rather than guessed at.
    const corrupted = TD3.replace('7408122', '7408132');
    const mrz = parseMrz(corrupted);

    expect(mrz.valid).toBe(false);
    expect(mrz.failedChecks).toContain('birthDate');
  });

  it('still returns a bacKey so the caller can choose to try anyway', () => {
    const corrupted = TD3.replace('7408122F', '7408132F');
    expect(parseMrz(corrupted).bacKey.birthDate).toBe('1974-08-13');
  });

  it('repairs a B-for-8 misread instead of discarding the frame', () => {
    // B and 8 are the classic OCR-B confusion, and the check digit settles which
    // was meant — so this is corrected rather than merely reported.
    const corrupted = TD3.replace('L898902C36', 'LB98902C36');
    const mrz = parseMrz(corrupted);

    expect(mrz.bacKey.documentNo).toBe('L898902C3');
    expect(mrz.failedChecks).not.toContain('documentNumber');
  });
});

describe('OCR-friendly normalisation', () => {
  it('tolerates surrounding whitespace and lowercase', () => {
    const messy = TD3.split('\n')
      .map((line) => `  ${line.toLowerCase()}  `)
      .join('\n');
    expect(parseMrz(messy).bacKey).toEqual(parseMrz(TD3).bacKey);
  });

  it('strips spaces OCR inserts inside a line', () => {
    const spaced = TD3.split('\n')
      .map((line) => line.replace(/(.{10})/g, '$1 '))
      .join('\n');
    expect(parseMrz(spaced).valid).toBe(true);
  });

  it('treats the « ligature as two fillers', () => {
    const ligature = TD3.replace(/<</g, '«');
    expect(parseMrz(ligature).valid).toBe(true);
  });

  it('pads trailing fillers OCR dropped off the end of a line', () => {
    const truncated = TD3.split('\n')
      .map((line) => line.replace(/<+$/, ''))
      .join('\n');
    expect(parseMrz(truncated).valid).toBe(true);
  });

  it('ignores blank lines between rows', () => {
    expect(parseMrz(TD3.split('\n').join('\n\n')).valid).toBe(true);
  });
});

describe('unrecognisable input', () => {
  it('rejects text that is not an MRZ', () => {
    expect(() => parseMrz('just some words')).toThrow(/could not recognise/i);
  });

  it('rejects an empty string', () => {
    expect(() => parseMrz('')).toThrow(/could not recognise/i);
  });

  it('rejects a line longer than any known format', () => {
    expect(() => parseMrz(`${'X'.repeat(60)}\n${'Y'.repeat(60)}`)).toThrow(/could not recognise/i);
  });
});

describe('extended document numbers (TD1)', () => {
  // ICAO 9303-5: numbers over 9 characters keep their first 9 in the field,
  // put filler in the check-digit position, and carry the remainder plus the
  // check digit for the whole number at the start of optional data 1.
  //
  // DOCNUM1234567 -> field "DOCNUM123", remainder "4567", then the check digit
  // for the whole number (2), then a filler.
  const extended = [
    'I<UTODOCNUM123<45672<<<<<<<<<<',
    '7408122F1204159UTO<<<<<<<<<<<0',
    'ERIKSSON<<ANNA<MARIA<<<<<<<<<<',
  ].join('\n');

  it('reassembles the full document number from optional data', () => {
    const mrz = parseMrz(extended);
    expect(mrz.bacKey.documentNo).toBe('DOCNUM1234567');
  });

  it('accepts the reassembled number when its check digit verifies', () => {
    expect(parseMrz(extended).failedChecks).not.toContain('documentNumber');
  });

  it('reports a reassembled number whose check digit cannot be reconciled', () => {
    const wrong = extended.replace('45672<', '45677<');
    expect(parseMrz(wrong).failedChecks).toContain('documentNumber');
  });
});

describe('findMrz — locating an MRZ in OCR output', () => {
  // What ML Kit actually returns for a passport photo page: headings, printed
  // fields, then the MRZ at the bottom.
  const ocrNoise = [
    'PASSPORT',
    'UTOPIA',
    'Type P  Code UTO  Passport No L898902C3',
    'Surname ERIKSSON',
    'Given names ANNA MARIA',
    'Nationality UTOPIAN  Date of birth 12 AUG 1974',
  ].join('\n');

  it('finds a TD3 MRZ below page text', () => {
    const found = findMrz(`${ocrNoise}\n${TD3}`);
    expect(found).not.toBeNull();
    expect(found!.format).toBe('TD3');
    expect(found!.valid).toBe(true);
    expect(found!.bacKey.documentNo).toBe('L898902C3');
  });

  it('finds a TD1 MRZ, preferring the three-line reading', () => {
    const found = findMrz(`${ocrNoise}\n${TD1}`);
    expect(found!.format).toBe('TD1');
    expect(found!.valid).toBe(true);
  });

  it('finds a TD2 MRZ', () => {
    expect(findMrz(`${ocrNoise}\n${TD2}`)!.format).toBe('TD2');
  });

  it('returns null when there is no MRZ to find', () => {
    expect(findMrz(ocrNoise)).toBeNull();
  });

  it('returns a failing candidate rather than null, so the caller can re-scan', () => {
    // 2 -> 3 in the birth date: not a confusable glyph pair, so unrepairable.
    const corrupted = TD3.replace('7408122F', '7408132F');
    const found = findMrz(`${ocrNoise}\n${corrupted}`);

    expect(found).not.toBeNull();
    expect(found!.valid).toBe(false);
    expect(found!.failedChecks).toContain('birthDate');
  });

  it('prefers the valid MRZ when the page also contains a misread copy', () => {
    const corrupted = TD3.replace('L898902C36', 'LB98902C36');
    const found = findMrz(`${corrupted}\n${ocrNoise}\n${TD3}`);
    expect(found!.valid).toBe(true);
  });
});

describe('findMrz — recovering from a partial scan', () => {
  const td3Line2 = 'L898902C36UTO7408122F1204159ZE184226B<<<<<10';
  const td2Line2 = 'D231458907UTO7408122F1204159<<<<<<<6';

  it('accepts a lone TD3 line 2, which carries everything the BAC key needs', () => {
    const found = findMrz(`SOME PRINTED HEADING\n${td3Line2}`);

    expect(found).not.toBeNull();
    expect(found!.valid).toBe(true);
    expect(found!.bacKey).toEqual({
      documentNo: 'L898902C3',
      birthDate: '1974-08-12',
      expiryDate: '2012-04-15',
    });
    // The name lives on line 1, which was not read. The chip supplies it.
    expect(found!.surname).toBe('');
  });

  it('accepts a lone TD2 line 2', () => {
    const found = findMrz(td2Line2);
    expect(found!.valid).toBe(true);
    expect(found!.bacKey.documentNo).toBe('D23145890');
  });

  it('still prefers a complete two-line read over a lone line 2', () => {
    const found = findMrz(`${TD3}\n${td3Line2}`);
    expect(found!.surname).toBe('ERIKSSON');
  });
});

describe('check-digit guided OCR repair', () => {
  // ML Kit reads OCR-B imperfectly and confuses a known set of glyph pairs.
  // A field's check digit is a strong constraint, so a single-character misread
  // can be corrected rather than merely reported.

  it('repairs O misread for 0 in the document number', () => {
    // L898902C3 -> LB98902C3 would be ambiguous; use a 0/O confusion instead.
    const withZero = TD3.replace('L898902C36', 'L8989O2C36');
    const mrz = parseMrz(withZero);

    expect(mrz.bacKey.documentNo).toBe('L898902C3');
    expect(mrz.valid).toBe(true);
    expect(mrz.repairs.join(' ')).toMatch(/documentNumber/);
  });

  it('repairs letters that cannot occur in a date field', () => {
    // 740812 -> 74O8I2: O for 0 and I for 1, both impossible in a date.
    const withLetters = TD3.replace('7408122F', '74O8I22F');
    const mrz = parseMrz(withLetters);

    expect(mrz.bacKey.birthDate).toBe('1974-08-12');
    expect(mrz.repairs.length).toBeGreaterThan(0);
  });

  it('repairs the expiry date', () => {
    const withLetters = TD3.replace('1204159', 'I2O4159');
    expect(parseMrz(withLetters).bacKey.expiryDate).toBe('2012-04-15');
  });

  it('only accepts a repair that satisfies the check digit', () => {
    // Two characters wrong in a way no single substitution can fix.
    const broken = TD3.replace('L898902C36', 'XY98902C36');
    const mrz = parseMrz(broken);

    expect(mrz.valid).toBe(false);
    expect(mrz.failedChecks).toContain('documentNumber');
    // Must not have invented a plausible-looking value.
    expect(mrz.bacKey.documentNo).toBe('XY98902C3');
  });

  it('leaves a correct MRZ untouched and reports no repairs', () => {
    const mrz = parseMrz(TD3);
    expect(mrz.repairs).toEqual([]);
    expect(mrz.valid).toBe(true);
  });

  it('lets findMrz recover a frame that would otherwise be discarded', () => {
    const withZero = TD3.replace('L898902C36', 'L8989O2C36');
    const found = findMrz(`SOME HEADING\n${withZero}`);

    expect(found).not.toBeNull();
    expect(found!.valid).toBe(true);
    expect(found!.bacKey.documentNo).toBe('L898902C3');
  });
});
