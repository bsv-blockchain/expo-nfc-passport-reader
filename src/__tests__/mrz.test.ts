import { deriveBacCredentials, fromMrzDate, mrzCheckDigit, toMrzDate } from '../mrz';

describe('fromMrzDate', () => {
  // The chip stores two-digit years, so expanding them needs a convention.
  // Reference year is injectable to keep these tests stable over time.
  it('expands expiry years into the current century', () => {
    expect(fromMrzDate('120415', { kind: 'expiry', referenceYear: 2026 })).toBe('2012-04-15');
    expect(fromMrzDate('310101', { kind: 'expiry', referenceYear: 2026 })).toBe('2031-01-01');
  });

  it('expands birth years with a sliding window against the reference year', () => {
    // 74 is in the future relative to 26, so it must be last century.
    expect(fromMrzDate('740812', { kind: 'birth', referenceYear: 2026 })).toBe('1974-08-12');
    // 10 is in the past, so this century.
    expect(fromMrzDate('100812', { kind: 'birth', referenceYear: 2026 })).toBe('2010-08-12');
    // Boundary: equal to the reference year stays in this century.
    expect(fromMrzDate('260101', { kind: 'birth', referenceYear: 2026 })).toBe('2026-01-01');
    expect(fromMrzDate('270101', { kind: 'birth', referenceYear: 2026 })).toBe('1927-01-01');
  });

  it('round-trips with toMrzDate', () => {
    expect(toMrzDate(fromMrzDate('740812', { kind: 'birth', referenceYear: 2026 }))).toBe('740812');
    expect(toMrzDate(fromMrzDate('120415', { kind: 'expiry', referenceYear: 2026 }))).toBe(
      '120415'
    );
  });

  it('rejects anything that is not six digits', () => {
    expect(() => fromMrzDate('?', { kind: 'birth' })).toThrow(/six digits/i);
    expect(() => fromMrzDate('', { kind: 'birth' })).toThrow(/six digits/i);
    expect(() => fromMrzDate('7408123', { kind: 'birth' })).toThrow(/six digits/i);
  });

  it('rejects calendar-invalid dates', () => {
    expect(() => fromMrzDate('150230', { kind: 'birth', referenceYear: 2026 })).toThrow(
      /not a valid date/i
    );
  });
});

describe('mrzCheckDigit', () => {
  // Vectors from the ICAO 9303 TD3 specimen:
  //   L898902C36UTO7408122F1204159ZE184226B<<<<<10
  it('computes the ICAO 9303 specimen check digits', () => {
    expect(mrzCheckDigit('L898902C3')).toBe('6');
    expect(mrzCheckDigit('740812')).toBe('2');
    expect(mrzCheckDigit('120415')).toBe('9');
  });

  it('treats < as zero', () => {
    expect(mrzCheckDigit('<<<<<<<<<')).toBe('0');
  });

  it('applies the repeating 7-3-1 weighting', () => {
    // A=10: 10*7 = 70 -> 0
    expect(mrzCheckDigit('A')).toBe('0');
    // AA: 10*7 + 10*3 = 100 -> 0
    expect(mrzCheckDigit('AA')).toBe('0');
    // AAA: 10*7 + 10*3 + 10*1 = 110 -> 0
    expect(mrzCheckDigit('AAA')).toBe('0');
    // Z=35: 35*7 = 245 -> 5
    expect(mrzCheckDigit('Z')).toBe('5');
  });

  it('rejects characters outside the MRZ alphabet', () => {
    expect(() => mrzCheckDigit('ABC-123')).toThrow(/invalid MRZ character/i);
  });
});

describe('toMrzDate', () => {
  it('converts YYYY-MM-DD to yyMMdd', () => {
    expect(toMrzDate('1974-08-12')).toBe('740812');
    expect(toMrzDate('2012-04-15')).toBe('120415');
    expect(toMrzDate('2000-01-01')).toBe('000101');
  });

  it('rejects malformed input rather than coercing it', () => {
    expect(() => toMrzDate('12-04-2015')).toThrow(/YYYY-MM-DD/);
    expect(() => toMrzDate('2015-4-5')).toThrow(/YYYY-MM-DD/);
    expect(() => toMrzDate('')).toThrow(/YYYY-MM-DD/);
    expect(() => toMrzDate('not a date')).toThrow(/YYYY-MM-DD/);
  });

  it('rejects calendar-invalid dates instead of rolling them over', () => {
    // The original used lenient platform date formatters, which silently
    // turned 2015-02-30 into 2015-03-02 and produced a wrong BAC key.
    expect(() => toMrzDate('2015-02-30')).toThrow(/not a valid date/i);
    expect(() => toMrzDate('2015-13-01')).toThrow(/not a valid date/i);
    expect(() => toMrzDate('2015-00-10')).toThrow(/not a valid date/i);
    expect(() => toMrzDate('2015-01-32')).toThrow(/not a valid date/i);
  });

  it('accepts leap days only in leap years', () => {
    expect(toMrzDate('2016-02-29')).toBe('160229');
    expect(() => toMrzDate('2015-02-29')).toThrow(/not a valid date/i);
  });
});

describe('deriveBacCredentials', () => {
  const specimen = {
    documentNo: 'L898902C3',
    birthDate: '1974-08-12',
    expiryDate: '2012-04-15',
  };

  it('derives the ICAO 9303 specimen MRZ key', () => {
    expect(deriveBacCredentials(specimen)).toEqual({
      documentNo: 'L898902C3',
      birthDate: '740812',
      expiryDate: '120415',
      mrzKey: 'L898902C3674081221204159',
    });
  });

  it('produces a 24-character MRZ key', () => {
    expect(deriveBacCredentials(specimen).mrzKey).toHaveLength(24);
  });

  it('pads short document numbers to 9 characters with <', () => {
    const { documentNo, mrzKey } = deriveBacCredentials({
      ...specimen,
      documentNo: '12345',
    });
    expect(documentNo).toBe('12345<<<<');
    // Check digit must be computed over the padded field, not the raw input.
    expect(mrzKey.slice(0, 10)).toBe(`12345<<<<${mrzCheckDigit('12345<<<<')}`);
  });

  it('uppercases and trims the document number', () => {
    expect(deriveBacCredentials({ ...specimen, documentNo: ' l898902c3 ' })).toEqual(
      deriveBacCredentials(specimen)
    );
  });

  it('rejects an empty document number', () => {
    expect(() => deriveBacCredentials({ ...specimen, documentNo: '   ' })).toThrow(
      /document number is required/i
    );
  });

  it('uses over-long document numbers in full rather than truncating', () => {
    // ICAO carries these across the TD1 optional-data field; the key seed is
    // computed over the whole number. Matches jmrtd's Util.computeKeySeed, which
    // pads up to 9 and otherwise leaves the number as-is.
    const { documentNo, mrzKey } = deriveBacCredentials({
      ...specimen,
      documentNo: 'DOCNUM1234567',
    });
    expect(documentNo).toBe('DOCNUM1234567');
    expect(mrzKey.startsWith(`DOCNUM1234567${mrzCheckDigit('DOCNUM1234567')}`)).toBe(true);
  });

  it('surfaces which date was wrong', () => {
    expect(() => deriveBacCredentials({ ...specimen, birthDate: 'nope' })).toThrow(/birthDate/);
    expect(() => deriveBacCredentials({ ...specimen, expiryDate: 'nope' })).toThrow(/expiryDate/);
  });
});
