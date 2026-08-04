package org.bsvblockchain.nfcpassportreader

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.util.Base64
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import jj2000.j2k.decoder.Decoder
import jj2000.j2k.util.ParameterList
import org.jmrtd.lds.AbstractImageInfo
import org.jnbis.WsqDecoder

/**
 * Turns a DG2 portrait into base64 **JPEG**.
 *
 * Chips typically store the portrait as JPEG2000, occasionally as WSQ, neither
 * of which React Native's `<Image>` can render. The predecessor library
 * base64-encoded the raw chip bytes on Android while iOS returned JPEG, so the
 * same field held different formats per platform. Everything is normalised to
 * JPEG here so callers get one renderable value.
 */
class FaceImageDecoder(private val context: Context) {

  fun toBase64Jpeg(imageInfo: AbstractImageInfo): String? {
    val raw = readImageBytes(imageInfo) ?: return null
    val bitmap = decode(imageInfo.mimeType, ByteArrayInputStream(raw)) ?: return null
    return ByteArrayOutputStream()
      .use { out ->
        bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
        Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
      }
      .also { bitmap.recycle() }
  }

  private fun readImageBytes(imageInfo: AbstractImageInfo): ByteArray? =
    try {
      val length = imageInfo.imageLength
      ByteArray(length).also { DataInputStream(imageInfo.imageInputStream).readFully(it, 0, length) }
    } catch (e: Exception) {
      null
    }

  private fun decode(mimeType: String?, stream: InputStream): Bitmap? {
    val type = mimeType?.lowercase().orEmpty()
    return when {
      type.contains("jp2") || type.contains("jpeg2000") -> decodeJpeg2000(stream)
      type.contains("wsq") -> decodeWsq(stream)
      // Some chips already store plain JPEG, which the platform decodes.
      else -> BitmapFactory.decodeStream(stream)
    }
  }

  /**
   * jj2000 is a file-to-file decoder, so this stages the input and the decoded
   * PPM in the app cache and cleans both up afterwards.
   */
  private fun decodeJpeg2000(stream: InputStream): Bitmap? {
    val jp2 = File(context.cacheDir, "dg2-${System.nanoTime()}.jp2")
    val ppm = File(context.cacheDir, "${jp2.nameWithoutExtension}.ppm")
    try {
      jp2.outputStream().use { stream.copyTo(it) }

      // getAllParameters() is Java String[][]; each row is
      // [name, ..., ..., default]. Rows without a default are skipped.
      val defaults = ParameterList()
      for (entry in Decoder.getAllParameters()) {
        val name: String? = entry.getOrNull(0)
        val defaultValue: String? = entry.getOrNull(3)
        if (name != null && defaultValue != null) {
          defaults.setProperty(name, defaultValue)
        }
      }
      val parameters =
        ParameterList(defaults).apply {
          setProperty("i", jp2.absolutePath)
          setProperty("o", ppm.absolutePath)
          setProperty("rate", "3")
          setProperty("debug", "off")
        }

      Decoder(parameters).run()
      if (!ppm.isFile) return null
      return BufferedInputStream(FileInputStream(ppm)).use { readPpm(it) }
    } catch (e: Exception) {
      return null
    } finally {
      jp2.delete()
      ppm.delete()
    }
  }

  /** Minimal binary PPM (P6) reader — jj2000's only relevant output format. */
  private fun readPpm(input: InputStream): Bitmap? {
    if (input.read() != 'P'.code || input.read() != '6'.code) return null

    val width = readPpmInt(input) ?: return null
    val height = readPpmInt(input) ?: return null
    val maxValue = readPpmInt(input) ?: return null
    if (width <= 0 || height <= 0 || maxValue != 255) return null

    val pixels = IntArray(width * height)
    val triple = ByteArray(3)
    for (index in pixels.indices) {
      var read = 0
      while (read < 3) {
        val count = input.read(triple, read, 3 - read)
        if (count < 0) return null
        read += count
      }
      pixels[index] =
        Color.rgb(triple[0].toInt() and 0xFF, triple[1].toInt() and 0xFF, triple[2].toInt() and 0xFF)
    }

    return Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
  }

  /** Reads one whitespace-delimited integer, skipping PPM `#` comments. */
  private fun readPpmInt(input: InputStream): Int? {
    var value: Int? = null
    while (true) {
      val byte = input.read()
      if (byte < 0) return value
      val character = byte.toChar()
      when {
        character == '#' -> while (input.read().let { it >= 0 && it.toChar() != '\n' }) Unit
        character.isDigit() -> value = (value ?: 0) * 10 + (byte - '0'.code)
        character.isWhitespace() -> if (value != null) return value
        else -> return value
      }
    }
  }

  private fun decodeWsq(stream: InputStream): Bitmap? =
    try {
      val decoded = WsqDecoder().decode(stream)
      val gray = decoded.pixels
      val pixels =
        IntArray(gray.size) { index ->
          val level = gray[index].toInt() and 0xFF
          Color.rgb(level, level, level)
        }
      Bitmap.createBitmap(pixels, decoded.width, decoded.height, Bitmap.Config.ARGB_8888)
    } catch (e: Exception) {
      null
    }

  private companion object {
    const val JPEG_QUALITY = 90
  }
}
