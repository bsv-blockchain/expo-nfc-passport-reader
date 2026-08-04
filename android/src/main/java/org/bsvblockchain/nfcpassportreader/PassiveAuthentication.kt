package org.bsvblockchain.nfcpassportreader

import android.util.Base64
import java.io.ByteArrayInputStream
import java.security.MessageDigest
import java.security.Signature
import java.security.cert.CertPathValidator
import java.security.cert.CertificateFactory
import java.security.cert.PKIXCertPathValidatorResult
import java.security.cert.PKIXParameters
import java.security.cert.TrustAnchor
import java.security.cert.X509Certificate
import java.time.format.DateTimeFormatter
import java.time.ZoneOffset
import org.jmrtd.lds.SODFile

/** Outcome of Passive Authentication, mirroring the iOS reader's fields. */
data class VerificationResult(
  /** The Document Signer certificate chains to a CSCA in the master list. */
  val passportCorrectlySigned: Boolean,
  /** The SOD's signature verified against the Document Signer certificate. */
  val documentSigningCertificateVerified: Boolean,
  /** Every data group read matched its hash in the SOD. */
  val passportDataNotTampered: Boolean,
  /** Why any of the above are false. */
  val errors: List<String>,
  /** The signed evidence the verdict came from; null if the SOD was unparseable. */
  val securityObject: SecurityObject? = null,
)

/** Certificates, signature container and hashes behind the verdict. */
data class SecurityObject(
  /** EF.SOD, base64 DER — the CMS SignedData with certificates and signature. */
  val sod: String,
  val hashAlgorithm: String,
  val dataGroupHashes: List<DataGroupHashEntry>,
  val documentSignerCertificate: CertificateInfo?,
  val countrySigningCertificate: CertificateInfo?,
)

data class CertificateInfo(
  val subject: String,
  val issuer: String,
  val serialNumber: String,
  val notBefore: String,
  val notAfter: String,
  val signatureAlgorithm: String,
  /** PEM encoded, matching what the iOS side returns. */
  val pem: String,
)

data class DataGroupHashEntry(
  val dataGroup: String,
  val sodHash: String,
  val computedHash: String,
  val match: Boolean,
)

/**
 * Passive Authentication for eMRTDs, per ICAO 9303 Part 11.
 *
 * Three independent checks, each reported separately so a caller can tell a
 * tampered data group from an untrusted issuer:
 *  1. the SOD signature verifies under the Document Signer certificate,
 *  2. every data group we read hashes to the value the SOD claims,
 *  3. the Document Signer certificate chains to a trusted CSCA.
 *
 * jmrtd 0.7.18 has no `checkDocSignature` helper, so step 1 is assembled from
 * `getEContent`/`getEncryptedDigest` here.
 *
 * A failure is always reported, never swallowed — the predecessor library's
 * habit of catching and ignoring verification exceptions is what made it unable
 * to distinguish a genuine document from a forgery.
 */
object PassiveAuthentication {

  /**
   * @param sodBytes raw EF.SOD contents.
   * @param dataGroups data group number (1 for DG1, 2 for DG2, …) to raw bytes,
   *   for the groups actually read. Groups the SOD covers but we did not read
   *   are not checked — [VerificationResult.passportDataNotTampered] therefore
   *   attests only to what was read.
   * @param trustAnchors CSCA certificates to chain against. Empty means the
   *   issuer cannot be established and [VerificationResult.passportCorrectlySigned]
   *   is reported false.
   */
  fun verify(
    sodBytes: ByteArray,
    dataGroups: Map<Int, ByteArray>,
    trustAnchors: Set<TrustAnchor>,
  ): VerificationResult {
    val errors = mutableListOf<String>()

    val sod =
      try {
        SODFile(ByteArrayInputStream(sodBytes))
      } catch (e: Exception) {
        // No securityObject: there is nothing trustworthy to describe.
        return VerificationResult(
          passportCorrectlySigned = false,
          documentSigningCertificateVerified = false,
          passportDataNotTampered = false,
          errors = listOf("Could not parse the SOD: ${e.message}"),
        )
      }

    val documentSigner = sod.docSigningCertificate
    val signatureVerified = verifySodSignature(sod, documentSigner, errors)
    val hashEntries = mutableListOf<DataGroupHashEntry>()
    val hashesMatch = verifyDataGroupHashes(sod, dataGroups, errors, hashEntries)
    val csca = verifyCertificateChain(documentSigner, trustAnchors, errors)

    return VerificationResult(
      passportCorrectlySigned = csca != null,
      documentSigningCertificateVerified = signatureVerified,
      passportDataNotTampered = hashesMatch,
      errors = errors,
      securityObject =
        SecurityObject(
          sod = Base64.encodeToString(sodBytes, Base64.NO_WRAP),
          hashAlgorithm = runCatching { sod.digestAlgorithm }.getOrDefault("unknown"),
          dataGroupHashes = hashEntries,
          documentSignerCertificate = documentSigner?.let(::describe),
          countrySigningCertificate = csca?.let(::describe),
        ),
    )
  }

  /** Renders a certificate into the same shape the iOS side returns. */
  private fun describe(certificate: X509Certificate): CertificateInfo =
    CertificateInfo(
      subject = certificate.subjectX500Principal.name,
      issuer = certificate.issuerX500Principal.name,
      serialNumber = certificate.serialNumber.toString(16).uppercase(),
      notBefore = ISO_INSTANT.format(certificate.notBefore.toInstant()),
      notAfter = ISO_INSTANT.format(certificate.notAfter.toInstant()),
      signatureAlgorithm = certificate.sigAlgName ?: "",
      pem = toPem(certificate),
    )

  private fun toPem(certificate: X509Certificate): String {
    val body =
      Base64.encodeToString(certificate.encoded, Base64.NO_WRAP).chunked(64).joinToString("\n")
    return "-----BEGIN CERTIFICATE-----\n$body\n-----END CERTIFICATE-----\n"
  }

  /** Step 1: the SOD's signed attributes verify under the Document Signer key. */
  private fun verifySodSignature(
    sod: SODFile,
    documentSigner: X509Certificate?,
    errors: MutableList<String>,
  ): Boolean {
    if (documentSigner == null) {
      errors.add("The SOD contains no Document Signer certificate")
      return false
    }

    return try {
      val algorithm = jcaSignatureAlgorithm(sod)
      val signature = Signature.getInstance(algorithm)

      // RSASSA-PSS carries its digest, MGF and salt length as parameters; without
      // them the verification fails even for a genuine signature.
      if (algorithm == RSASSA_PSS) {
        sod.digestEncryptionAlgorithmParams?.let { signature.setParameter(it) }
      }

      signature.initVerify(documentSigner.publicKey)
      signature.update(sod.eContent)

      if (signature.verify(sod.encryptedDigest)) {
        true
      } else {
        errors.add("The SOD signature does not verify under the Document Signer certificate")
        false
      }
    } catch (e: Exception) {
      errors.add("Could not verify the SOD signature: ${e.message}")
      false
    }
  }

  /**
   * Translates jmrtd's algorithm mnemonics into a JCA algorithm name.
   *
   * `getDigestEncryptionAlgorithm` returns either a complete name
   * ("SHA256withRSA"), a bare key algorithm ("RSA") that has to be combined
   * with the digest, or jmrtd's own "SSAwithRSA/PSS" spelling, which is not a
   * JCA name at all.
   */
  private fun jcaSignatureAlgorithm(sod: SODFile): String {
    val encryption = sod.digestEncryptionAlgorithm
    val digest = sod.signerInfoDigestAlgorithm

    return when {
      encryption == null ->
        throw IllegalStateException("The SOD does not state a signature algorithm")
      encryption == JMRTD_PSS_MNEMONIC -> RSASSA_PSS
      encryption.contains("with", ignoreCase = true) -> encryption
      digest != null -> "${digest.replace("-", "")}with$encryption"
      else ->
        throw IllegalStateException(
          "Cannot build a signature algorithm from encryption=$encryption digest=$digest"
        )
    }
  }

  /** Step 2: each data group read hashes to the value the SOD records. */
  private fun verifyDataGroupHashes(
    sod: SODFile,
    dataGroups: Map<Int, ByteArray>,
    errors: MutableList<String>,
    entries: MutableList<DataGroupHashEntry>,
  ): Boolean {
    val expectedHashes =
      try {
        sod.dataGroupHashes
      } catch (e: Exception) {
        errors.add("Could not read the data group hashes from the SOD: ${e.message}")
        return false
      }

    if (expectedHashes.isEmpty()) {
      errors.add("The SOD records no data group hashes")
      return false
    }
    if (dataGroups.isEmpty()) {
      errors.add("No data groups were available to check against the SOD")
      return false
    }

    val digest =
      try {
        MessageDigest.getInstance(sod.digestAlgorithm)
      } catch (e: Exception) {
        errors.add("Unsupported SOD digest algorithm ${sod.digestAlgorithm}: ${e.message}")
        return false
      }

    var allMatch = true
    for ((number, bytes) in dataGroups) {
      val expected = expectedHashes[number]
      if (expected == null) {
        // We read a group the SOD does not cover. That is a mismatch between
        // chip contents and its signed manifest, so treat it as tampering.
        errors.add("DG$number was read but the SOD records no hash for it")
        allMatch = false
        continue
      }

      digest.reset()
      val computed = digest.digest(bytes)
      // Constant-time comparison: hash equality is a security decision.
      val matches = MessageDigest.isEqual(expected, computed)
      entries.add(
        DataGroupHashEntry(
          dataGroup = "DG$number",
          sodHash = expected.toHex(),
          computedHash = computed.toHex(),
          match = matches,
        )
      )
      if (!matches) {
        errors.add("DG$number does not match its hash in the SOD")
        allMatch = false
      }
    }

    return allMatch
  }

  private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it) }

  /**
   * Step 3: the Document Signer certificate chains to a trusted CSCA.
   *
   * @return the CSCA it chained to, or null if the chain could not be built.
   */
  private fun verifyCertificateChain(
    documentSigner: X509Certificate?,
    trustAnchors: Set<TrustAnchor>,
    errors: MutableList<String>,
  ): X509Certificate? {
    if (documentSigner == null) {
      return null
    }
    if (trustAnchors.isEmpty()) {
      errors.add(
        "No CSCA trust anchors are available, so the document's issuer cannot be established"
      )
      return null
    }

    return try {
      val certPath =
        CertificateFactory.getInstance("X.509").generateCertPath(listOf(documentSigner))
      val parameters =
        PKIXParameters(trustAnchors).apply {
          // CSCA certificates are distributed out of band via the ICAO master
          // list; there is no CRL or OCSP responder to consult, and leaving
          // revocation on would fail every otherwise-valid chain.
          isRevocationEnabled = false
        }

      val result =
        CertPathValidator.getInstance("PKIX").validate(certPath, parameters)
          as PKIXCertPathValidatorResult
      result.trustAnchor.trustedCert
    } catch (e: Exception) {
      errors.add("The Document Signer certificate does not chain to a trusted CSCA: ${e.message}")
      null
    }
  }

  private val ISO_INSTANT: DateTimeFormatter =
    DateTimeFormatter.ISO_INSTANT.withZone(ZoneOffset.UTC)

  /** jmrtd's non-JCA spelling for RSASSA-PSS. */
  private const val JMRTD_PSS_MNEMONIC = "SSAwithRSA/PSS"

  /** The JCA name for the same algorithm. */
  private const val RSASSA_PSS = "RSASSA-PSS"
}
