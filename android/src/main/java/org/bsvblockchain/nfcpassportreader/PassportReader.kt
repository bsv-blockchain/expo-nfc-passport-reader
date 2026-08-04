package org.bsvblockchain.nfcpassportreader

import android.nfc.tech.IsoDep
import expo.modules.kotlin.exception.CodedException
import java.io.ByteArrayInputStream
import java.security.cert.TrustAnchor
import net.sf.scuba.smartcards.CardService
import net.sf.scuba.smartcards.CardServiceException
import org.jmrtd.BACKey
import org.jmrtd.PassportService
import org.jmrtd.lds.CardAccessFile
import org.jmrtd.lds.PACEInfo
import org.jmrtd.lds.icao.DG11File
import org.jmrtd.lds.icao.DG1File
import org.jmrtd.lds.icao.DG2File

/** Pre-normalised BAC material, derived and validated in JavaScript. */
data class BacCredentials(
  val documentNo: String,
  /** `yyMMdd`. */
  val birthDate: String,
  /** `yyMMdd`. */
  val expiryDate: String,
)

/** Parsed document data. Dates stay in the chip's `yyMMdd` form. */
data class PassportData(
  val birthDate: String,
  val expiryDate: String,
  val documentNo: String,
  val firstName: String,
  val lastName: String,
  val gender: String,
  val nationality: String,
  val mrz: String,
  val placeOfBirth: String?,
  val identityNo: String?,
  /** Base64 JPEG, when images were requested and DG2 was readable. */
  val originalFacePhoto: String?,
  val verification: VerificationResult,
)

/**
 * Reads an eMRTD over ISO-DEP using jmrtd, then verifies it.
 *
 * Notable differences from the predecessor library, all of which were defects:
 *  - secure-messaging MACs are checked (see [openPassportService]),
 *  - PACE parameters are read from EF.CARD_ACCESS, not EF.CARD_SECURITY,
 *  - DG11 is optional, as ICAO 9303 specifies,
 *  - the SOD is read so Passive Authentication can actually run.
 */
class PassportReader(private val faceImageDecoder: FaceImageDecoder) {

  fun read(
    isoDep: IsoDep,
    credentials: BacCredentials,
    includeImages: Boolean,
    trustAnchors: Set<TrustAnchor>,
    /** Bytes per read command; null uses jmrtd's default block size. */
    maxReadAmount: Int? = null,
    useExtendedMode: Boolean = false,
  ): PassportData {
    // A passport read is many APDUs; the platform default is low enough that a
    // steadily-held document still reports "tag was lost".
    isoDep.timeout = ISO_DEP_TIMEOUT_MS

    try {
      val cardService = CardService.getInstance(isoDep)
      cardService.open()

      val service = openPassportService(cardService, maxReadAmount, useExtendedMode)
      service.open()

      val bacKey = BACKey(credentials.documentNo, credentials.birthDate, credentials.expiryDate)
      val usedPace = tryPace(service, bacKey)
      service.sendSelectApplet(usedPace)
      if (!usedPace) {
        establishBac(service, bacKey)
      }

      // DG1 and the SOD are mandatory: DG1 carries the MRZ, the SOD carries the
      // signed hashes without which nothing can be verified.
      val dg1Bytes = service.readFile(PassportService.EF_DG1)
      val sodBytes = service.readFile(PassportService.EF_SOD)

      // DG11 is optional per ICAO 9303 and absent on many documents. Requiring
      // it is what made the predecessor library fail on most non-Turkish
      // passports, so a missing DG11 is simply less detail, not a failure.
      val dg11Bytes = service.readFileOrNull(PassportService.EF_DG11)
      val dg2Bytes =
        if (includeImages) service.readFileOrNull(PassportService.EF_DG2) else null

      return assemble(
        dg1Bytes = dg1Bytes,
        sodBytes = sodBytes,
        dg11Bytes = dg11Bytes,
        dg2Bytes = dg2Bytes,
        trustAnchors = trustAnchors,
      )
    } catch (e: CodedExceptionMarker) {
      throw e.wrapped
    } catch (e: CardServiceException) {
      throw mapCardServiceException(e)
    } catch (e: java.io.IOException) {
      throw TagLostException(e)
    }
  }

  /**
   * `shouldCheckMAC = true` is the important argument here.
   *
   * jmrtd's constructor is `(service, maxTranceiveLength, maxBlockSize,
   * isSFIEnabled, shouldCheckMAC)`. The predecessor passed `false` for the last
   * one — with a comment claiming it was the SFI flag — which disabled MAC
   * verification on every response APDU over the BAC/PACE channel and removed
   * the integrity guarantee the secure channel exists to provide.
   *
   * SFI stays off: not every chip implements short file identifiers, and
   * selecting by full file ID works everywhere.
   */
  private fun openPassportService(
    cardService: CardService,
    maxReadAmount: Int?,
    useExtendedMode: Boolean,
  ): PassportService =
    PassportService(
      cardService,
      if (useExtendedMode) PassportService.EXTENDED_MAX_TRANCEIVE_LENGTH
      else PassportService.NORMAL_MAX_TRANCEIVE_LENGTH,
      // Block size is the read-chunk equivalent of the iOS data-amount override:
      // some chips stall partway through a large data group at the default.
      maxReadAmount?.takeIf { it > 0 } ?: PassportService.DEFAULT_MAX_BLOCKSIZE,
      /* isSFIEnabled = */ false,
      /* shouldCheckMAC = */ true,
    )

  /**
   * Attempts PACE, returning whether it succeeded.
   *
   * PACE parameters live in **EF.CARD_ACCESS**, which is freely readable. The
   * predecessor read EF.CARD_SECURITY, which is access-controlled and normally
   * unreadable before authentication — so its PACE attempt always threw, was
   * swallowed, and every read silently fell back to BAC.
   */
  private fun tryPace(service: PassportService, bacKey: BACKey): Boolean {
    val paceInfos =
      try {
        CardAccessFile(service.getInputStream(PassportService.EF_CARD_ACCESS))
          .securityInfos
          .filterIsInstance<PACEInfo>()
      } catch (e: Exception) {
        // Not every document supports PACE. BAC is the documented fallback.
        return false
      }

    for (paceInfo in paceInfos) {
      try {
        service.doPACE(
          bacKey,
          paceInfo.objectIdentifier,
          PACEInfo.toParameterSpec(paceInfo.parameterId),
          null,
        )
        // Stop at the first success. Continuing would re-run PACE over a
        // channel that is already established.
        return true
      } catch (e: Exception) {
        // Try the next parameter set before giving up on PACE entirely.
        continue
      }
    }
    return false
  }

  /**
   * Establishes BAC, unless the chip serves EF.COM without it.
   *
   * A chip that rejects the derived key reports it as a specific status word,
   * which becomes `INVALID_MRZ_KEY` rather than a generic failure — this is
   * nearly always mistyped MRZ input.
   */
  private fun establishBac(service: PassportService, bacKey: BACKey) {
    try {
      service.getInputStream(PassportService.EF_COM).read()
      // Readable without authentication: nothing to establish.
      return
    } catch (e: Exception) {
      // Expected for any document that enforces BAC.
    }

    try {
      service.doBAC(bacKey)
    } catch (e: CardServiceException) {
      throw CodedExceptionMarker(mapCardServiceException(e))
    } catch (e: Exception) {
      throw CodedExceptionMarker(InvalidMrzKeyException())
    }
  }

  private fun assemble(
    dg1Bytes: ByteArray,
    sodBytes: ByteArray,
    dg11Bytes: ByteArray?,
    dg2Bytes: ByteArray?,
    trustAnchors: Set<TrustAnchor>,
  ): PassportData {
    val mrzInfo = DG1File(ByteArrayInputStream(dg1Bytes)).mrzInfo

    // Names come from the MRZ, which is always present, and are upgraded from
    // DG11 when it exists — DG11 holds the full, unabbreviated name.
    var firstName = cleanMrzText(mrzInfo.secondaryIdentifier)
    var lastName = cleanMrzText(mrzInfo.primaryIdentifier)
    var placeOfBirth: String? = null
    var identityNo: String? = mrzInfo.personalNumber?.takeIf { it.isNotBlank() }

    if (dg11Bytes != null) {
      try {
        val dg11 = DG11File(ByteArrayInputStream(dg11Bytes))
        dg11.nameOfHolder?.takeIf { it.isNotBlank() }?.let { fullName ->
          lastName = cleanMrzText(fullName.substringBeforeLast("<<"))
          firstName = cleanMrzText(fullName.substringAfterLast("<<"))
        }
        dg11.placeOfBirth?.takeIf { it.isNotEmpty() }?.let {
          placeOfBirth = it.joinToString(" ").trim()
        }
        dg11.personalNumber?.takeIf { it.isNotBlank() }?.let { identityNo = it }
      } catch (e: Exception) {
        // A malformed optional group must not fail an otherwise-good read.
      }
    }

    val dataGroups = buildMap {
      put(1, dg1Bytes)
      if (dg11Bytes != null) put(11, dg11Bytes)
      if (dg2Bytes != null) put(2, dg2Bytes)
    }

    return PassportData(
      // Raw yyMMdd from the MRZ. Using the MRZ rather than DG11's full date is
      // what makes DG11 genuinely optional.
      birthDate = mrzInfo.dateOfBirth,
      expiryDate = mrzInfo.dateOfExpiry,
      documentNo = mrzInfo.documentNumber.replace("<", ""),
      firstName = firstName,
      lastName = lastName,
      gender = mrzInfo.gender?.toString() ?: "",
      nationality = mrzInfo.nationality ?: "",
      mrz = mrzInfo.toString(),
      placeOfBirth = placeOfBirth,
      identityNo = identityNo,
      originalFacePhoto = dg2Bytes?.let { decodeFacePhoto(it) },
      verification = PassiveAuthentication.verify(sodBytes, dataGroups, trustAnchors),
    )
  }

  private fun decodeFacePhoto(dg2Bytes: ByteArray): String? =
    try {
      val faceInfos = DG2File(ByteArrayInputStream(dg2Bytes)).faceInfos
      val imageInfo = faceInfos.flatMap { it.faceImageInfos }.firstOrNull()
      imageInfo?.let { faceImageDecoder.toBase64Jpeg(it) }
    } catch (e: Exception) {
      // The portrait is a convenience; failing to decode it must not fail the read.
      null
    }

  /** MRZ text uses `<` as filler and word separator. */
  private fun cleanMrzText(value: String?): String =
    value?.replace("<", " ")?.trim()?.replace(Regex("\\s+"), " ") ?: ""

  private fun mapCardServiceException(e: CardServiceException): CodedException {
    val message = e.message ?: ""
    // 6300 = authentication failed, 6982/6985 = security status not satisfied.
    val looksLikeBadKey =
      message.contains("6300") ||
        message.contains("6982") ||
        message.contains("6985") ||
        message.contains("mutual authentication", ignoreCase = true)

    val looksLikeTagLost =
      message.contains("tag was lost", ignoreCase = true) ||
        message.contains("transceive", ignoreCase = true) ||
        message.contains("connection", ignoreCase = true)

    return when {
      looksLikeBadKey -> InvalidMrzKeyException()
      looksLikeTagLost -> TagLostException(e)
      else -> ReadFailedException(message.ifBlank { e.toString() }, e)
    }
  }

  private companion object {
    const val ISO_DEP_TIMEOUT_MS = 30_000
  }
}

/** Carries an already-classified exception out through the generic catch blocks. */
internal class CodedExceptionMarker(val wrapped: CodedException) : Exception(wrapped)

/** Reads a whole EF, or returns null when the chip does not offer it. */
private fun PassportService.readFileOrNull(fileId: Short): ByteArray? =
  try {
    readFile(fileId)
  } catch (e: Exception) {
    null
  }

private fun PassportService.readFile(fileId: Short): ByteArray =
  getInputStream(fileId).readBytes()
