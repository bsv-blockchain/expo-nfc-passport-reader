import type { EventSubscription } from 'expo-modules-core';
import { Platform } from 'react-native';

import {
  type NativePassportResult,
  NfcPassportReaderErrorCode,
  type PassportResult,
  type ReadPassportOptions,
} from './NfcPassportReader.types';
import NfcPassportReaderModule from './NfcPassportReaderModule';
import { deriveBacCredentials, fromMrzDate } from './mrz';

export * from './NfcPassportReader.types';
export { deriveBacCredentials, fromMrzDate, mrzCheckDigit, toMrzDate } from './mrz';
export { findMrz, parseMrz, type MrzCheckName, type MrzFormat, type ParsedMrz } from './mrzParse';

/** Default read budget. Generous: DG2 over a slow chip is not quick. */
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Error thrown by this library. `code` is stable and identical across
 * platforms, whether the failure came from JS validation or from native.
 */
export class NfcPassportReaderError extends Error {
  readonly code: NfcPassportReaderErrorCode;

  constructor(code: NfcPassportReaderErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NfcPassportReaderError';
    this.code = code;
  }
}

/**
 * Only one read may be in flight. Both platforms hold a single NFC session, and
 * overlapping reads corrupt each other's state — on iOS a stale
 * `NFCTagReaderSession` invalidation will cancel the newer session's read.
 * Guarding here means neither native side has to defend against it.
 */
let inFlight = false;

/**
 * Reads an NFC-enabled passport or ID card and verifies it on device.
 *
 * The BAC key is derived in JS from `bacKey`, so an invalid date fails fast
 * with `INVALID_BAC_KEY` before any NFC session starts.
 *
 * A successful resolve does **not** mean the document is genuine — inspect
 * `result.verification`. `passportCorrectlySigned` is the field that matters.
 *
 * @throws {NfcPassportReaderError} with a `code` from {@link NfcPassportReaderErrorCode}.
 */
export async function readPassport(options: ReadPassportOptions): Promise<PassportResult> {
  let credentials;
  try {
    credentials = deriveBacCredentials(options.bacKey);
  } catch (cause) {
    throw new NfcPassportReaderError(
      NfcPassportReaderErrorCode.INVALID_BAC_KEY,
      (cause as Error).message,
      { cause }
    );
  }

  if (inFlight) {
    throw new NfcPassportReaderError(
      NfcPassportReaderErrorCode.BUSY,
      'A passport read is already in progress. Await or stop it before starting another.'
    );
  }

  inFlight = true;
  let native: NativePassportResult;
  try {
    native = await NfcPassportReaderModule.readPassport({
      ...credentials,
      includeImages: options.includeImages ?? false,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      useExtendedMode: options.useExtendedMode ?? false,
      ...(options.masterListPath !== undefined ? { masterListPath: options.masterListPath } : {}),
      ...(options.maxReadAmount !== undefined ? { maxReadAmount: options.maxReadAmount } : {}),
    });
  } finally {
    inFlight = false;
  }

  return expandDates(native);
}

/**
 * Expands the chip's two-digit years into ISO dates.
 *
 * A malformed date here means the chip returned something we cannot interpret,
 * so it surfaces as `READ_FAILED` rather than being passed through as a value
 * that does not match its documented type.
 */
function expandDates(native: NativePassportResult): PassportResult {
  try {
    return {
      ...native,
      birthDate: fromMrzDate(native.birthDate, { kind: 'birth' }),
      expiryDate: fromMrzDate(native.expiryDate, { kind: 'expiry' }),
    };
  } catch (cause) {
    throw new NfcPassportReaderError(
      NfcPassportReaderErrorCode.READ_FAILED,
      `The document returned an unreadable date: ${(cause as Error).message}`,
      { cause }
    );
  }
}

/**
 * Cancels an in-progress read. Safe to call when nothing is running.
 *
 * **Android only.** There it tears down foreground dispatch and the pending
 * {@link readPassport} rejects with `USER_CANCELED`.
 *
 * On iOS this does nothing: the system NFC sheet has its own Cancel button —
 * which does produce `USER_CANCELED` — and the underlying reader exposes no way
 * to invalidate its session. Calling this is harmless, but do not rely on it to
 * dismiss the sheet.
 */
export function stopReading(): void {
  NfcPassportReaderModule.stopReading();
}

/** Whether the device has usable NFC hardware. */
export function isNfcSupported(): Promise<boolean> {
  return NfcPassportReaderModule.isNfcSupported();
}

/**
 * Whether NFC is currently switched on.
 *
 * iOS exposes no user-facing NFC toggle, so there it is equivalent to
 * {@link isNfcSupported}.
 */
export function isNfcEnabled(): Promise<boolean> {
  if (Platform.OS === 'android') {
    return NfcPassportReaderModule.isNfcEnabled();
  }
  return NfcPassportReaderModule.isNfcSupported();
}

/**
 * Opens the system NFC settings screen.
 *
 * @returns whether the screen was opened. Always `false` on iOS, which has no
 * such screen — this resolves rather than throwing so callers need no platform
 * branch.
 */
export function openNfcSettings(): Promise<boolean> {
  if (Platform.OS === 'android') {
    return NfcPassportReaderModule.openNfcSettings();
  }
  return Promise.resolve(false);
}

/** A subscription that removes nothing, for platforms that never emit. */
function noopSubscription(): EventSubscription {
  return { remove: () => {} } as EventSubscription;
}

/**
 * Fires when a tag enters range, before authentication begins — useful for
 * showing "hold still".
 *
 * Android only: iOS's system sheet owns tag discovery and gives no callback.
 * On iOS this returns an inert subscription so callers need no platform branch.
 */
export function addTagDiscoveredListener(listener: () => void): EventSubscription {
  if (Platform.OS !== 'android') {
    return noopSubscription();
  }
  return NfcPassportReaderModule.addListener('onTagDiscovered', listener);
}

/**
 * Fires when the user switches NFC on or off while the app is running.
 *
 * Android only; returns an inert subscription elsewhere.
 */
export function addNfcStateChangedListener(
  listener: (params: { state: 'on' | 'off' }) => void
): EventSubscription {
  if (Platform.OS !== 'android') {
    return noopSubscription();
  }
  return NfcPassportReaderModule.addListener('onNfcStateChanged', listener);
}
