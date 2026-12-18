package org.bsvblockchain.nfcpassportreader

import java.io.ByteArrayInputStream
import java.math.BigInteger
import java.security.PublicKey
import org.jmrtd.lds.ActiveAuthenticationInfo
import org.jmrtd.lds.ChipAuthenticationInfo
import org.jmrtd.lds.ChipAuthenticationPublicKeyInfo
import org.jmrtd.lds.SecurityInfo
import org.jmrtd.lds.icao.DG14File
import org.jmrtd.lds.icao.DG15File

/** A Chip Authentication key from DG14, with what `doEACCA` needs to use it. */
internal data class ChipAuthenticationKey(
  val keyId: BigInteger?,
  val protocolOid: String,
  val publicKeyOid: String,
  val publicKey: PublicKey,
)

/**
 * What DG14 and DG15 say about the chip's own keys. Every parse failure is an
 * absence: a malformed optional group must not fail an otherwise-good read.
 */
internal object ChipSecurity {
  /**
   * The signature algorithm for an ECDSA Active Authentication key, from DG14's
   * `ActiveAuthenticationInfo` (ICAO 9303-11 §9.2.8). Null when DG14 has none.
   */
  fun aaSignatureOid(dg14: ByteArray): String? =
    securityInfos(dg14).filterIsInstance<ActiveAuthenticationInfo>().firstOrNull()?.signatureAlgorithmOID

  /**
   * The chip's CA keys. Each takes its protocol from the `ChipAuthenticationInfo`
   * with the same key id; without one, ICAO 9303-11 §6.2 has the 3DES protocol
   * for the key's type.
   */
  fun chipAuthenticationKeys(dg14: ByteArray): List<ChipAuthenticationKey> {
    val infos = securityInfos(dg14)
    val protocols = infos.filterIsInstance<ChipAuthenticationInfo>()
    return infos.filterIsInstance<ChipAuthenticationPublicKeyInfo>().mapNotNull { key ->
      val protocol =
        protocols.firstOrNull { it.keyId == key.keyId }?.objectIdentifier
          ?: when (key.objectIdentifier) {
            SecurityInfo.ID_PK_ECDH -> SecurityInfo.ID_CA_ECDH_3DES_CBC_CBC
            SecurityInfo.ID_PK_DH -> SecurityInfo.ID_CA_DH_3DES_CBC_CBC
            else -> return@mapNotNull null
          }
      ChipAuthenticationKey(key.keyId, protocol, key.objectIdentifier, key.subjectPublicKey)
    }
  }

  /** The Active Authentication key from DG15, as SubjectPublicKeyInfo DER. */
  fun aaPublicKeyInfo(dg15: ByteArray): ByteArray? =
    try {
      DG15File(ByteArrayInputStream(dg15)).publicKey?.encoded
    } catch (e: Exception) {
      null
    }

  private fun securityInfos(dg14: ByteArray): Collection<SecurityInfo> =
    try {
      DG14File(ByteArrayInputStream(dg14)).securityInfos
    } catch (e: Exception) {
      emptyList()
    }
}
