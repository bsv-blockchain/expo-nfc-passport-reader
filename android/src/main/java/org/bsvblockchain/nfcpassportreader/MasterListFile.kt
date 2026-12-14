package org.bsvblockchain.nfcpassportreader

import java.io.ByteArrayInputStream
import java.security.cert.CertPathValidator
import java.security.cert.CertificateFactory
import java.security.cert.PKIXParameters
import java.security.cert.TrustAnchor
import java.security.cert.X509Certificate
import org.bouncycastle.asn1.ASN1Integer
import org.bouncycastle.asn1.ASN1Sequence
import org.bouncycastle.asn1.ASN1Set
import org.bouncycastle.cert.X509CertificateHolder
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cms.CMSSignedData
import org.bouncycastle.cms.jcajce.JcaSimpleSignerInfoVerifierBuilder
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.bouncycastle.util.Selector

/**
 * Reads a CSCA master list, in either of the two forms a caller may supply.
 *
 * - **A PEM bundle** of CSCA certificates. Convenient, but carries no signature:
 *   whoever produced the file is trusted implicitly. Fine for an asset baked into
 *   the app at build time, where the app signature covers it.
 * - **An ICAO `.ml` file**, which is a CMS `SignedData` signed by ICAO. This is
 *   self-authenticating, so it is the form to use for anything fetched at runtime.
 *
 * The distinction matters because the master list *is* the trust anchor for
 * Passive Authentication. A substituted list lets an attacker insert their own
 * CSCA and have a forged document verify cleanly. Verifying ICAO's signature
 * against an anchor compiled into the app means the server that served the file
 * need not be trusted at all — it can withhold updates, but it cannot forge one.
 */
object MasterListFile {

  /** Anchor for ICAO's master list signer: the self-signed United Nations CSCA. */
  const val ANCHOR_ASSET = "icaoMasterListAnchor.pem"

  /** OID of the encapsulated content, `id-icao-cscaMasterList`. */
  private const val CSCA_MASTER_LIST_OID = "2.23.136.1.1.2"

  /**
   * The bundled BouncyCastle, passed as an instance rather than looked up by name.
   * Android registers its own trimmed copy under the same name, "BC", which has no
   * X.509 CertificateFactory: a lookup by name finds that one, and every signed
   * list then fails with "X.509 not found" before its signature is checked.
   */
  private val bouncyCastle = BouncyCastleProvider()

  /** Whether [bytes] look like a PEM bundle rather than DER. */
  fun isPem(bytes: ByteArray): Boolean {
    val head = String(bytes.copyOfRange(0, minOf(64, bytes.size)), Charsets.US_ASCII)
    return head.contains("-----BEGIN")
  }

  /** Parses a PEM (or DER) bundle of certificates with no signature check. */
  fun readCertificateBundle(bytes: ByteArray): Set<TrustAnchor> {
    val certificates =
      CertificateFactory.getInstance("X.509").generateCertificates(ByteArrayInputStream(bytes))
    return certificates.filterIsInstance<X509Certificate>().map { TrustAnchor(it, null) }.toSet()
  }

  /**
   * Verifies an ICAO `.ml` file and returns the CSCA certificates it carries.
   *
   * Verification is in two parts, and both must hold:
   *  1. the CMS signature verifies under the signer certificate embedded in the
   *     file, and
   *  2. that signer chains to [anchors] — the certificate compiled into the app.
   *
   * Without (2), any self-signed CMS would pass and the exercise would be
   * pointless. Without (1), the content could be swapped under a valid signer.
   *
   * @throws MasterListUnavailableException if either check fails, or if the
   *   content is not a CSCA master list. Failing closed matters: the caller falls
   *   back to the bundled list rather than proceeding with an unverified one.
   */
  fun readSignedMasterList(bytes: ByteArray, anchors: Set<TrustAnchor>): Set<TrustAnchor> {
    if (anchors.isEmpty()) {
      throw MasterListUnavailableException("no ICAO anchor available to verify the signed list")
    }

    val signedData =
      try {
        CMSSignedData(bytes)
      } catch (e: Exception) {
        throw MasterListUnavailableException("not a CMS SignedData (${e.message})")
      }

    val contentType = signedData.signedContentTypeOID
    if (contentType != CSCA_MASTER_LIST_OID) {
      throw MasterListUnavailableException(
        "unexpected content type $contentType, expected a CSCA master list"
      )
    }

    verifySignature(signedData, anchors)

    val content =
      signedData.signedContent?.content as? ByteArray
        ?: throw MasterListUnavailableException("the signed list carries no content")

    return parseCscaMasterList(content)
  }

  /** Step 1 and 2: signature verifies, and its signer chains to an embedded anchor. */
  private fun verifySignature(signedData: CMSSignedData, anchors: Set<TrustAnchor>) {
    val signers = signedData.signerInfos.signers
    if (signers.isEmpty()) {
      throw MasterListUnavailableException("the signed list has no signers")
    }

    for (signer in signers) {
      // SignerId implements Selector<X509CertificateHolder>, but Kotlin will not
      // infer that through the raw Java signature.
      @Suppress("UNCHECKED_CAST")
      val selector = signer.sid as Selector<X509CertificateHolder>
      val holder =
        signedData.certificates.getMatches(selector).firstOrNull()
          ?: throw MasterListUnavailableException("signer certificate is not included in the file")
      val certificate =
        JcaX509CertificateConverter()
          .setProvider(bouncyCastle)
          .getCertificate(holder)

      val signatureValid =
        try {
          signer.verify(
            JcaSimpleSignerInfoVerifierBuilder()
              .setProvider(bouncyCastle)
              .build(certificate)
          )
        } catch (e: Exception) {
          throw MasterListUnavailableException("signature check failed (${e.message})")
        }

      if (!signatureValid) {
        throw MasterListUnavailableException("the master list signature does not verify")
      }

      chainsToAnchor(certificate, anchors)
    }
  }

  private fun chainsToAnchor(signer: X509Certificate, anchors: Set<TrustAnchor>) {
    try {
      val path = CertificateFactory.getInstance("X.509").generateCertPath(listOf(signer))
      val parameters =
        PKIXParameters(anchors).apply {
          // No CRL or OCSP responder is published for these; revocation checking
          // would fail every otherwise-valid chain.
          isRevocationEnabled = false
        }
      CertPathValidator.getInstance("PKIX").validate(path, parameters)
    } catch (e: Exception) {
      throw MasterListUnavailableException(
        "the master list signer does not chain to the trusted ICAO anchor (${e.message})"
      )
    }
  }

  /**
   * Extracts the certificates from a `CscaMasterList`:
   * `SEQUENCE { version INTEGER, certSet SET OF Certificate }`.
   */
  private fun parseCscaMasterList(content: ByteArray): Set<TrustAnchor> {
    val sequence =
      try {
        ASN1Sequence.getInstance(content)
      } catch (e: Exception) {
        throw MasterListUnavailableException("master list content is not a SEQUENCE (${e.message})")
      }

    if (sequence.size() != 2 || sequence.getObjectAt(0) !is ASN1Integer) {
      throw MasterListUnavailableException("master list content is not a CscaMasterList")
    }

    val certSet =
      try {
        ASN1Set.getInstance(sequence.getObjectAt(1))
      } catch (e: Exception) {
        throw MasterListUnavailableException("master list has no certificate set (${e.message})")
      }

    val factory = CertificateFactory.getInstance("X.509")
    val anchors =
      certSet.objects
        .asSequence()
        .mapNotNull { entry ->
          try {
            val der = ASN1Sequence.getInstance(entry).getEncoded("DER")
            factory.generateCertificate(ByteArrayInputStream(der)) as? X509Certificate
          } catch (e: Exception) {
            // Skip an individual malformed entry rather than losing the whole list.
            null
          }
        }
        .map { TrustAnchor(it, null) }
        .toSet()

    if (anchors.isEmpty()) {
      throw MasterListUnavailableException("master list contains no usable certificates")
    }
    return anchors
  }
}
