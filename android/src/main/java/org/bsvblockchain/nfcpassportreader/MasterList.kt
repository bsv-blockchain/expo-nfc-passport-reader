package org.bsvblockchain.nfcpassportreader

import android.content.Context
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.security.cert.CertificateFactory
import java.security.cert.TrustAnchor
import java.security.cert.X509Certificate

/**
 * CSCA trust anchors for Passive Authentication.
 *
 * The list is a PEM bundle of Country Signing CA certificates, derived from the
 * ICAO PKD master list. The same file is shipped to both platforms — iOS feeds
 * it to OpenSSL's `X509_LOOKUP_file`, and here it becomes a set of
 * [TrustAnchor]s for `CertPathValidator`.
 */
object MasterList {
  /** Bundled asset name, kept in step with the iOS resource bundle. */
  const val ASSET_NAME = "masterList.pem"

  private var cached: Set<TrustAnchor>? = null
  private var cachedIcaoAnchors: Set<TrustAnchor>? = null

  /**
   * Loads the trust anchors, preferring a caller-supplied override.
   *
   * An explicitly supplied path that cannot be read is a hard error: the caller
   * named a specific list, so quietly ignoring it would be wrong.
   *
   * A *missing bundled* list is not an error — it yields an empty set, and
   * [PassiveAuthentication] then reports `passportCorrectlySigned = false` with
   * an explicit reason. That keeps the library usable for callers who only need
   * data-integrity checking, without ever reporting an unverified document as
   * verified. No CSCA list ships by default; see `scripts/build-master-list.md`.
   *
   * @param overridePath absolute path to a PEM bundle, for supplying a fresher
   *   list than the shipped release without waiting for a package update.
   * @throws MasterListUnavailableException if [overridePath] cannot be read.
   */
  fun trustAnchors(context: Context, overridePath: String?): Set<TrustAnchor> {
    if (overridePath != null) {
      val file = File(overridePath)
      if (!file.isFile) {
        throw MasterListUnavailableException(overridePath)
      }
      return read(file.readBytes(), overridePath, context)
    }

    cached?.let {
      return it
    }

    val anchors =
      try {
        context.assets.open(ASSET_NAME).use { read(it.readBytes(), ASSET_NAME, context) }
      } catch (e: Exception) {
        // No bundled list. Verification proceeds and reports the gap.
        emptySet()
      }

    cached = anchors
    return anchors
  }

  /**
   * Verifies a list and reports what it holds, without performing a read.
   *
   * Exists so a fetched list can be checked *before* it is adopted. Discovering during
   * a read that a download was corrupt is too late — the bundled list has already been
   * passed over by then.
   *
   * @return the certificate count, and whether an ICAO signature was verified as
   *   opposed to the file being a PEM bundle taken on trust.
   * @throws MasterListUnavailableException if the file is missing or unusable.
   */
  fun verify(context: Context, path: String): Pair<Int, Boolean> {
    val file = File(path)
    if (!file.isFile) {
      throw MasterListUnavailableException(path)
    }
    val bytes = file.readBytes()
    val signed = !MasterListFile.isPem(bytes)
    return read(bytes, path, context).size to signed
  }

  /**
   * Reads either form of master list.
   *
   * A PEM bundle is taken on trust — appropriate for an asset covered by the app
   * signature. An ICAO `.ml` file is CMS-signed, so its signature is verified
   * against the anchor compiled into the app before any certificate in it is
   * trusted. That is what makes a list fetched at runtime safe: the server can
   * withhold an update but cannot forge one.
   */
  private fun read(bytes: ByteArray, source: String, context: Context): Set<TrustAnchor> {
    if (MasterListFile.isPem(bytes)) {
      return parse(ByteArrayInputStream(bytes), source)
    }
    return MasterListFile.readSignedMasterList(bytes, icaoAnchors(context))
  }

  /** The ICAO master list signer's trust anchor, bundled with the library. */
  private fun icaoAnchors(context: Context): Set<TrustAnchor> =
    cachedIcaoAnchors
      ?: try {
          context.assets
            .open(MasterListFile.ANCHOR_ASSET)
            .use { MasterListFile.readCertificateBundle(it.readBytes()) }
            .also { cachedIcaoAnchors = it }
        } catch (e: Exception) {
          throw MasterListUnavailableException(
            "${MasterListFile.ANCHOR_ASSET} is missing, so a signed master list cannot be verified"
          )
        }

  private fun parse(stream: InputStream, source: String): Set<TrustAnchor> {
    val certificates =
      try {
        // generateCertificates reads every PEM block in the bundle.
        CertificateFactory.getInstance("X.509").generateCertificates(stream)
      } catch (e: Exception) {
        throw MasterListUnavailableException("$source is not a readable PEM bundle (${e.message})")
      }

    val anchors =
      certificates.filterIsInstance<X509Certificate>().map { TrustAnchor(it, null) }.toSet()

    if (anchors.isEmpty()) {
      throw MasterListUnavailableException("$source contains no X.509 certificates")
    }
    return anchors
  }
}
