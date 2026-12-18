package org.bsvblockchain.nfcpassportreader

import java.math.BigInteger
import java.security.SecureRandom
import org.bouncycastle.asn1.nist.NISTNamedCurves
import org.bouncycastle.crypto.AsymmetricCipherKeyPair
import org.bouncycastle.crypto.Digest
import org.bouncycastle.crypto.digests.SHA1Digest
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.engines.RSAEngine
import org.bouncycastle.crypto.generators.ECKeyPairGenerator
import org.bouncycastle.crypto.generators.RSAKeyPairGenerator
import org.bouncycastle.crypto.params.ECDomainParameters
import org.bouncycastle.crypto.params.ECKeyGenerationParameters
import org.bouncycastle.crypto.params.RSAKeyGenerationParameters
import org.bouncycastle.crypto.signers.DSADigestSigner
import org.bouncycastle.crypto.signers.ECDSASigner
import org.bouncycastle.crypto.signers.ISO9796d2Signer
import org.bouncycastle.crypto.signers.PlainDSAEncoding
import org.bouncycastle.crypto.util.SubjectPublicKeyInfoFactory
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The chip's side is played by BouncyCastle with keys made here. What is under
 * test is ours: picking the hash from the RSA trailer or from DG14, putting the
 * challenge where the chip put it, and answering false rather than throwing.
 */
class ActiveAuthenticationTest {
  private val random = SecureRandom()
  private val challenge = hex("0123456789abcdef")

  // ---- RSA, ISO/IEC 9796-2 scheme 1 -------------------------------------

  /**
   * A chip signs M1 ‖ challenge, where M1 is its own random bytes sized so that
   * only the challenge is left out of the signature block (partial recovery).
   */
  private fun rsaSign(keys: AsymmetricCipherKeyPair, digest: Digest, implicit: Boolean, signed: ByteArray): ByteArray {
    val signer = ISO9796d2Signer(RSAEngine(), digest, implicit)
    signer.init(true, keys.private)
    val modulusBytes = 128 // 1024-bit keys below
    val trailer = if (implicit) 1 else 2
    val m1 = ByteArray(modulusBytes - digest.digestSize - trailer - 1).also(random::nextBytes)
    signer.update(m1, 0, m1.size)
    signer.update(signed, 0, signed.size)
    return signer.generateSignature()
  }

  private fun rsaKeys(): AsymmetricCipherKeyPair =
    RSAKeyPairGenerator().run {
      init(RSAKeyGenerationParameters(BigInteger.valueOf(65537), random, 1024, 80))
      generateKeyPair()
    }

  @Test
  fun `RSA with the implicit SHA-1 trailer verifies`() {
    val keys = rsaKeys()
    val signature = rsaSign(keys, SHA1Digest(), implicit = true, signed = challenge)
    assertTrue(ActiveAuthentication.verify(spki(keys), null, challenge, signature))
  }

  @Test
  fun `RSA with an explicit SHA-256 trailer verifies`() {
    val keys = rsaKeys()
    val signature = rsaSign(keys, SHA256Digest(), implicit = false, signed = challenge)
    assertTrue(ActiveAuthentication.verify(spki(keys), null, challenge, signature))
  }

  @Test
  fun `RSA signed over another challenge does not verify`() {
    val keys = rsaKeys()
    val signature = rsaSign(keys, SHA256Digest(), implicit = false, signed = hex("fedcba9876543210"))
    assertFalse(ActiveAuthentication.verify(spki(keys), null, challenge, signature))
  }

  @Test
  fun `RSA signature from another key does not verify`() {
    val signature = rsaSign(rsaKeys(), SHA1Digest(), implicit = true, signed = challenge)
    assertFalse(ActiveAuthentication.verify(spki(rsaKeys()), null, challenge, signature))
  }

  @Test
  fun `a corrupted RSA signature is false, not an exception`() {
    val keys = rsaKeys()
    val signature = rsaSign(keys, SHA1Digest(), implicit = true, signed = challenge)
    signature[signature.size / 2] = (signature[signature.size / 2].toInt() xor 0x01).toByte()
    assertFalse(ActiveAuthentication.verify(spki(keys), null, challenge, signature))
  }

  // ---- ECDSA, plain signature format (BSI TR-03111) ---------------------

  private fun ecKeys(): AsymmetricCipherKeyPair {
    val curve = NISTNamedCurves.getByName("P-256")
    return ECKeyPairGenerator().run {
      init(ECKeyGenerationParameters(ECDomainParameters(curve.curve, curve.g, curve.n, curve.h), random))
      generateKeyPair()
    }
  }

  private fun ecSign(keys: AsymmetricCipherKeyPair, digest: Digest, signed: ByteArray): ByteArray {
    val signer = DSADigestSigner(ECDSASigner(), digest, PlainDSAEncoding.INSTANCE)
    signer.init(true, keys.private)
    signer.update(signed, 0, signed.size)
    return signer.generateSignature()
  }

  @Test
  fun `ECDSA verifies with the hash DG14 names, BSI plain OID`() {
    val keys = ecKeys()
    val signature = ecSign(keys, SHA256Digest(), challenge)
    assertTrue(ActiveAuthentication.verify(spki(keys), ECDSA_PLAIN_SHA256, challenge, signature))
  }

  @Test
  fun `an X9-62 OID is not what ActiveAuthenticationInfo carries, and iOS does not know it`() {
    val keys = ecKeys()
    val signature = ecSign(keys, SHA256Digest(), challenge)
    assertFalse(ActiveAuthentication.verify(spki(keys), ECDSA_WITH_SHA256, challenge, signature))
  }

  @Test
  fun `ECDSA signed with another hash than DG14 names does not verify`() {
    val keys = ecKeys()
    val signature = ecSign(keys, SHA1Digest(), challenge)
    assertFalse(ActiveAuthentication.verify(spki(keys), ECDSA_PLAIN_SHA256, challenge, signature))
  }

  @Test
  fun `ECDSA over another challenge does not verify`() {
    val keys = ecKeys()
    val signature = ecSign(keys, SHA256Digest(), hex("fedcba9876543210"))
    assertFalse(ActiveAuthentication.verify(spki(keys), ECDSA_PLAIN_SHA256, challenge, signature))
  }

  @Test
  fun `ECDSA without a hash from DG14 is not guessed`() {
    val keys = ecKeys()
    val signature = ecSign(keys, SHA256Digest(), challenge)
    assertFalse(ActiveAuthentication.verify(spki(keys), null, challenge, signature))
  }

  @Test
  fun `ECDSA with an OID we do not know is not guessed`() {
    val keys = ecKeys()
    val signature = ecSign(keys, SHA256Digest(), challenge)
    assertFalse(ActiveAuthentication.verify(spki(keys), "1.2.3.4", challenge, signature))
  }

  // ---- keys -------------------------------------------------------------

  @Test
  fun `a key that does not parse is false, not an exception`() {
    assertFalse(ActiveAuthentication.verify(byteArrayOf(0x30, 0x03, 0x01, 0x02, 0x03), null, challenge, ByteArray(128)))
  }

  private fun spki(keys: AsymmetricCipherKeyPair): ByteArray =
    SubjectPublicKeyInfoFactory.createSubjectPublicKeyInfo(keys.public).encoded

  private fun hex(s: String): ByteArray = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

  private companion object {
    const val ECDSA_PLAIN_SHA256 = "0.4.0.127.0.7.1.1.4.1.3"
    const val ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2"
  }
}
