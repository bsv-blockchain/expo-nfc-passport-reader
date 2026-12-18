import { Platform } from 'react-native';

import nativeModuleDefault from '../NfcPassportReaderModule';
import {
  addNfcStateChangedListener,
  addTagDiscoveredListener,
  authenticateChip,
  isNfcEnabled,
  isNfcSupported,
  NfcPassportReaderError,
  NfcPassportReaderErrorCode,
  openNfcSettings,
  readPassport,
  stopReading,
  verifyMasterList,
} from '../index';

// These factories are hoisted above the imports above, so they must be
// self-contained — they cannot close over module-scope constants.
jest.mock('../NfcPassportReaderModule', () => ({
  __esModule: true,
  default: {
    readPassport: jest.fn(),
    authenticateChip: jest.fn(),
    stopReading: jest.fn(),
    isNfcSupported: jest.fn(),
    isNfcEnabled: jest.fn(),
    openNfcSettings: jest.fn(),
    verifyMasterList: jest.fn(),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));
jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));

const mockNative = nativeModuleDefault as unknown as Record<string, jest.Mock>;
const mockPlatform = Platform as { OS: 'android' | 'ios' };

const validOptions = {
  bacKey: { documentNo: 'L898902C3', birthDate: '1974-08-12', expiryDate: '2012-04-15' },
};

// Native returns raw yyMMdd; the JS layer expands the century.
const nativeResult = {
  birthDate: '740812',
  documentNo: 'L898902C3',
  expiryDate: '120415',
  firstName: 'ANNA MARIA',
  lastName: 'ERIKSSON',
  gender: 'F',
  nationality: 'UTO',
  mrz: 'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
  verification: {
    passportCorrectlySigned: true,
    documentSigningCertificateVerified: true,
    passportDataNotTampered: true,
    errors: [],
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPlatform.OS = 'android';
  mockNative.readPassport.mockResolvedValue(nativeResult);
  mockNative.isNfcSupported.mockResolvedValue(true);
  mockNative.isNfcEnabled.mockResolvedValue(true);
  mockNative.openNfcSettings.mockResolvedValue(true);
});

describe('readPassport', () => {
  it('derives the BAC key in JS and hands normalised values to native', async () => {
    await readPassport(validOptions);

    expect(mockNative.readPassport).toHaveBeenCalledWith(
      expect.objectContaining({
        documentNo: 'L898902C3',
        birthDate: '740812',
        expiryDate: '120415',
        mrzKey: 'L898902C3674081221204159',
      })
    );
  });

  it('defaults includeImages to false and timeoutMs to 60s', async () => {
    await readPassport(validOptions);

    expect(mockNative.readPassport).toHaveBeenCalledWith(
      expect.objectContaining({ includeImages: false, timeoutMs: 60000 })
    );
  });

  it('passes through includeImages, timeoutMs and masterListPath', async () => {
    await readPassport({
      ...validOptions,
      includeImages: true,
      timeoutMs: 15000,
      masterListPath: '/tmp/csca.pem',
    });

    expect(mockNative.readPassport).toHaveBeenCalledWith(
      expect.objectContaining({
        includeImages: true,
        timeoutMs: 15000,
        masterListPath: '/tmp/csca.pem',
      })
    );
  });

  it('expands the chip two-digit years into ISO dates', async () => {
    await expect(readPassport(validOptions)).resolves.toMatchObject({
      birthDate: '1974-08-12',
      expiryDate: '2012-04-15',
    });
  });

  it('passes every other native field through untouched', async () => {
    const { birthDate, expiryDate, ...rest } = nativeResult;
    await expect(readPassport(validOptions)).resolves.toMatchObject(rest);
  });

  it('reports an uninterpretable chip date as READ_FAILED', async () => {
    mockNative.readPassport.mockResolvedValue({ ...nativeResult, birthDate: '?' });

    await expect(readPassport(validOptions)).rejects.toMatchObject({
      code: NfcPassportReaderErrorCode.READ_FAILED,
    });
  });

  it('rejects an invalid bacKey as INVALID_BAC_KEY without touching native', async () => {
    const failure = readPassport({
      bacKey: { documentNo: 'L898902C3', birthDate: '2015-02-30', expiryDate: '2012-04-15' },
    });

    await expect(failure).rejects.toBeInstanceOf(NfcPassportReaderError);
    await expect(failure).rejects.toMatchObject({
      code: NfcPassportReaderErrorCode.INVALID_BAC_KEY,
    });
    expect(mockNative.readPassport).not.toHaveBeenCalled();
  });

  it('rejects with BUSY while a read is already in flight', async () => {
    let release: (value: unknown) => void = () => {};
    mockNative.readPassport.mockReturnValue(new Promise((resolve) => (release = resolve)));

    const first = readPassport(validOptions);
    await expect(readPassport(validOptions)).rejects.toMatchObject({
      code: NfcPassportReaderErrorCode.BUSY,
    });

    release(nativeResult);
    await first;
    expect(mockNative.readPassport).toHaveBeenCalledTimes(1);
  });

  it('clears the in-flight guard after a failed read', async () => {
    mockNative.readPassport.mockRejectedValueOnce(new Error('tag lost'));
    await expect(readPassport(validOptions)).rejects.toThrow('tag lost');

    mockNative.readPassport.mockResolvedValue(nativeResult);
    await expect(readPassport(validOptions)).resolves.toMatchObject({
      documentNo: 'L898902C3',
    });
  });
});

describe('Active Authentication challenge', () => {
  it('passes a caller challenge to native, lower-cased', async () => {
    await readPassport({ ...validOptions, activeAuthChallenge: '0123456789ABCDEF' });

    expect(mockNative.readPassport).toHaveBeenCalledWith(
      expect.objectContaining({ activeAuthChallenge: '0123456789abcdef' })
    );
  });

  it('leaves the challenge to native when none is given', async () => {
    await readPassport(validOptions);

    expect(mockNative.readPassport.mock.calls[0][0]).not.toHaveProperty('activeAuthChallenge');
  });

  it.each([
    ['too short', '0123456789abcd'],
    ['too long', '0123456789abcdef00'],
    ['not hex', '0123456789abcdeg'],
    ['empty', ''],
  ])('rejects a challenge that is %s as INVALID_CHALLENGE without touching native', async (_, challenge) => {
    await expect(readPassport({ ...validOptions, activeAuthChallenge: challenge })).rejects.toMatchObject({
      code: NfcPassportReaderErrorCode.INVALID_CHALLENGE,
    });
    expect(mockNative.readPassport).not.toHaveBeenCalled();
  });

  it('passes the AA evidence and raw data groups through', async () => {
    const evidence = {
      accessControl: 'PACE',
      chipAuthentication: 'notSupported',
      dataGroups: { DG14: 'MTQ=', DG15: 'MTU=' },
      activeAuthentication: { challenge: '0123456789abcdef', signature: 'c2ln', verified: true },
    };
    mockNative.readPassport.mockResolvedValue({ ...nativeResult, ...evidence });

    await expect(readPassport(validOptions)).resolves.toMatchObject(evidence);
  });
});

describe('authenticateChip', () => {
  const chipOptions = { bacKey: validOptions.bacKey, challenge: '0123456789abcdef' };
  const nativeChip = {
    accessControl: 'BAC',
    chipAuthentication: 'notSupported',
    sod: 'c29k',
    dataGroups: { DG15: 'MTU=' },
    activeAuthentication: { challenge: '0123456789abcdef', signature: 'c2ln', verified: true },
  };

  beforeEach(() => {
    mockNative.authenticateChip.mockResolvedValue(nativeChip);
  });

  it('hands native the BAC material and the challenge, and nothing for images or a master list', async () => {
    await authenticateChip({ ...chipOptions, challenge: 'FEDCBA9876543210' });

    const sent = mockNative.authenticateChip.mock.calls[0][0];
    expect(sent).toMatchObject({
      documentNo: 'L898902C3',
      birthDate: '740812',
      expiryDate: '120415',
      mrzKey: 'L898902C3674081221204159',
      challenge: 'fedcba9876543210',
      timeoutMs: 60000,
      useExtendedMode: false,
    });
    expect(sent).not.toHaveProperty('includeImages');
    expect(sent).not.toHaveProperty('masterListPath');
  });

  it('returns what native found', async () => {
    await expect(authenticateChip(chipOptions)).resolves.toEqual(nativeChip);
  });

  it('requires a valid challenge', async () => {
    await expect(authenticateChip({ ...chipOptions, challenge: 'abc' })).rejects.toMatchObject({
      code: NfcPassportReaderErrorCode.INVALID_CHALLENGE,
    });
    expect(mockNative.authenticateChip).not.toHaveBeenCalled();
  });

  it('rejects an invalid bacKey as INVALID_BAC_KEY', async () => {
    await expect(
      authenticateChip({ ...chipOptions, bacKey: { ...chipOptions.bacKey, birthDate: '2015-02-30' } })
    ).rejects.toMatchObject({ code: NfcPassportReaderErrorCode.INVALID_BAC_KEY });
    expect(mockNative.authenticateChip).not.toHaveBeenCalled();
  });

  it('shares the one NFC session with readPassport', async () => {
    let release: (value: unknown) => void = () => {};
    mockNative.readPassport.mockReturnValue(new Promise((resolve) => (release = resolve)));

    const read = readPassport(validOptions);
    await expect(authenticateChip(chipOptions)).rejects.toMatchObject({
      code: NfcPassportReaderErrorCode.BUSY,
    });

    release(nativeResult);
    await read;
    await expect(authenticateChip(chipOptions)).resolves.toEqual(nativeChip);
  });

  it('clears the guard after a failed authentication', async () => {
    mockNative.authenticateChip.mockRejectedValueOnce(new Error('tag lost'));
    await expect(authenticateChip(chipOptions)).rejects.toThrow('tag lost');
    await expect(readPassport(validOptions)).resolves.toMatchObject({ documentNo: 'L898902C3' });
  });
});

describe('platform behaviour', () => {
  it('isNfcEnabled delegates to native on Android', async () => {
    mockNative.isNfcEnabled.mockResolvedValue(false);
    await expect(isNfcEnabled()).resolves.toBe(false);
    expect(mockNative.isNfcEnabled).toHaveBeenCalled();
  });

  it('isNfcEnabled falls back to isNfcSupported on iOS, where NFC cannot be toggled', async () => {
    mockPlatform.OS = 'ios';
    await expect(isNfcEnabled()).resolves.toBe(true);
    expect(mockNative.isNfcEnabled).not.toHaveBeenCalled();
    expect(mockNative.isNfcSupported).toHaveBeenCalled();
  });

  it('openNfcSettings resolves false on iOS instead of throwing', async () => {
    mockPlatform.OS = 'ios';
    await expect(openNfcSettings()).resolves.toBe(false);
    expect(mockNative.openNfcSettings).not.toHaveBeenCalled();
  });

  it('isNfcSupported works on both platforms', async () => {
    mockPlatform.OS = 'ios';
    await expect(isNfcSupported()).resolves.toBe(true);
    mockPlatform.OS = 'android';
    await expect(isNfcSupported()).resolves.toBe(true);
  });

  it('stopReading reaches native on both platforms', () => {
    stopReading();
    mockPlatform.OS = 'ios';
    stopReading();
    expect(mockNative.stopReading).toHaveBeenCalledTimes(2);
  });
});

describe('verifyMasterList', () => {
  it('reports what a signed list contains, on both platforms', async () => {
    mockNative.verifyMasterList.mockResolvedValue({ certificateCount: 581, signed: true });
    for (const os of ['ios', 'android'] as const) {
      mockPlatform.OS = os;
      await expect(verifyMasterList('/tmp/icao.ml')).resolves.toEqual({
        certificateCount: 581,
        signed: true,
      });
    }
    expect(mockNative.verifyMasterList).toHaveBeenCalledWith('/tmp/icao.ml');
  });

  it('does not swallow a verification failure', async () => {
    // Reporting an unverified list as usable is the one outcome that must not happen:
    // the caller would adopt it and every forged document signed by its CSCAs would
    // then verify cleanly.
    mockNative.verifyMasterList.mockRejectedValue(new Error('signature does not verify'));
    await expect(verifyMasterList('/tmp/tampered.ml')).rejects.toThrow(/does not verify/);
  });

  it('does not start a read, so it cannot collide with one', async () => {
    mockNative.verifyMasterList.mockResolvedValue({ certificateCount: 4, signed: false });
    await verifyMasterList('/tmp/list.pem');
    expect(mockNative.readPassport).not.toHaveBeenCalled();
  });
});

describe('event listeners', () => {
  it('subscribes on Android', () => {
    addTagDiscoveredListener(() => {});
    addNfcStateChangedListener(() => {});
    expect(mockNative.addListener).toHaveBeenCalledWith('onTagDiscovered', expect.any(Function));
    expect(mockNative.addListener).toHaveBeenCalledWith('onNfcStateChanged', expect.any(Function));
  });

  it('returns a removable no-op subscription on iOS rather than undefined', () => {
    mockPlatform.OS = 'ios';

    const subscription = addTagDiscoveredListener(() => {});

    expect(mockNative.addListener).not.toHaveBeenCalled();
    // Callers should never have to null-check or branch on platform.
    expect(() => subscription.remove()).not.toThrow();
  });
});
