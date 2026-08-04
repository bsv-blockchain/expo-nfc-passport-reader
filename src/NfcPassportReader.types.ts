import type { BacKey } from './mrz';

export type { BacKey, BacCredentials } from './mrz';

/**
 * Error codes surfaced identically by both platforms as the `code` of a
 * rejected promise. The predecessor library collapsed every iOS failure into a
 * single opaque code, which made "wrong MRZ key" indistinguishable from "user
 * cancelled"; these are exhaustive and stable.
 */
export enum NfcPassportReaderErrorCode {
  /** The supplied `bacKey` could not be normalised (bad date, missing field). */
  INVALID_BAC_KEY = 'INVALID_BAC_KEY',
  /** The chip rejected the derived key — usually mistyped MRZ data. */
  INVALID_MRZ_KEY = 'INVALID_MRZ_KEY',
  /** The document moved out of range mid-read. */
  TAG_LOST = 'TAG_LOST',
  /** No tag was presented, or the read exceeded `timeoutMs`. */
  TIMEOUT = 'TIMEOUT',
  /** The user dismissed the system NFC sheet (iOS) or called `stopReading`. */
  USER_CANCELED = 'USER_CANCELED',
  /** NFC is switched off in system settings (Android only — iOS cannot toggle). */
  NFC_DISABLED = 'NFC_DISABLED',
  /** The device has no NFC hardware, or it is unavailable to apps. */
  NFC_UNSUPPORTED = 'NFC_UNSUPPORTED',
  /** A read is already in progress; only one may run at a time. */
  BUSY = 'BUSY',
  /** The read succeeded but the document failed Passive Authentication. */
  PA_FAILED = 'PA_FAILED',
  /** Anything else. Inspect the message. */
  READ_FAILED = 'READ_FAILED',
}

/** Outcome of on-device Passive Authentication. */
export type PassportVerification = {
  /**
   * The Document Signer certificate chains to a CSCA in the trusted master
   * list. False means the document's issuer could not be established — which
   * is the signal that matters for detecting a forgery.
   */
  passportCorrectlySigned: boolean;
  /** The SOD's signature verified against the Document Signer certificate. */
  documentSigningCertificateVerified: boolean;
  /** Every data group read matched its hash in the SOD. */
  passportDataNotTampered: boolean;
  /** Human-readable reasons any of the above are false. */
  errors: string[];
};

/** Parsed document data plus the verification outcome. */
export type PassportResult = {
  /** Date of birth, `YYYY-MM-DD`. */
  birthDate: string;
  /** Document number as stored on the chip. */
  documentNo: string;
  /** Expiry date, `YYYY-MM-DD`. */
  expiryDate: string;
  firstName: string;
  lastName: string;
  /** `M`, `F` or `X`/unspecified, as encoded in the MRZ. */
  gender: string;
  /** Three-letter issuing-state or nationality code. */
  nationality: string;
  /** The full machine-readable zone as a single string. */
  mrz: string;
  /** From DG11, which is optional — absent on many documents. */
  placeOfBirth?: string;
  /** Personal/identity number, from DG11 or the MRZ optional-data field. */
  identityNo?: string;
  /**
   * Base64 **JPEG** of the holder's portrait from DG2, present only when
   * `includeImages` was set. Both platforms return JPEG regardless of how the
   * chip stored it, so the value can be handed straight to an `<Image>`.
   */
  originalFacePhoto?: string;
  verification: PassportVerification;
};

export type ReadPassportOptions = {
  /** MRZ fields used to derive the BAC key. */
  bacKey: BacKey;
  /**
   * Read DG2 and return `originalFacePhoto`. Adds noticeably to the read time,
   * so it is off by default.
   */
  includeImages?: boolean;
  /**
   * Abort with `TIMEOUT` if the read has not completed within this many
   * milliseconds. Defaults to 60000.
   *
   * **Android only.** iOS applies its own session timeout, which surfaces as
   * `TIMEOUT` through the same error code. A deadline of our own cannot be
   * honoured there: `NFCPassportReader` keeps its `NFCTagReaderSession`
   * private, so abandoning the read would settle this promise while leaving the
   * system sheet on screen.
   */
  timeoutMs?: number;
  /**
   * Absolute path to a PEM bundle of CSCA certificates, overriding the one
   * bundled with the library. Use this to supply a fresher master list than
   * the shipped release without waiting for a package update.
   */
  masterListPath?: string;
};

export type NfcPassportReaderModuleEvents = {
  /** An NFC tag entered range. Android only; iOS's system sheet owns discovery. */
  onTagDiscovered: () => void;
  /** The NFC adapter was switched on or off. Android only. */
  onNfcStateChanged: (params: { state: 'on' | 'off' }) => void;
};

/** Shape the native modules accept — normalised, so natives parse no dates. */
export type NativeReadPassportOptions = {
  documentNo: string;
  birthDate: string;
  expiryDate: string;
  mrzKey: string;
  includeImages: boolean;
  timeoutMs: number;
  masterListPath?: string;
};

/**
 * What the native modules return. Identical to {@link PassportResult} except
 * that dates are the raw six-digit `yyMMdd` values as stored on the chip — the
 * JS layer expands the century, so neither platform implements date logic.
 */
export type NativePassportResult = Omit<PassportResult, 'birthDate' | 'expiryDate'> & {
  birthDate: string;
  expiryDate: string;
};
