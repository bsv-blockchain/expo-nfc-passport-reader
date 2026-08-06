import Foundation
import OpenSSL

/// Reads a CSCA master list, in either of the two forms a caller may supply.
///
/// - **A PEM bundle** of CSCA certificates. Convenient, but carries no signature:
///   whoever produced the file is trusted implicitly. Fine for an asset baked into
///   the app at build time, where the app signature covers it.
/// - **An ICAO `.ml` file**, which is a CMS `SignedData` signed by ICAO. This is
///   self-authenticating, so it is the form to use for anything fetched at runtime.
///
/// The distinction matters because the master list *is* the trust anchor for Passive
/// Authentication. A substituted list lets an attacker insert their own CSCA and have a
/// forged document verify cleanly. Verifying ICAO's signature against an anchor compiled
/// into the app means the server that served the file need not be trusted at all — it can
/// withhold updates, but it cannot forge one.
///
/// This mirrors `MasterListFile.kt`, which does the same job with BouncyCastle. The two
/// implementations must accept and reject the same files: a list that verifies on one
/// platform and not the other would be worse than either behaviour alone.
///
/// The output is **PEM text** rather than a parsed certificate set, because
/// `NFCPassportReader` hands its CA file to OpenSSL's `X509_LOOKUP_file` with
/// `X509_FILETYPE_PEM` — see `OpenSSLUtils.verifyTrustAndGetIssuerCertificate`. PEM is
/// the only form it accepts, so a signed list is verified here and converted.
internal enum MasterListFile {

  /// Bundled anchor for ICAO's master list signer: the self-signed United Nations CSCA.
  /// Kept in step with `MasterListFile.ANCHOR_ASSET` on Android.
  static let anchorResource = "icaoMasterListAnchor"

  /// OID of the encapsulated content, `id-icao-cscaMasterList`.
  private static let cscaMasterListOID = "2.23.136.1.1.2"

  /// Whether these bytes look like PEM rather than DER.
  ///
  /// Only the head is needed, so callers can sniff a 64-byte prefix instead of reading a
  /// multi-megabyte bundle into memory.
  static func isPem(_ data: Data) -> Bool {
    guard let head = String(data: data.prefix(64), encoding: .ascii) else { return false }
    return head.contains("-----BEGIN")
  }

  /// Verifies an ICAO `.ml` file and returns the CSCA certificates it carries, as PEM.
  ///
  /// Verification is in three parts, and all must hold:
  ///  1. the encapsulated content is a CSCA master list and not something else,
  ///  2. the CMS signature verifies under the signer certificate embedded in the file, and
  ///  3. that signer chains to the anchor compiled into the app.
  ///
  /// Without (3) any self-signed CMS would pass and the exercise would be pointless.
  /// Without (2) the content could be swapped under a valid signer.
  ///
  /// - Throws: ``MasterListUnavailableException`` if any check fails. Failing closed
  ///   matters: the caller falls back to the bundled list rather than proceeding with an
  ///   unverified one.
  static func pemFromSignedMasterList(_ data: Data, anchorFile: URL) throws -> String {
    guard let cms = try readSignedData(data) else {
      throw MasterListUnavailableException("not a CMS SignedData")
    }
    defer { CMS_ContentInfo_free(cms) }

    try assertIsCscaMasterList(cms)

    let store = try trustStore(anchorFile: anchorFile)
    defer { X509_STORE_free(store) }

    let content = try verifyAndExtractContent(cms, against: store)
    return try pemFromCscaMasterList(content)
  }

  // MARK: - CMS

  private static func readSignedData(_ data: Data) throws -> OpaquePointer? {
    guard let input = BIO_new(BIO_s_mem()) else {
      throw MasterListUnavailableException("could not allocate a buffer for the master list")
    }
    defer { BIO_free(input) }

    _ = data.withUnsafeBytes { raw in
      BIO_write(input, raw.baseAddress?.assumingMemoryBound(to: Int8.self), Int32(data.count))
    }
    return d2i_CMS_bio(input, nil)
  }

  private static func assertIsCscaMasterList(_ cms: OpaquePointer) throws {
    guard let oid = CMS_get0_eContentType(cms) else {
      throw MasterListUnavailableException("the signed list declares no content type")
    }

    var buffer = [CChar](repeating: 0, count: 128)
    // The trailing 1 asks for the numeric form, so the comparison does not depend on
    // whether this OpenSSL build happens to know a long name for the OID.
    OBJ_obj2txt(&buffer, Int32(buffer.count), oid, 1)
    let contentType = String(cString: buffer)

    guard contentType == cscaMasterListOID else {
      throw MasterListUnavailableException(
        "unexpected content type \(contentType), expected a CSCA master list")
    }
  }

  private static func trustStore(anchorFile: URL) throws -> OpaquePointer {
    guard let store = X509_STORE_new() else {
      throw MasterListUnavailableException("could not create a certificate store")
    }

    // ICAO requires EC keys to carry explicit domain parameters, which OpenSSL 3 rejects
    // by default. Without this the lists of several issuers fail to verify for a reason
    // that has nothing to do with their authenticity. NFCPassportReader makes the same
    // exception, in verifyTrustAndGetIssuerCertificate.
    X509_STORE_set_verify_cb(store) { ok, context in
      guard ok == 0, let context else { return ok }
      return X509_STORE_CTX_get_error(context) == X509_V_ERR_EC_KEY_EXPLICIT_PARAMS ? 1 : ok
    }

    // Accept the signer for any purpose. This is **required**, not a relaxation for
    // convenience: OpenSSL's CMS code calls X509_STORE_CTX_set_default(ctx, "smime_sign"),
    // so without it verification of a genuine ICAO list fails with "unsuitable certificate
    // purpose" — the master list signer is a document signer, not an S/MIME signer.
    //
    // Verified against a real ICAO list: `openssl cms -verify` fails on it exactly this
    // way and succeeds with `-purpose any`. It also removes a cross-platform divergence,
    // because Android's PKIX validation never applied an S/MIME purpose in the first
    // place — iOS would have rejected lists Android accepted.
    //
    // The checks that matter are untouched: the signature must verify, and the signer must
    // chain to the anchor. Purpose is about what a certificate is *allowed to be used for*,
    // and ICAO's answer to that is carried by the OID of the content, which is asserted
    // separately in assertIsCscaMasterList.
    X509_STORE_set_purpose(store, X509_PURPOSE_ANY)

    guard let lookup = X509_STORE_add_lookup(store, X509_LOOKUP_file()) else {
      X509_STORE_free(store)
      throw MasterListUnavailableException("could not add a lookup to the certificate store")
    }
    guard
      X509_LOOKUP_ctrl(lookup, X509_L_FILE_LOAD, anchorFile.path, Int(X509_FILETYPE_PEM), nil) == 1
    else {
      X509_STORE_free(store)
      throw MasterListUnavailableException(
        "the ICAO anchor at \(anchorFile.lastPathComponent) could not be loaded")
    }
    return store
  }

  /// Runs `CMS_verify`, which checks the signature *and* the signer's chain to the store.
  ///
  /// No flag suppresses either check. In particular `CMS_NO_SIGNER_CERT_VERIFY` is
  /// deliberately absent — with it, any file carrying a well-formed signature from any
  /// certificate would be accepted, which is the whole thing this guards against.
  private static func verifyAndExtractContent(
    _ cms: OpaquePointer, against store: OpaquePointer
  ) throws -> Data {
    guard let output = BIO_new(BIO_s_mem()) else {
      throw MasterListUnavailableException("could not allocate a buffer for the list content")
    }
    defer { BIO_free(output) }

    guard CMS_verify(cms, nil, store, nil, output, 0) == 1 else {
      // OpenSSL's own message distinguishes "signature invalid" from "chain not trusted",
      // which is the difference between a tampered file and the wrong anchor.
      throw MasterListUnavailableException(
        "the master list signature does not verify (\(openSSLError()))")
    }

    let length = BIO_ctrl(output, BIO_CTRL_PENDING, 0, nil)
    guard length > 0 else {
      throw MasterListUnavailableException("the signed list carries no content")
    }

    var bytes = [UInt8](repeating: 0, count: length)
    BIO_read(output, &bytes, Int32(length))
    return Data(bytes)
  }

  /// Drains OpenSSL's error queue into text.
  ///
  /// This matters more than a generic message: OpenSSL distinguishes "signature
  /// mismatch" from "unable to get local issuer certificate", which is the difference
  /// between a tampered file and simply having the wrong anchor for it.
  ///
  /// NFCPassportReader has an equivalent, but its `OpenSSLUtils` is internal to that
  /// module, so these are the same few lines rather than a reach into its internals.
  private static func openSSLError() -> String {
    var messages: [String] = []
    while true {
      let code = ERR_get_error()
      if code == 0 { break }
      var buffer = [CChar](repeating: 0, count: 256)
      ERR_error_string_n(code, &buffer, buffer.count)
      messages.append(String(cString: buffer))
    }
    return messages.isEmpty ? "no OpenSSL error recorded" : messages.joined(separator: "; ")
  }

  // MARK: - CscaMasterList

  /// Converts a `CscaMasterList` to PEM text.
  ///
  /// `CscaMasterList ::= SEQUENCE { version INTEGER, certSet SET OF Certificate }`
  ///
  /// Only the three enclosing headers are walked by hand; each certificate is handed to
  /// `d2i_X509`, which consumes exactly one and advances the cursor. Re-implementing
  /// certificate parsing to iterate a SET would be a poor trade.
  private static func pemFromCscaMasterList(_ content: Data) throws -> String {
    var outer = DerReader(content)
    guard let body = outer.value(ofTag: 0x30) else {
      throw MasterListUnavailableException("master list content is not a SEQUENCE")
    }

    var inner = DerReader(body)
    guard inner.value(ofTag: 0x02) != nil else {
      throw MasterListUnavailableException("master list content is not a CscaMasterList")
    }
    guard let certificateSet = inner.value(ofTag: 0x31) else {
      throw MasterListUnavailableException("master list has no certificate set")
    }

    let certificates = readCertificates(certificateSet)
    guard !certificates.isEmpty else {
      throw MasterListUnavailableException("master list contains no usable certificates")
    }
    defer { certificates.forEach { X509_free($0) } }

    guard let output = BIO_new(BIO_s_mem()) else {
      throw MasterListUnavailableException("could not allocate a buffer for the PEM output")
    }
    defer { BIO_free(output) }

    for certificate in certificates {
      PEM_write_bio_X509(output, certificate)
    }

    let length = BIO_ctrl(output, BIO_CTRL_PENDING, 0, nil)
    var buffer = [CChar](repeating: 0, count: length + 1)
    BIO_read(output, &buffer, Int32(length))
    buffer[length] = 0
    return String(cString: buffer)
  }

  /// Reads consecutive DER certificates, stopping at the first that will not parse.
  ///
  /// A malformed entry costs the remainder of the list rather than the whole file. The
  /// content has already been signed by ICAO at this point, so a parse failure means an
  /// encoding this OpenSSL will not accept, not an attack.
  private static func readCertificates(_ derSet: Data) -> [OpaquePointer] {
    var certificates: [OpaquePointer] = []
    let bytes = [UInt8](derSet)

    bytes.withUnsafeBufferPointer { buffer in
      guard var start = buffer.baseAddress else { return }
      var remaining = buffer.count

      while remaining > 0 {
        var cursor: UnsafePointer<UInt8>? = start
        guard let certificate = d2i_X509(nil, &cursor, remaining), let advanced = cursor else {
          break
        }
        certificates.append(certificate)

        let consumed = advanced - start
        guard consumed > 0 else { break }  // No progress would spin forever.
        start = advanced
        remaining -= consumed
      }
    }
    return certificates
  }
}

/// A minimal DER reader, for the three headers enclosing the certificate set.
///
/// Deliberately not a general ASN.1 parser: it reads one tag-length-value at the current
/// position and nothing more. Every length is bounds-checked against the buffer, and the
/// indefinite-length form is refused because DER forbids it — so a truncated or hostile
/// file yields nil rather than an out-of-range read.
private struct DerReader {
  private let bytes: [UInt8]
  private var index = 0

  init(_ data: Data) {
    bytes = [UInt8](data)
  }

  /// The value of the next element, if it carries the expected tag.
  mutating func value(ofTag expected: UInt8) -> Data? {
    guard index < bytes.count, bytes[index] == expected else { return nil }
    index += 1

    guard let length = readLength() else { return nil }
    guard index + length <= bytes.count else { return nil }

    let value = Data(bytes[index..<(index + length)])
    index += length
    return value
  }

  private mutating func readLength() -> Int? {
    guard index < bytes.count else { return nil }
    let first = bytes[index]
    index += 1

    if first < 0x80 {
      return Int(first)
    }

    let count = Int(first & 0x7F)
    // 0x80 is the indefinite form: legal in BER, forbidden in DER. More than four bytes
    // of length would exceed anything a master list could plausibly be.
    guard count > 0, count <= 4, index + count <= bytes.count else { return nil }

    var length = 0
    for offset in 0..<count {
      length = (length << 8) | Int(bytes[index + offset])
    }
    index += count
    return length
  }
}
