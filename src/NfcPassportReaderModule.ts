import { NativeModule, requireNativeModule } from 'expo';

import type {
  ChipAuthenticationResult,
  MasterListInfo,
  NativeAuthenticateChipOptions,
  NativePassportResult,
  NativeReadPassportOptions,
  NfcPassportReaderModuleEvents,
} from './NfcPassportReader.types';

declare class NfcPassportReaderModule extends NativeModule<NfcPassportReaderModuleEvents> {
  /**
   * Takes pre-normalised BAC material and returns raw `yyMMdd` dates — the JS
   * layer owns all date parsing and check-digit derivation so the two platforms
   * cannot drift apart.
   */
  readPassport(options: NativeReadPassportOptions): Promise<NativePassportResult>;
  /** Opens the chip, reads SOD, DG14 and DG15 only, and runs Active Authentication. */
  authenticateChip(options: NativeAuthenticateChipOptions): Promise<ChipAuthenticationResult>;
  stopReading(): void;
  isNfcSupported(): Promise<boolean>;
  /** Android only; on iOS the JS layer answers this from `isNfcSupported`. */
  isNfcEnabled(): Promise<boolean>;
  /** Android only; a no-op returning false on iOS. */
  openNfcSettings(): Promise<boolean>;
  /** Verifies a master list file without starting a read. Rejects if unusable. */
  verifyMasterList(path: string): Promise<MasterListInfo>;
}

export default requireNativeModule<NfcPassportReaderModule>('NfcPassportReader');
