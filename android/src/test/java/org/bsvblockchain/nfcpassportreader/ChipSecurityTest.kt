package org.bsvblockchain.nfcpassportreader

import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import org.jmrtd.lds.ActiveAuthenticationInfo
import org.jmrtd.lds.ChipAuthenticationInfo
import org.jmrtd.lds.ChipAuthenticationPublicKeyInfo
import org.jmrtd.lds.SecurityInfo
import org.jmrtd.lds.icao.DG14File
import org.jmrtd.lds.icao.DG15File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChipSecurityTest {
  private val ecKeys = KeyPairGenerator.getInstance("EC").run {
    initialize(ECGenParameterSpec("secp256r1"))
    generateKeyPair()
  }

  private fun dg14(vararg infos: SecurityInfo): ByteArray = DG14File(infos.toList()).encoded

  @Test
  fun `reads the AA signature algorithm DG14 names`() {
    val bytes = dg14(ActiveAuthenticationInfo(ECDSA_PLAIN_SHA256))
    assertEquals(ECDSA_PLAIN_SHA256, ChipSecurity.aaSignatureOid(bytes))
  }

  @Test
  fun `no ActiveAuthenticationInfo means no AA hash`() {
    val bytes = dg14(ChipAuthenticationPublicKeyInfo(ecKeys.public, BigInteger.ONE))
    assertNull(ChipSecurity.aaSignatureOid(bytes))
  }

  @Test
  fun `a DG14 that does not parse means no AA hash and no CA keys`() {
    val garbage = byteArrayOf(0x6E, 0x02, 0x01, 0x02)
    assertNull(ChipSecurity.aaSignatureOid(garbage))
    assertTrue(ChipSecurity.chipAuthenticationKeys(garbage).isEmpty())
  }

  @Test
  fun `a CA key takes its protocol from the ChipAuthenticationInfo with the same key id`() {
    val bytes = dg14(
      ChipAuthenticationPublicKeyInfo(ecKeys.public, BigInteger.TWO),
      ChipAuthenticationInfo(SecurityInfo.ID_CA_ECDH_AES_CBC_CMAC_128, 1, BigInteger.ONE),
      ChipAuthenticationInfo(SecurityInfo.ID_CA_ECDH_AES_CBC_CMAC_256, 1, BigInteger.TWO),
    )
    val key = ChipSecurity.chipAuthenticationKeys(bytes).single()
    assertEquals(BigInteger.TWO, key.keyId)
    assertEquals(SecurityInfo.ID_CA_ECDH_AES_CBC_CMAC_256, key.protocolOid)
    assertEquals(SecurityInfo.ID_PK_ECDH, key.publicKeyOid)
  }

  @Test
  fun `a CA key without a ChipAuthenticationInfo falls back to 3DES, as ICAO 9303-11 allows`() {
    val bytes = dg14(ChipAuthenticationPublicKeyInfo(ecKeys.public))
    assertEquals(SecurityInfo.ID_CA_ECDH_3DES_CBC_CBC, ChipSecurity.chipAuthenticationKeys(bytes).single().protocolOid)
  }

  @Test
  fun `the DG15 key checks a chip signature, end to end`() {
    val dg15 = DG15File(ecKeys.public).encoded
    val challenge = ByteArray(8) { it.toByte() }
    val der = Signature.getInstance("SHA256withECDSA").run {
      initSign(ecKeys.private)
      update(challenge)
      sign()
    }
    val signature = derToPlain(der, 32)

    val spki = ChipSecurity.aaPublicKeyInfo(dg15)!!
    assertTrue(ActiveAuthentication.verify(spki, ECDSA_PLAIN_SHA256, challenge, signature))
  }

  @Test
  fun `a DG15 that does not parse has no key`() {
    assertNull(ChipSecurity.aaPublicKeyInfo(byteArrayOf(0x6F, 0x01, 0x00)))
  }

  /** The chip answers r ‖ s; the JCA signs DER. */
  private fun derToPlain(der: ByteArray, size: Int): ByteArray {
    val seq = org.bouncycastle.asn1.ASN1Sequence.getInstance(der)
    fun part(i: Int): ByteArray {
      val v = (seq.getObjectAt(i) as org.bouncycastle.asn1.ASN1Integer).positiveValue.toByteArray()
      val trimmed = if (v.size > size) v.copyOfRange(v.size - size, v.size) else v
      return ByteArray(size - trimmed.size) + trimmed
    }
    return part(0) + part(1)
  }

  private companion object {
    const val ECDSA_PLAIN_SHA256 = "0.4.0.127.0.7.1.1.4.1.3"
  }
}
