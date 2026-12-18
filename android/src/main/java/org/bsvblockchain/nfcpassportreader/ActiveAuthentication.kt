package org.bsvblockchain.nfcpassportreader

import org.bouncycastle.crypto.Digest
import org.bouncycastle.crypto.digests.SHA1Digest
import org.bouncycastle.crypto.digests.SHA224Digest
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.digests.SHA384Digest
import org.bouncycastle.crypto.digests.SHA512Digest
import org.bouncycastle.crypto.engines.RSAEngine
import org.bouncycastle.crypto.params.ECPublicKeyParameters
import org.bouncycastle.crypto.params.RSAKeyParameters
import org.bouncycastle.crypto.signers.DSADigestSigner
import org.bouncycastle.crypto.signers.ECDSASigner
import org.bouncycastle.crypto.signers.ISO9796d2Signer
import org.bouncycastle.crypto.signers.PlainDSAEncoding
import org.bouncycastle.crypto.util.PublicKeyFactory

/**
 * Checks an Active Authentication response (ICAO 9303-11 §6.1) on the phone.
 *
 * Only this phone's opinion: the signature itself is what a verifier checks.
 * Uses BouncyCastle's lightweight API, not JCA, so it does not depend on which
 * provider Android registers under "BC".
 */
internal object ActiveAuthentication {
  /**
   * @param subjectPublicKeyInfo the DG15 key, DER.
   * @param ecdsaSignatureOid the signature algorithm from DG14's
   *   `ActiveAuthenticationInfo`. Required for an ECDSA key: ICAO puts the hash
   *   there, and without it nothing is guessed. Ignored for RSA, whose trailer
   *   names its hash.
   * @return false for a signature that does not verify, and for anything that
   *   cannot be checked.
   */
  fun verify(subjectPublicKeyInfo: ByteArray, ecdsaSignatureOid: String?, challenge: ByteArray, signature: ByteArray): Boolean =
    try {
      when (val key = PublicKeyFactory.createKey(subjectPublicKeyInfo)) {
        is RSAKeyParameters -> !key.isPrivate && verifyRsa(key, challenge, signature)
        is ECPublicKeyParameters -> verifyEcdsa(key, ecdsaSignatureOid, challenge, signature)
        else -> false
      }
    } catch (e: Exception) {
      false
    }

  /**
   * ISO/IEC 9796-2 digital signature scheme 1, partial message recovery: the
   * block holds the chip's own bytes (M1), recovered here, and the hash of
   * M1 ‖ challenge. The trailer names the hash: `BC` is SHA-1, `xx CC` names it
   * by its ISO/IEC 10118-3 number.
   */
  private fun verifyRsa(key: RSAKeyParameters, challenge: ByteArray, signature: ByteArray): Boolean {
    val block = RSAEngine().run {
      init(false, key)
      processBlock(signature, 0, signature.size)
    }
    val last = block.last().toInt() and 0xFF
    val (digest, implicit) =
      when {
        last == 0xBC -> SHA1Digest() to true
        last == 0xCC && block.size >= 2 -> (rsaDigest(block[block.size - 2].toInt() and 0xFF) ?: return false) to false
        else -> return false
      }
    val signer = ISO9796d2Signer(RSAEngine(), digest, implicit)
    signer.init(false, key)
    signer.updateWithRecoveredMessage(signature)
    signer.update(challenge, 0, challenge.size)
    return signer.verifySignature(signature)
  }

  private fun rsaDigest(hashId: Int): Digest? =
    when (hashId) {
      0x33 -> SHA1Digest()
      0x34 -> SHA256Digest()
      0x35 -> SHA512Digest()
      0x36 -> SHA384Digest()
      0x38 -> SHA224Digest()
      else -> null
    }

  /** Plain (r ‖ s) ECDSA over the challenge, BSI TR-03111. */
  private fun verifyEcdsa(key: ECPublicKeyParameters, oid: String?, challenge: ByteArray, signature: ByteArray): Boolean {
    val digest = ecdsaDigest(oid ?: return false) ?: return false
    val signer = DSADigestSigner(ECDSASigner(), digest, PlainDSAEncoding.INSTANCE)
    signer.init(false, key)
    signer.update(challenge, 0, challenge.size)
    return signer.verifySignature(signature)
  }

  /**
   * BSI TR-03111 `ecdsa-plain-*` (0.4.0.127.0.7.1.1.4.1.x), the OIDs
   * `ActiveAuthenticationInfo` carries. The same set the iOS reader knows, so
   * one chip gets one verdict on both platforms.
   */
  private fun ecdsaDigest(oid: String): Digest? =
    when (oid) {
      "0.4.0.127.0.7.1.1.4.1.1" -> SHA1Digest()
      "0.4.0.127.0.7.1.1.4.1.2" -> SHA224Digest()
      "0.4.0.127.0.7.1.1.4.1.3" -> SHA256Digest()
      "0.4.0.127.0.7.1.1.4.1.4" -> SHA384Digest()
      "0.4.0.127.0.7.1.1.4.1.5" -> SHA512Digest()
      else -> null
    }
}
