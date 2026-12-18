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
  /** The Active Authentication challenge is not 8 bytes of hex. */
  INVALID_CHALLENGE = 'INVALID_CHALLENGE',
  /** The read succeeded but the document failed Passive Authentication. */
  PA_FAILED = 'PA_FAILED',
  /** Anything else. Inspect the message. */
  READ_FAILED = 'READ_FAILED',
}

/** An X.509 certificate from the document's signing chain. */
export type CertificateInfo = {
  /** Distinguished name of the certificate's subject. */
  subject: string;
  /** Distinguished name of the issuer. */
  issuer: string;
  serialNumber: string;
  /** ISO-8601 where the platform provides a parseable date, else as printed. */
  notBefore: string;
  notAfter: string;
  signatureAlgorithm: string;
  /** The whole certificate, PEM encoded — feed straight to OpenSSL or a JCA parser. */
  pem: string;
};

/** One data group's hash as claimed by the SOD versus as computed from the chip. */
export type DataGroupHashEntry = {
  /** `DG1`, `DG2`, … */
  dataGroup: string;
  /** Hex, as recorded in the SOD. */
  sodHash: string;
  /** Hex, computed from the bytes actually read. */
  computedHash: string;
  match: boolean;
};

/**
 * The signed evidence behind the verdict, for archiving or independent
 * re-verification off-device.
 */
export type DocumentSecurityObject = {
  /**
   * EF.SOD, base64 DER. This is the authoritative artefact: a CMS `SignedData`
   * containing the Document Signer certificate, the **signature** over the
   * signed attributes, and the data-group hashes. Keep this if you need to prove
   * later what the chip presented, or to re-verify with your own toolchain.
   */
  sod: string;
  /** Parsed from the SOD. Absent only if the SOD carried no certificate. */
  documentSignerCertificate?: CertificateInfo;
  /**
   * The CSCA the Document Signer chained to. Absent when no master list was
   * available or the chain did not validate.
   */
  countrySigningCertificate?: CertificateInfo;
  /** Digest algorithm the SOD used, e.g. `SHA-256`. */
  hashAlgorithm: string;
  /** Per-data-group hash comparison, covering the groups that were read. */
  dataGroupHashes: DataGroupHashEntry[];
};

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
  /**
   * The certificates, signature and hashes the verdict was derived from.
   *
   * Absent only if the SOD could not be read or parsed at all — in which case
   * all three booleans above are false.
   */
  securityObject?: DocumentSecurityObject;
};

/**
 * How the secure channel to the chip was opened. `none` means the chip served
 * its files without access control.
 *
 * Says nothing to anyone but this phone: it is how the read went, not evidence.
 */
export type AccessControl = 'PACE' | 'BAC' | 'none';

/**
 * Chip Authentication (DG14), as run on this phone. `notSupported` when the
 * chip has no DG14 or no usable CA key. The result cannot be shown to anyone
 * else: CA produces session keys, not a signature.
 */
export type ChipAuthenticationStatus = 'passed' | 'failed' | 'notSupported' | 'notRun';

/**
 * Active Authentication (DG15): the chip signed `challenge` with the private key
 * whose public half is in DG15. Absent when the chip has no DG15.
 *
 * The signature is the evidence. Anyone with DG15, and the SOD that hashes it,
 * can check it again; `verified` is only this phone's opinion. It is false when
 * the signature did not verify, and also when it could not be checked: an ECDSA
 * key whose hash DG14 does not name (no `ActiveAuthenticationInfo`). Nothing
 * here guesses a hash.
 */
export type ActiveAuthenticationResult = {
  /** The 8-byte challenge the chip signed, lower-case hex. */
  challenge: string;
  /** The chip's response to INTERNAL AUTHENTICATE, base64. */
  signature: string;
  /** The signature checked out against the DG15 key, on this phone. */
  verified: boolean;
};

/**
 * Raw data groups, base64, for checking against the SOD off the device. Each is
 * present only when the chip has it and it was read.
 */
export type RawDataGroups = {
  /** Additional personal details. Can carry a personal number and address. */
  DG11?: string;
  /** Chip Authentication keys, and `ActiveAuthenticationInfo` for an ECDSA AA key. */
  DG14?: string;
  /** The Active Authentication public key. */
  DG15?: string;
};

/** What the chip proves about itself, beyond its data. */
export type ChipEvidence = {
  accessControl: AccessControl;
  chipAuthentication: ChipAuthenticationStatus;
  dataGroups: RawDataGroups;
  activeAuthentication?: ActiveAuthenticationResult;
};

/** Parsed document data plus the verification outcome. */
export type PassportResult = ChipEvidence & {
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
   * Absolute path to a CSCA master list, overriding the one bundled with the
   * library. Use this to supply a fresher list than the shipped release without
   * waiting for a package update.
   *
   * Either form is accepted, on both platforms, and the difference matters:
   *
   * - A **PEM bundle** of CSCA certificates is taken on trust. Whoever produced
   *   the file is believed. That is fine for an asset baked in at build time,
   *   where the app signature covers it.
   * - A signed **ICAO `.ml`** file is CMS `SignedData`, and its signature is
   *   verified against an ICAO anchor compiled into the library before any
   *   certificate inside it is trusted.
   *
   * Prefer the signed form for anything fetched at runtime. It is what makes the
   * download safe: a server can withhold an update but cannot forge one. Handing
   * a PEM bundle to a runtime download path would make that server a trust
   * anchor for document verification.
   *
   * A file that cannot be read, or a signed list that fails verification, raises
   * `PA_FAILED` rather than falling back silently.
   */
  masterListPath?: string;
  /**
   * Bytes to request per read command. Defaults to 256.
   *
   * **Larger is faster, and speed is what matters here.** A large DG2 read in
   * small chunks needs hundreds of round trips, and the NFC session can be
   * invalidated before the data group completes — the failure looks like
   * `TAG_LOST` partway through DG2, and it gets worse the slower the chip. A 25KB
   * DG2 takes roughly 160 exchanges at 160 bytes versus 100 at 256.
   *
   * 160 (`0xA0`) is the most chip-compatible value and the slowest. You should not
   * normally need to set it: at 256, a chip that refuses the larger read reports a
   * length error and the reader drops to 160 by itself. Set it explicitly only to
   * force the slow path for a chip that fails some other way.
   */
  maxReadAmount?: number;
  /**
   * Use extended-length APDUs.
   *
   * Only affects Active Authentication, whose response can exceed 256 bytes. Data
   * group reads use the short form regardless, so this will **not** speed up or
   * fix a large DG2 — use {@link maxReadAmount} for that.
   */
  useExtendedMode?: boolean;
  /**
   * The 8-byte Active Authentication challenge, as hex. Supply it when someone
   * else will check the signature: a verifier's nonce, or a value bound to the
   * holder. Without it the chip signs a random challenge, which proves the chip
   * to this phone only.
   */
  activeAuthChallenge?: string;
};

/**
 * Options for {@link authenticateChip}: a proof of possession, without reading
 * the holder's details.
 */
export type AuthenticateChipOptions = {
  bacKey: BacKey;
  /** The 8-byte challenge for the chip to sign, as hex. Required: it is the point. */
  challenge: string;
  /** As for `readPassport`. Android only. */
  timeoutMs?: number;
  /** As for `readPassport`. */
  maxReadAmount?: number;
  /** As for `readPassport`: an RSA AA response can exceed 256 bytes. */
  useExtendedMode?: boolean;
};

/**
 * The chip's answer to a challenge, and what a verifier needs to trust it: DG15
 * for the key, DG14 for an ECDSA key's hash, and the SOD that hashes both and
 * carries the issuing state's signature. No DG1 or DG2 is read.
 */
export type ChipAuthenticationResult = ChipEvidence & {
  /** EF.SOD, base64 DER. */
  sod: string;
};

export type NfcPassportReaderModuleEvents = {
  /** An NFC tag entered range. Android only; iOS's system sheet owns discovery. */
  onTagDiscovered: () => void;
  /** The NFC adapter was switched on or off. Android only. */
  onNfcStateChanged: (params: { state: 'on' | 'off' }) => void;
};

/** Shape the native modules accept — normalised, so natives parse no dates. */
/**
 * What a master list turned out to contain.
 *
 * Returned by `verifyMasterList`, whose purpose is to let a caller check a list
 * **before** adopting it, rather than discovering during a read that a download was
 * corrupt and having nothing to fall back to.
 */
export type MasterListInfo = {
  /**
   * Number of CSCA certificates in the list.
   *
   * Worth checking rather than assuming: the July 2026 ICAO list carries 581. A list
   * that verifies but holds a handful of certificates is a sign something upstream
   * truncated it, and it would silently fail to establish most issuers.
   */
  certificateCount: number;
  /**
   * True when an ICAO signature was verified against the anchor compiled into the
   * library; false for a plain PEM bundle, which is taken on trust.
   *
   * A caller adopting a list fetched over the network should require this. Otherwise
   * whoever served the file decides which CSCAs to trust.
   */
  signed: boolean;
};

export type NativeReadPassportOptions = {
  documentNo: string;
  birthDate: string;
  expiryDate: string;
  mrzKey: string;
  includeImages: boolean;
  timeoutMs: number;
  masterListPath?: string;
  maxReadAmount?: number;
  useExtendedMode: boolean;
  /** Lower-case hex, 8 bytes. Absent: native picks a random challenge. */
  activeAuthChallenge?: string;
};

export type NativeAuthenticateChipOptions = {
  documentNo: string;
  birthDate: string;
  expiryDate: string;
  mrzKey: string;
  /** Lower-case hex, 8 bytes. */
  challenge: string;
  timeoutMs: number;
  maxReadAmount?: number;
  useExtendedMode: boolean;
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
