// The config-plugin mods are async and depend on a full prebuild context, so
// these tests exercise the plugin's transforms directly with fake mod results.
jest.mock('expo/config-plugins', () => ({
  createRunOncePlugin: (plugin) => plugin,
  withInfoPlist: (config, action) => {
    config.__infoPlistActions.push(action);
    return config;
  },
  withEntitlementsPlist: (config, action) => {
    config.__entitlementsActions.push(action);
    return config;
  },
}));

const { withNfcPassportReader, DEFAULT_SELECT_IDENTIFIERS } = require('../index');

const SELECT_IDENTIFIERS = 'com.apple.developer.nfc.readersession.iso7816.select-identifiers';
const READER_FORMATS = 'com.apple.developer.nfc.readersession.formats';

/** Runs the plugin and returns the resulting Info.plist and entitlements. */
function apply(options, { infoPlist = {}, entitlements = {} } = {}) {
  const config = { __infoPlistActions: [], __entitlementsActions: [] };
  withNfcPassportReader(config, options);

  const info = config.__infoPlistActions.reduce(
    (acc, action) => action({ modResults: acc.modResults }),
    { modResults: infoPlist }
  ).modResults;

  const ents = config.__entitlementsActions.reduce(
    (acc, action) => action({ modResults: acc.modResults }),
    { modResults: entitlements }
  ).modResults;

  return { infoPlist: info, entitlements: ents };
}

describe('Info.plist', () => {
  it('adds a usage description, without which iOS never shows the NFC sheet', () => {
    const { infoPlist } = apply();
    expect(infoPlist.NFCReaderUsageDescription).toMatch(/passport|ID card/i);
  });

  it('uses a caller-supplied usage description', () => {
    const { infoPlist } = apply({ nfcReaderUsageDescription: 'Scan your ID.' });
    expect(infoPlist.NFCReaderUsageDescription).toBe('Scan your ID.');
  });

  it('never overwrites a description the app author already set', () => {
    const { infoPlist } = apply(
      { nfcReaderUsageDescription: 'Ours' },
      { infoPlist: { NFCReaderUsageDescription: 'Theirs' } }
    );
    expect(infoPlist.NFCReaderUsageDescription).toBe('Theirs');
  });

  it('declares the ICAO LDS1 application identifier', () => {
    const { infoPlist } = apply();
    // Without this AID iOS will not talk to a passport at all.
    expect(infoPlist[SELECT_IDENTIFIERS]).toContain('A0000002471001');
    expect(infoPlist[SELECT_IDENTIFIERS]).toEqual(DEFAULT_SELECT_IDENTIFIERS);
  });

  it('merges rather than replaces identifiers another library added', () => {
    const { infoPlist } = apply(undefined, {
      infoPlist: { [SELECT_IDENTIFIERS]: ['D4100000030001'] },
    });
    expect(infoPlist[SELECT_IDENTIFIERS]).toContain('D4100000030001');
    expect(infoPlist[SELECT_IDENTIFIERS]).toContain('A0000002471001');
  });

  it('merges caller identifiers with the defaults by default', () => {
    const { infoPlist } = apply({ selectIdentifiers: ['D4100000030001'] });
    expect(infoPlist[SELECT_IDENTIFIERS]).toContain('D4100000030001');
    expect(infoPlist[SELECT_IDENTIFIERS]).toContain('A0000002471001');
  });

  it('allows opting out of the defaults deliberately', () => {
    const { infoPlist } = apply({
      selectIdentifiers: ['D4100000030001'],
      mergeDefaultSelectIdentifiers: false,
    });
    expect(infoPlist[SELECT_IDENTIFIERS]).toEqual(['D4100000030001']);
  });

  it('does not duplicate identifiers', () => {
    const { infoPlist } = apply({ selectIdentifiers: ['A0000002471001'] });
    const identifiers = infoPlist[SELECT_IDENTIFIERS];
    expect(new Set(identifiers).size).toBe(identifiers.length);
  });
});

describe('entitlements', () => {
  it('requests the raw ISO-7816 tag reading format', () => {
    const { entitlements } = apply();
    expect(entitlements[READER_FORMATS]).toEqual(['TAG']);
  });

  it('preserves formats another NFC library needs', () => {
    const { entitlements } = apply(undefined, {
      entitlements: { [READER_FORMATS]: ['NDEF'] },
    });
    expect(entitlements[READER_FORMATS]).toEqual(['NDEF', 'TAG']);
  });
});
