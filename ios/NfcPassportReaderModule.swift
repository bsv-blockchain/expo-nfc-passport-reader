import CoreNFC
import CryptoKit
import ExpoModulesCore
import NFCPassportReader

/// Pre-normalised BAC material. The JS layer owns date parsing and check-digit
/// derivation, so this side performs no interpretation of its own.
struct ReadPassportOptions: Record {
  @Field var documentNo: String = ""
  @Field var birthDate: String = ""
  @Field var expiryDate: String = ""
  @Field var mrzKey: String = ""
  @Field var includeImages: Bool = false
  @Field var timeoutMs: Int = 60000
  @Field var masterListPath: String?
  /// Bytes per read command. Unset leaves the reader's default of 256.
  @Field var maxReadAmount: Int?
  @Field var useExtendedMode: Bool = false
  /// 16 lower-case hex characters, checked in JS. Unset: the reader picks a random challenge.
  @Field var activeAuthChallenge: String?
}

struct AuthenticateChipOptions: Record {
  @Field var documentNo: String = ""
  @Field var birthDate: String = ""
  @Field var expiryDate: String = ""
  @Field var mrzKey: String = ""
  /// 16 lower-case hex characters, checked in JS.
  @Field var challenge: String = ""
  @Field var timeoutMs: Int = 60000
  @Field var maxReadAmount: Int?
  @Field var useExtendedMode: Bool = false
}

public class NfcPassportReaderModule: Module {
  /// Bytes per READ BINARY command. See the note where this is applied.
  private static let defaultReadAmount = 256

  public func definition() -> ModuleDefinition {
    Name("NfcPassportReader")

    // Declared for API symmetry with Android; iOS's system sheet owns tag
    // discovery and NFC cannot be toggled, so neither event ever fires here.
    Events("onTagDiscovered", "onNfcStateChanged")

    AsyncFunction("readPassport") { (options: ReadPassportOptions) -> [String: Any?] in
      try await self.readPassport(options)
    }

    AsyncFunction("authenticateChip") { (options: AuthenticateChipOptions) -> [String: Any?] in
      try await self.authenticateChip(options)
    }

    // Deliberately a no-op.
    //
    // iOS's system NFC sheet provides its own Cancel button, which produces
    // USER_CANCELED through the normal error path, and NFCPassportReader 2.3
    // keeps its NFCTagReaderSession private with no public way to invalidate
    // it. Faking cancellation by abandoning the Swift task would leave the
    // sheet on screen and a continuation suspended forever, so the honest
    // behaviour is to do nothing and document it.
    Function("stopReading") {
      // Intentionally empty. See above.
    }

    AsyncFunction("isNfcSupported") { () -> Bool in
      NFCNDEFReaderSession.readingAvailable
    }

    // Present so the shared JS surface can call it, though the JS layer routes
    // iOS to isNfcSupported: iOS exposes no user-facing NFC toggle.
    AsyncFunction("isNfcEnabled") { () -> Bool in
      NFCNDEFReaderSession.readingAvailable
    }

    // iOS has no NFC settings screen to open.
    AsyncFunction("openNfcSettings") { () -> Bool in
      false
    }

    AsyncFunction("verifyMasterList") { (path: String) -> [String: Any] in
      try Self.verifyMasterList(path)
    }
  }

  private func readPassport(_ options: ReadPassportOptions) async throws -> [String: Any?] {
    guard NFCNDEFReaderSession.readingAvailable else {
      throw NfcUnsupportedException()
    }

    let masterList = try masterListURL(options.masterListPath)
    // One reader per read: a shared instance would let a finished session's
    // state bleed into the next one. JS already serialises reads.
    let reader = PassportReader(masterListURL: masterList)

    // Read chunk size, in bytes per READ BINARY command.
    //
    // The underlying reader defaults to 0xA0 (160) for maximum chip compatibility,
    // but that makes a large DG2 take so many round trips that the CoreNFC session
    // can be invalidated before the group finishes — the failure is "Session
    // invalidated" partway through DG2, and it gets worse the slower the chip.
    // A 25KB DG2 needs ~160 exchanges at 160 bytes versus ~100 at 256.
    //
    // 256 is therefore the better default, and it is safe: if a chip cannot handle
    // it, the reader's own error handling catches "Wrong length"/"End of file",
    // calls reduceDataReadingAmount() to drop back to 160, and retries. Going the
    // other way has no such safety net — and no effect either, since 160 is
    // already the default.
    reader.overrideNFCDataAmountToRead(amount: options.maxReadAmount ?? Self.defaultReadAmount)

    // Read only what we surface, plus SOD, which Passive Authentication needs.
    // DG11 is optional per ICAO 9303 and simply absent on many documents; the
    // reader skips data groups the chip does not advertise in COM.
    //
    // DG14 and DG15 are the chip's own keys. The reader runs Chip
    // Authentication when the chip lists DG14, and Active Authentication once
    // DG15 is read, signing `aaChallenge` (or a random one when nil).
    var tags: [DataGroupId] = [.COM, .SOD, .DG1, .DG11, .DG14, .DG15]
    if options.includeImages {
      tags.append(.DG2)
    }

    // `timeoutMs` is not applied here. iOS runs its own session timeout, which
    // properly invalidates the session and surfaces as TIMEOUT; racing a
    // deadline of our own would settle the promise while leaving the sheet on
    // screen and the reader's continuation suspended for good.
    do {
      let passport = try await reader.readPassport(
        mrzKey: options.mrzKey,
        tags: tags,
        aaChallenge: options.activeAuthChallenge.map(Self.hexBytes),
        useExtendedMode: options.useExtendedMode,
        customDisplayMessage: Self.displayMessage
      )
      var result = Self.serialize(
        passport,
        includeImages: options.includeImages,
        hadMasterList: masterList != nil
      )
      result.merge(Self.evidence(passport, chipAuthenticationRan: true)) { _, new in new }
      return result
    } catch {
      throw Self.mapError(error)
    }
  }

  /// Proof of possession: SOD, DG14 and DG15 only, then Active Authentication
  /// over the caller's challenge. No DG1 or DG2. Chip Authentication is skipped:
  /// it proves nothing to the verifier this is for, and costs time in the sheet.
  private func authenticateChip(_ options: AuthenticateChipOptions) async throws -> [String: Any?] {
    guard NFCNDEFReaderSession.readingAvailable else {
      throw NfcUnsupportedException()
    }

    // No master list: the verifier checks the SOD, so the reader's own Passive
    // Authentication result is not used.
    let reader = PassportReader()
    reader.overrideNFCDataAmountToRead(amount: options.maxReadAmount ?? Self.defaultReadAmount)

    do {
      let passport = try await reader.readPassport(
        mrzKey: options.mrzKey,
        tags: [.COM, .SOD, .DG14, .DG15],
        aaChallenge: Self.hexBytes(options.challenge),
        skipCA: true,
        useExtendedMode: options.useExtendedMode,
        customDisplayMessage: Self.displayMessage
      )
      guard let sod = passport.getDataGroup(.SOD) else {
        throw ReadFailedException("the document returned no SOD")
      }
      var result = Self.evidence(passport, chipAuthenticationRan: false)
      result["sod"] = Data(sod.data).base64EncodedString()
      return result
    } catch let error as Exception {
      throw error
    } catch {
      throw Self.mapError(error)
    }
  }

  /// What the chip proves about itself, in the shape Android returns.
  private static func evidence(_ passport: NFCPassportModel, chipAuthenticationRan: Bool) -> [String: Any?] {
    let accessControl: String
    if passport.PACEStatus == .success {
      accessControl = "PACE"
    } else if passport.BACStatus == .success {
      accessControl = "BAC"
    } else {
      accessControl = "none"
    }

    let chipAuthentication: String
    if !chipAuthenticationRan {
      chipAuthentication = "notRun"
    } else {
      switch passport.chipAuthenticationStatus {
      case .success: chipAuthentication = "passed"
      case .failed: chipAuthentication = "failed"
      // The reader leaves it undone when DG14 is absent or holds no usable key.
      case .notDone: chipAuthentication = "notSupported"
      }
    }

    var dataGroups: [String: String] = [:]
    for (id, name) in [(DataGroupId.DG11, "DG11"), (.DG14, "DG14"), (.DG15, "DG15")] {
      if let group = passport.getDataGroup(id) {
        dataGroups[name] = Data(group.data).base64EncodedString()
      }
    }

    var result: [String: Any?] = [
      "accessControl": accessControl,
      "chipAuthentication": chipAuthentication,
      "dataGroups": dataGroups,
    ]

    // The reader runs AA only when DG15 holds a key, and leaves the signature
    // empty if the chip refused. No signature is no evidence.
    if passport.activeAuthenticationSupported, !passport.activeAuthenticationSignature.isEmpty {
      result["activeAuthentication"] = [
        "challenge": passport.activeAuthenticationChallenge.map { String(format: "%02x", $0) }.joined(),
        "signature": Data(passport.activeAuthenticationSignature).base64EncodedString(),
        "verified": passport.activeAuthenticationPassed && aaHashIsNamed(passport),
      ]
    }
    return result
  }

  /// An ECDSA AA key needs DG14 to name its hash. Without it the reader verifies
  /// with no digest at all, which is not what ICAO 9303-11 specifies, so the
  /// result is not reported as verified. Android does the same.
  private static func aaHashIsNamed(_ passport: NFCPassportModel) -> Bool {
    guard let dg15 = passport.getDataGroup(.DG15) as? DataGroup15, dg15.ecdsaPublicKey != nil else {
      return true
    }
    guard let dg14 = passport.getDataGroup(.DG14) as? DataGroup14 else { return false }
    return dg14.securityInfos
      .compactMap { $0 as? ActiveAuthenticationInfo }
      .contains { $0.getSignatureAlgorithmOIDString() != nil }
  }

  /// JS has already checked the shape: 16 hex characters.
  private static func hexBytes(_ hex: String) -> [UInt8] {
    var bytes: [UInt8] = []
    var index = hex.startIndex
    while index < hex.endIndex {
      let next = hex.index(index, offsetBy: 2)
      bytes.append(UInt8(hex[index..<next], radix: 16) ?? 0)
      index = next
    }
    return bytes
  }

  /// Resolves the CSCA master list: a caller-supplied override, else the copy
  /// bundled with this pod.
  ///
  /// An explicitly supplied path that does not exist is a hard error — the
  /// caller named a specific list, so ignoring it would be wrong. A *missing
  /// bundled* list returns nil, and verification then reports
  /// `passportCorrectlySigned = false` with an explicit reason rather than
  /// failing the read outright. No CSCA list ships by default; see
  /// `scripts/build-master-list.md`.
  private func masterListURL(_ overridePath: String?) throws -> URL? {
    if let overridePath {
      let url = URL(fileURLWithPath: overridePath)
      guard FileManager.default.fileExists(atPath: url.path) else {
        throw MasterListUnavailableException(overridePath)
      }
      return try Self.pemMasterList(at: url)
    }
    guard let bundled = Self.bundledMasterListURL() else { return nil }
    return try Self.pemMasterList(at: bundled)
  }

  /// A master list in the form the reader can actually consume.
  ///
  /// `NFCPassportReader` loads its CA file strictly as PEM — `X509_LOOKUP_file` with
  /// `X509_FILETYPE_PEM` — so a signed ICAO `.ml` is verified against the bundled
  /// anchor here and written out as PEM. A file that is already PEM is passed
  /// straight through and never read into memory.
  ///
  /// The converted file is **content-addressed**: its name carries a digest of the
  /// source, so re-reading the same list reuses the same file, a changed list gets a
  /// new one, and there is no cache to invalidate or lock.
  private static func pemMasterList(at url: URL) throws -> URL {
    // Sniff a prefix rather than reading what may be several megabytes of PEM.
    let head = (try? FileHandle(forReadingFrom: url).read(upToCount: 64)) ?? Data()
    if MasterListFile.isPem(head) {
      return url
    }

    guard let anchor = bundledAnchorURL() else {
      throw MasterListUnavailableException(
        "\(MasterListFile.anchorResource).pem is missing, so a signed master list cannot be verified"
      )
    }

    guard let data = try? Data(contentsOf: url) else {
      throw MasterListUnavailableException("\(url.lastPathComponent) could not be read")
    }

    let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    let converted = FileManager.default.temporaryDirectory
      .appendingPathComponent("masterList-\(digest.prefix(16)).pem")

    // Already converted in an earlier read: same bytes in, same bytes out.
    if FileManager.default.fileExists(atPath: converted.path) {
      return converted
    }

    let pem = try MasterListFile.pemFromSignedMasterList(data, anchorFile: anchor)
    do {
      try pem.write(to: converted, atomically: true, encoding: .utf8)
    } catch {
      throw MasterListUnavailableException(
        "the verified master list could not be written to \(converted.lastPathComponent)")
    }
    return converted
  }

  /// Verifies a master list and reports what it holds, without starting a read.
  ///
  /// Counting the certificates costs a full read of the file, which the read path
  /// deliberately avoids for an already-PEM list. Here it is the whole point: a caller
  /// deciding whether to adopt a downloaded list needs to know it is not a truncated
  /// one, and a count is the cheapest signal that carries that.
  private static func verifyMasterList(_ path: String) throws -> [String: Any] {
    let url = URL(fileURLWithPath: path)
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw MasterListUnavailableException(path)
    }
    guard let data = try? Data(contentsOf: url) else {
      throw MasterListUnavailableException("\(url.lastPathComponent) could not be read")
    }

    let signed = !MasterListFile.isPem(data)
    let pem: String
    if signed {
      guard let anchor = bundledAnchorURL() else {
        throw MasterListUnavailableException(
          "\(MasterListFile.anchorResource).pem is missing, so a signed master list cannot be verified"
        )
      }
      pem = try MasterListFile.pemFromSignedMasterList(data, anchorFile: anchor)
    } else {
      guard let text = String(data: data, encoding: .utf8) else {
        throw MasterListUnavailableException("\(url.lastPathComponent) is not readable as text")
      }
      pem = text
    }

    let count = pem.components(separatedBy: "-----BEGIN CERTIFICATE-----").count - 1
    guard count > 0 else {
      throw MasterListUnavailableException("\(url.lastPathComponent) contains no certificates")
    }
    return ["certificateCount": count, "signed": signed]
  }

  private static func bundledMasterListURL() -> URL? {
    bundledResourceURL(named: "masterList")
  }

  private static func bundledAnchorURL() -> URL? {
    bundledResourceURL(named: MasterListFile.anchorResource)
  }

  private static func bundledResourceURL(named name: String) -> URL? {
    // Resource bundles resolve differently for static vs dynamic linkage, so
    // check the module bundle and the app bundle, directly and nested.
    for candidate in [Bundle(for: NfcPassportReaderModule.self), Bundle.main] {
      if let url = candidate.url(forResource: name, withExtension: "pem") {
        return url
      }
      if let nested = candidate.url(
        forResource: "ExpoNfcPassportReaderAssets", withExtension: "bundle"),
        let nestedBundle = Bundle(url: nested),
        let url = nestedBundle.url(forResource: name, withExtension: "pem") {
        return url
      }
    }
    return nil
  }

  private static func serialize(
    _ passport: NFCPassportModel, includeImages: Bool, hadMasterList: Bool
  ) -> [String: Any?] {
    var verificationErrors = passport.verificationErrors.map { String(describing: $0) }
    if !hadMasterList {
      // Without trust anchors the issuer cannot be established. Say so, rather
      // than letting passportCorrectlySigned == false look like a bad document.
      verificationErrors.append(
        "No CSCA master list is available, so the document's issuer could not be established."
      )
    }

    // Built incrementally: a dictionary literal containing a nil crashes with
    // an uncatchable ObjC exception, which is how the predecessor library took
    // down host apps on documents with absent DG11 fields.
    var result: [String: Any?] = [
      // Raw yyMMdd — the JS layer expands the century.
      "birthDate": passport.dateOfBirth,
      "expiryDate": passport.documentExpiryDate,
      "documentNo": passport.documentNumber,
      "firstName": passport.firstName,
      "lastName": passport.lastName,
      "gender": passport.gender,
      "nationality": passport.nationality,
      "mrz": passport.passportMRZ,
      "verification": verification(passport, errors: verificationErrors),
    ]

    if let placeOfBirth = passport.placeOfBirth {
      result["placeOfBirth"] = placeOfBirth
    }
    if let personalNumber = passport.personalNumber {
      result["identityNo"] = personalNumber
    }

    if includeImages {
      // Always JPEG, whatever the chip stored, so the value drops straight into
      // an <Image>. Chips commonly hold JPEG2000, which RN cannot render.
      if let image = passport.passportImage,
        let jpeg = image.jpegData(compressionQuality: 0.9) {
        result["originalFacePhoto"] = jpeg.base64EncodedString()
      }
    }

    return result
  }

  private static func verification(
    _ passport: NFCPassportModel, errors: [String]
  ) -> [String: Any?] {
    var result: [String: Any?] = [
      "passportCorrectlySigned": passport.passportCorrectlySigned,
      "documentSigningCertificateVerified": passport.documentSigningCertificateVerified,
      "passportDataNotTampered": passport.passportDataNotTampered,
      "errors": errors,
    ]

    // The SOD is the CMS SignedData holding the certificates, the signature over
    // the signed attributes, and the data group hashes. Returning it raw lets a
    // caller archive the evidence or re-verify with their own toolchain.
    if let sod = passport.getDataGroup(.SOD) {
      var securityObject: [String: Any?] = [
        "sod": Data(sod.data).base64EncodedString(),
        // The hash algorithm is not surfaced separately by the reader, so read it
        // off a parsed entry; all entries share it.
        "hashAlgorithm": inferHashAlgorithm(passport),
        "dataGroupHashes": passport.dataGroupHashes
          .sorted { $0.key.getName() < $1.key.getName() }
          .map { _, hash in
            [
              "dataGroup": hash.id,
              "sodHash": hash.sodHash,
              "computedHash": hash.computedHash,
              "match": hash.match,
            ]
          },
      ]

      if let signer = passport.documentSigningCertificate {
        securityObject["documentSignerCertificate"] = certificate(signer)
      }
      if let csca = passport.countrySigningCertificate {
        securityObject["countrySigningCertificate"] = certificate(csca)
      }

      result["securityObject"] = securityObject
    }

    return result
  }

  /// Derives the SOD digest algorithm from a computed hash length, since the
  /// reader does not expose it directly.
  private static func inferHashAlgorithm(_ passport: NFCPassportModel) -> String {
    guard let sample = passport.dataGroupHashes.values.first?.sodHash else {
      return "unknown"
    }
    switch sample.count {
    case 40: return "SHA-1"
    case 56: return "SHA-224"
    case 64: return "SHA-256"
    case 96: return "SHA-384"
    case 128: return "SHA-512"
    default: return "unknown"
    }
  }

  private static func certificate(_ wrapper: X509Wrapper) -> [String: Any?] {
    [
      "subject": wrapper.getSubjectName() ?? "",
      "issuer": wrapper.getIssuerName() ?? "",
      "serialNumber": wrapper.getSerialNumber() ?? "",
      "notBefore": wrapper.getNotBeforeDate() ?? "",
      "notAfter": wrapper.getNotAfterDate() ?? "",
      "signatureAlgorithm": wrapper.getSignatureAlgorithm() ?? "",
      "pem": wrapper.certToPEM(),
    ]
  }

  private static func mapError(_ error: Error) -> Exception {
    guard let readerError = error as? NFCPassportReaderError else {
      return ReadFailedException(error.localizedDescription)
    }

    switch readerError {
    case .InvalidMRZKey:
      return InvalidMrzKeyException()
    case .ConnectionError, .NoConnectedTag, .TagNotValid, .MoreThanOneTagFound:
      return TagLostException()
    case .TimeOutError:
      return TimeoutException()
    case .UserCanceled:
      return UserCanceledException()
    case .NFCNotSupported:
      return NfcUnsupportedException()
    case .Unknown(let underlying):
      // The reader wraps raw CoreNFC failures here, which is how a dead session
      // surfaced as an unhelpful "Unknown error: Session invalidated".
      return Self.mapCoreNFCError(underlying)
    default:
      return ReadFailedException(readerError.errorDescription ?? String(describing: readerError))
    }
  }

  /// Classifies a raw CoreNFC error, which the reader otherwise passes through opaquely.
  private static func mapCoreNFCError(_ error: Error) -> Exception {
    guard let readerError = error as? NFCReaderError else {
      return ReadFailedException(error.localizedDescription)
    }

    switch readerError.code {
    case .readerTransceiveErrorSessionInvalidated,
      .readerSessionInvalidationErrorSessionTerminatedUnexpectedly,
      .readerSessionInvalidationErrorSystemIsBusy:
      // The session died mid-read. On a large DG2 this is usually the session
      // running out of time rather than the document moving, and no retry can
      // recover it: every subsequent command fails against the dead session.
      return SessionLostException()
    case .readerSessionInvalidationErrorSessionTimeout:
      return TimeoutException()
    case .readerSessionInvalidationErrorUserCanceled:
      return UserCanceledException()
    case .readerTransceiveErrorTagConnectionLost, .readerTransceiveErrorTagResponseError,
      .readerTransceiveErrorRetryExceeded:
      return TagLostException()
    default:
      return ReadFailedException(readerError.localizedDescription)
    }
  }

  private static let displayMessage: (NFCViewDisplayMessage) -> String? = { message in
    switch message {
    case .requestPresentPassport:
      return "Hold your iPhone near the document's NFC chip."
    case .authenticatingWithPassport(let progress):
      return "Authenticating… \(progress)%"
    case .readingDataGroupProgress(let dataGroup, let progress):
      return "Reading \(dataGroup.getName())… \(progress)%"
    case .successfulRead:
      return "Document read."
    case .error(let error):
      return error.errorDescription
    default:
      return message.description
    }
  }
}

// MARK: - Exceptions
//
// The `code` each of these produces is what reaches JS as `error.code`, and it
// must stay in step with NfcPassportReaderErrorCode in the TypeScript types.

internal final class InvalidMrzKeyException: Exception {
  override var code: String { "INVALID_MRZ_KEY" }
  override var reason: String {
    "The document rejected the derived key. Check the document number, date of birth and expiry date."
  }
}

internal final class TagLostException: Exception {
  override var code: String { "TAG_LOST" }
  override var reason: String { "Lost contact with the document before the read completed." }
}

internal final class SessionLostException: Exception {
  override var code: String { "TAG_LOST" }
  override var reason: String {
    "The NFC session ended before the read finished. Hold the document still against the phone; if it keeps happening on the same document, its photo may be too large to read in one session."
  }
}

internal final class TimeoutException: Exception {
  override var code: String { "TIMEOUT" }
  override var reason: String { "The read did not complete in time." }
}

internal final class UserCanceledException: Exception {
  override var code: String { "USER_CANCELED" }
  override var reason: String { "The read was cancelled." }
}

internal final class NfcUnsupportedException: Exception {
  override var code: String { "NFC_UNSUPPORTED" }
  override var reason: String { "This device cannot read NFC documents." }
}

/// Named for parity with Android's `MasterListUnavailableException`, which carries the
/// same code and produces the same message. Covers both a list that is absent and one
/// that is present but fails verification — the caller's situation is identical.
internal final class MasterListUnavailableException: GenericException<String> {
  override var code: String { "PA_FAILED" }
  override var reason: String {
    "Cannot verify the document: the CSCA master list is unavailable (\(param))."
  }
}

internal final class ReadFailedException: GenericException<String> {
  override var code: String { "READ_FAILED" }
  override var reason: String { "Failed to read the document: \(param)" }
}
