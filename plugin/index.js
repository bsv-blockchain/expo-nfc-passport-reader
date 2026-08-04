const {
  withEntitlementsPlist,
  withInfoPlist,
  createRunOncePlugin,
} = require('expo/config-plugins');

const pkg = require('../package.json');

/**
 * Info.plist key iOS requires before it will show the NFC sheet at all.
 */
const USAGE_DESCRIPTION_KEY = 'NFCReaderUsageDescription';

/**
 * iOS will only talk to ISO-7816 applications listed here. `A0000002471001` is
 * the ICAO LDS1 eMRTD application every compliant passport exposes; the others
 * cover national ID cards that use their own AID.
 */
const DEFAULT_SELECT_IDENTIFIERS = ['A0000002471001', 'A00000024710FF', '00000000000000'];

const SELECT_IDENTIFIERS_KEY = 'com.apple.developer.nfc.readersession.iso7816.select-identifiers';

const READER_FORMATS_KEY = 'com.apple.developer.nfc.readersession.formats';

const DEFAULT_USAGE_DESCRIPTION =
  'This app reads the chip in your passport or ID card to verify your identity.';

/**
 * Config plugin for expo-nfc-passport-reader.
 *
 * Only iOS needs anything: the NFC permission and `uses-feature` are declared
 * in the library's own AndroidManifest.xml and reach the app through manifest
 * merging, so there is nothing for the plugin to add there.
 *
 * @param {import('expo/config-plugins').ExpoConfig} config
 * @param {{
 *   nfcReaderUsageDescription?: string,
 *   selectIdentifiers?: string[],
 *   mergeDefaultSelectIdentifiers?: boolean,
 * }} [options]
 */
const withNfcPassportReader = (config, options = {}) => {
  const usageDescription = options.nfcReaderUsageDescription ?? DEFAULT_USAGE_DESCRIPTION;

  const selectIdentifiers = resolveSelectIdentifiers(options);

  config = withInfoPlist(config, (cfg) => {
    // Never clobber a description the app author already wrote.
    if (!cfg.modResults[USAGE_DESCRIPTION_KEY]) {
      cfg.modResults[USAGE_DESCRIPTION_KEY] = usageDescription;
    }

    const existing = cfg.modResults[SELECT_IDENTIFIERS_KEY];
    cfg.modResults[SELECT_IDENTIFIERS_KEY] = union(
      Array.isArray(existing) ? existing : [],
      selectIdentifiers
    );

    return cfg;
  });

  config = withEntitlementsPlist(config, (cfg) => {
    const existing = cfg.modResults[READER_FORMATS_KEY];
    // "TAG" is the raw ISO-7816 format. Preserve anything else already present,
    // such as "NDEF" from another NFC library in the same app.
    cfg.modResults[READER_FORMATS_KEY] = union(Array.isArray(existing) ? existing : [], ['TAG']);
    return cfg;
  });

  return config;
};

function resolveSelectIdentifiers(options) {
  if (!options.selectIdentifiers) {
    return DEFAULT_SELECT_IDENTIFIERS;
  }
  // Opting out of the defaults is allowed but has to be deliberate: dropping
  // A0000002471001 stops iOS talking to passports entirely.
  return options.mergeDefaultSelectIdentifiers === false
    ? options.selectIdentifiers
    : union(DEFAULT_SELECT_IDENTIFIERS, options.selectIdentifiers);
}

function union(first, second) {
  return [...new Set([...first, ...second])];
}

module.exports = createRunOncePlugin(withNfcPassportReader, pkg.name, pkg.version);
module.exports.withNfcPassportReader = withNfcPassportReader;
module.exports.DEFAULT_SELECT_IDENTIFIERS = DEFAULT_SELECT_IDENTIFIERS;
