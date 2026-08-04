import { NativeModule, requireNativeModule } from 'expo';

import { NfcPassportReaderModuleEvents } from './NfcPassportReader.types';

declare class NfcPassportReaderModule extends NativeModule<NfcPassportReaderModuleEvents> {
  setValueAsync(value: string): Promise<void>;
}

export default requireNativeModule<NfcPassportReaderModule>('NfcPassportReader');
