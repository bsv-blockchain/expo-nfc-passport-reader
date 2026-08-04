import { registerWebModule, NativeModule } from 'expo';

import { NfcPassportReaderModuleEvents } from './NfcPassportReader.types';

// NfcPassportReaderModule is not available on the web platform.
class NfcPassportReaderModule extends NativeModule<NfcPassportReaderModuleEvents> {}

export default registerWebModule(NfcPassportReaderModule, 'NfcPassportReaderModule');
