package org.bsvblockchain.nfcpassportreader

import expo.modules.kotlin.exception.CodedException

/**
 * Every failure surfaced to JavaScript. The `code` each class reports is what
 * reaches JS as `error.code` and must stay in step with
 * `NfcPassportReaderErrorCode` in the TypeScript types and with the iOS
 * exceptions.
 */
class InvalidMrzKeyException :
  CodedException(
    "INVALID_MRZ_KEY",
    "The document rejected the derived key. Check the document number, date of birth and expiry date.",
    null,
  )

class TagLostException(cause: Throwable? = null) :
  CodedException("TAG_LOST", "Lost contact with the document before the read completed.", cause)

class ReadTimeoutException :
  CodedException("TIMEOUT", "The read did not complete in time.", null)

class UserCanceledException : CodedException("USER_CANCELED", "The read was cancelled.", null)

class NfcDisabledException :
  CodedException("NFC_DISABLED", "NFC is switched off in system settings.", null)

class NfcUnsupportedException :
  CodedException("NFC_UNSUPPORTED", "This device cannot read NFC documents.", null)

class BusyException : CodedException("BUSY", "A passport read is already in progress.", null)

class MasterListUnavailableException(source: String) :
  CodedException(
    "PA_FAILED",
    "Cannot verify the document: the CSCA master list is unavailable ($source).",
    null,
  )

class ReadFailedException(detail: String, cause: Throwable? = null) :
  CodedException("READ_FAILED", "Failed to read the document: $detail", cause)
