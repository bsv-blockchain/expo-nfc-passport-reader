package org.bsvblockchain.nfcpassportreader

import java.io.ByteArrayInputStream
import java.security.MessageDigest
import java.security.Signature
import java.security.cert.CertPathValidator
import java.security.cert.CertificateFactory
import java.security.cert.PKIXParameters
import java.security.cert.TrustAnchor
import java.security.cert.X509Certificate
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
        return VerificationResult(
          passportCorrectlySigned = false,
          documentSigningCertificateVerified = false,
          passportDataNotTampered = false,
          errors = listOf("Could not parse the SOD: ${e.message}"),
        )
      }

    val documentSigner = sod.docSigningCertificate
    val signatureVerified = verifySodSignature(sod, documentSigner, errors)
    val hashesMatch = verifyDataGroupHashes(sod, dataGroups, errors)
    val chainsToCsca = verifyCertificateChain(documentSigner, trustAnchors, errors)

    return VerificationResult(
      passportCorrectlySigned = chainsToCsca,
      documentSigningCertificateVerified = signatureVerified,
      passportDataNotTampered = hashesMatch,
      errors = errors,
    )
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
      if (!MessageDigest.isEqual(expected, computed)) {
        errors.add("DG$number does not match its hash in the SOD")
        allMatch = false
      }
    }

    return allMatch
  }

  /** Step 3: the Document Signer certificate chains to a trusted CSCA. */
  private fun verifyCertificateChain(
    documentSigner: X509Certificate?,
    trustAnchors: Set<TrustAnchor>,
    errors: MutableList<String>,
  ): Boolean {
    if (documentSigner == null) {
      return false
    }
    if (trustAnchors.isEmpty()) {
      errors.add(
        "No CSCA trust anchors are available, so the document's issuer cannot be established"
      )
      return false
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

      CertPathValidator.getInstance("PKIX").validate(certPath, parameters)
      true
    } catch (e: Exception) {
      errors.add("The Document Signer certificate does not chain to a trusted CSCA: ${e.message}")
      false
    }
  }

  /** jmrtd's non-JCA spelling for RSASSA-PSS. */
  private const val JMRTD_PSS_MNEMONIC = "SSAwithRSA/PSS"

  /** The JCA name for the same algorithm. */
  private const val RSASSA_PSS = "RSASSA-PSS"
}
