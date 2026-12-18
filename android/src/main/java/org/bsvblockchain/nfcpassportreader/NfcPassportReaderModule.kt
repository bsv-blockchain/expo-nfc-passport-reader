package org.bsvblockchain.nfcpassportreader

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.IsoDep
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.util.Timer
import java.util.TimerTask
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** Pre-normalised BAC material, derived and validated in JavaScript. */
class ReadPassportOptions : Record {
  @Field var documentNo: String = ""
  @Field var birthDate: String = ""
  @Field var expiryDate: String = ""
  @Field var mrzKey: String = ""
  @Field var includeImages: Boolean = false
  @Field var timeoutMs: Int = 60000
  @Field var masterListPath: String? = null
  @Field var maxReadAmount: Int? = null
  @Field var useExtendedMode: Boolean = false
  /** 16 lower-case hex characters, checked in JavaScript. */
  @Field var activeAuthChallenge: String? = null
}

class AuthenticateChipOptions : Record {
  @Field var documentNo: String = ""
  @Field var birthDate: String = ""
  @Field var expiryDate: String = ""
  @Field var mrzKey: String = ""
  /** 16 lower-case hex characters, checked in JavaScript. */
  @Field var challenge: String = ""
  @Field var timeoutMs: Int = 60000
  @Field var maxReadAmount: Int? = null
  @Field var useExtendedMode: Boolean = false
}

class NfcPassportReaderModule : Module() {

  /**
   * Module-owned scope. The predecessor launched reads on a bare
   * `CoroutineScope(Dispatchers.IO)` that nothing could cancel, so
   * `stopReading()` did not actually stop an in-flight read and reads outlived
   * the module.
   */
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  /** The single read a caller may have outstanding, if any. */
  private var pendingRead: PendingRead? = null
  private var readJob: Job? = null

  private var nfcStateReceiver: BroadcastReceiver? = null
  private var foregroundDispatchEnabled = false

  private val context: Context
    get() = appContext.reactContext ?: throw ReadFailedException("No Android context available")

  private val adapter: NfcAdapter?
    get() = NfcAdapter.getDefaultAdapter(context)

  override fun definition() = ModuleDefinition {
    Name("NfcPassportReader")

    Events("onTagDiscovered", "onNfcStateChanged")

    OnCreate { registerNfcStateReceiver() }

    // Receiver and scope are both torn down here. The predecessor registered its
    // receiver in init and never unregistered it, leaking one per reload.
    OnDestroy {
      unregisterNfcStateReceiver()
      disableForegroundDispatch()
      scope.cancel()
    }

    OnActivityEntersForeground { if (pendingRead != null) enableForegroundDispatch() }

    OnActivityEntersBackground { disableForegroundDispatch() }

    OnNewIntent { intent -> handleIntent(intent) }

    AsyncFunction("readPassport") { options: ReadPassportOptions, promise: Promise ->
      startRead(options, promise)
    }

    AsyncFunction("authenticateChip") { options: AuthenticateChipOptions, promise: Promise ->
      startAuthentication(options, promise)
    }

    Function("stopReading") { cancelPendingRead(UserCanceledException()) }

    AsyncFunction("isNfcSupported") {
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_NFC)
    }

    AsyncFunction("isNfcEnabled") { adapter?.isEnabled == true }

    AsyncFunction("openNfcSettings") {
      val intent =
        Intent(Settings.ACTION_NFC_SETTINGS).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
      if (intent.resolveActivity(context.packageManager) != null) {
        context.startActivity(intent)
        true
      } else {
        false
      }
    }

    AsyncFunction("verifyMasterList") { path: String ->
      val (certificateCount, signed) = MasterList.verify(context, path)
      mapOf("certificateCount" to certificateCount, "signed" to signed)
    }
  }

  // ---- Read lifecycle ------------------------------------------------------

  private fun startRead(options: ReadPassportOptions, promise: Promise) {
    if (!readyForSession(promise)) return

    // Fail fast if the master list is unusable, rather than after the user has
    // held a document against the phone for ten seconds.
    val trustAnchors =
      try {
        MasterList.trustAnchors(context, options.masterListPath)
      } catch (e: CodedException) {
        promise.reject(e)
        return
      }

    val credentials = BacCredentials(options.documentNo, options.birthDate, options.expiryDate)
    val challenge = options.activeAuthChallenge?.let(::hexBytes)
    beginSession(promise, options.timeoutMs) { isoDep ->
      PassportReader(FaceImageDecoder(context))
        .read(
          isoDep = isoDep,
          credentials = credentials,
          includeImages = options.includeImages,
          trustAnchors = trustAnchors,
          maxReadAmount = options.maxReadAmount,
          useExtendedMode = options.useExtendedMode,
          activeAuthChallenge = challenge,
        )
        .toNativeMap()
    }
  }

  private fun startAuthentication(options: AuthenticateChipOptions, promise: Promise) {
    if (!readyForSession(promise)) return

    val credentials = BacCredentials(options.documentNo, options.birthDate, options.expiryDate)
    val challenge = hexBytes(options.challenge)
    beginSession(promise, options.timeoutMs) { isoDep ->
      PassportReader(FaceImageDecoder(context))
        .authenticate(
          isoDep = isoDep,
          credentials = credentials,
          challenge = challenge,
          maxReadAmount = options.maxReadAmount,
          useExtendedMode = options.useExtendedMode,
        )
        .toNativeMap()
    }
  }

  /** Rejects [promise] and returns false if a session cannot start now. */
  private fun readyForSession(promise: Promise): Boolean {
    val nfcAdapter = adapter
    if (nfcAdapter == null) {
      promise.reject(NfcUnsupportedException())
      return false
    }
    if (!nfcAdapter.isEnabled) {
      promise.reject(NfcDisabledException())
      return false
    }

    // JavaScript serialises reads, but a second caller reaching native anyway
    // must not silently orphan the first promise — which is what overwriting it
    // did in the predecessor, leaving the first caller awaiting forever.
    if (pendingRead != null) {
      promise.reject(BusyException())
      return false
    }
    return true
  }

  /** Waits for a tag, then runs [perform] on it off the main thread. */
  private fun beginSession(promise: Promise, timeoutMs: Int, perform: (IsoDep) -> Map<String, Any?>) {
    val read = PendingRead(promise, perform)
    pendingRead = read

    // Nothing happens until the OS delivers a tag, so bound the wait. The
    // predecessor had no timeout: if no document was ever presented, the JS
    // promise never settled.
    if (timeoutMs > 0) {
      read.scheduleTimeout(timeoutMs) { cancelPendingRead(ReadTimeoutException()) }
    }

    enableForegroundDispatch()
  }

  private fun handleIntent(intent: Intent?) {
    if (intent == null) return
    val read = pendingRead ?: return
    // Ignore repeat deliveries for a read already being processed.
    if (!read.claim()) return

    sendEvent("onTagDiscovered", emptyMap<String, Any>())

    val tag =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(NfcAdapter.EXTRA_TAG, Tag::class.java)
      } else {
        @Suppress("DEPRECATION") intent.getParcelableExtra<Tag>(NfcAdapter.EXTRA_TAG)
      }

    val isoDep = tag?.let { IsoDep.get(it) }
    if (isoDep == null) {
      // Not a contactless smartcard. Let the caller keep waiting for a document
      // that is, rather than failing the read on a stray transit card.
      read.release()
      return
    }

    readJob =
      scope.launch {
        try {
          val data = read.perform(isoDep)
          finishPendingRead(read) { it.resolve(data) }
        } catch (e: CodedException) {
          finishPendingRead(read) { it.reject(e) }
        } catch (e: Exception) {
          finishPendingRead(read) { it.reject(ReadFailedException(e.message ?: e.toString(), e)) }
        }
      }
  }

  /** Settles [read] exactly once and clears all read state. */
  private fun finishPendingRead(read: PendingRead, settle: (Promise) -> Unit) {
    if (!read.settle()) return
    if (pendingRead === read) {
      pendingRead = null
    }
    read.cancelTimeout()
    disableForegroundDispatch()
    settle(read.promise)
  }

  private fun cancelPendingRead(reason: CodedException) {
    val read = pendingRead ?: return
    readJob?.cancel()
    readJob = null
    finishPendingRead(read) { it.reject(reason) }
  }

  // ---- Foreground dispatch -------------------------------------------------

  private fun enableForegroundDispatch() {
    if (foregroundDispatchEnabled) return
    val activity = appContext.currentActivity ?: return
    val nfcAdapter = adapter ?: return
    if (!nfcAdapter.isEnabled) return

    val intent =
      Intent(activity, activity.javaClass).apply { addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP) }
    val flags =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        // Mutable: the system writes the discovered tag into this intent.
        PendingIntent.FLAG_MUTABLE
      } else {
        PendingIntent.FLAG_UPDATE_CURRENT
      }

    try {
      activity.runOnUiThread {
        nfcAdapter.enableForegroundDispatch(
          activity,
          PendingIntent.getActivity(activity, 0, intent, flags),
          null,
          arrayOf(arrayOf(IsoDep::class.java.name)),
        )
      }
      foregroundDispatchEnabled = true
    } catch (e: Exception) {
      // Throws when the activity is not resumed; the foreground hook re-enables
      // it once it is.
      foregroundDispatchEnabled = false
    }
  }

  private fun disableForegroundDispatch() {
    if (!foregroundDispatchEnabled) return
    foregroundDispatchEnabled = false
    val activity = appContext.currentActivity ?: return
    try {
      activity.runOnUiThread { adapter?.disableForegroundDispatch(activity) }
    } catch (e: Exception) {
      // Already torn down.
    }
  }

  // ---- NFC adapter state ---------------------------------------------------

  private fun registerNfcStateReceiver() {
    if (nfcStateReceiver != null) return

    val receiver =
      object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
          if (intent?.action != NfcAdapter.ACTION_ADAPTER_STATE_CHANGED) return
          when (intent.getIntExtra(NfcAdapter.EXTRA_ADAPTER_STATE, NfcAdapter.STATE_OFF)) {
            NfcAdapter.STATE_ON -> {
              sendEvent("onNfcStateChanged", mapOf("state" to "on"))
              if (pendingRead != null) enableForegroundDispatch()
            }
            NfcAdapter.STATE_OFF -> {
              sendEvent("onNfcStateChanged", mapOf("state" to "off"))
              // A read cannot complete with the adapter off; say so rather than
              // leaving the caller waiting.
              cancelPendingRead(NfcDisabledException())
            }
          }
        }
      }

    try {
      context.registerReceiver(receiver, IntentFilter(NfcAdapter.ACTION_ADAPTER_STATE_CHANGED))
      nfcStateReceiver = receiver
    } catch (e: Exception) {
      nfcStateReceiver = null
    }
  }

  private fun unregisterNfcStateReceiver() {
    val receiver = nfcStateReceiver ?: return
    nfcStateReceiver = null
    try {
      context.unregisterReceiver(receiver)
    } catch (e: Exception) {
      // Already unregistered.
    }
  }
}

/** State for one outstanding read or authentication. */
private class PendingRead(
  val promise: Promise,
  /** What to do with the tag once one arrives. */
  val perform: (IsoDep) -> Map<String, Any?>,
) {
  private val claimed = AtomicBoolean(false)
  private val settled = AtomicBoolean(false)
  private var timeout: Timer? = null

  /** Takes ownership of tag processing; false if another delivery already has. */
  fun claim(): Boolean = claimed.compareAndSet(false, true)

  /** Releases the claim so a later tag can be processed. */
  fun release() {
    claimed.set(false)
  }

  /** Marks the promise settled; false if it already was. */
  fun settle(): Boolean = settled.compareAndSet(false, true)

  fun scheduleTimeout(milliseconds: Int, onTimeout: () -> Unit) {
    timeout =
      Timer("nfc-passport-read-timeout", true).apply {
        schedule(
          object : TimerTask() {
            override fun run() = onTimeout()
          },
          milliseconds.toLong(),
        )
      }
  }

  fun cancelTimeout() {
    timeout?.cancel()
    timeout = null
  }
}

private fun PassportData.toNativeMap(): Map<String, Any?> = buildMap {
  // Dates stay as the chip's yyMMdd; JavaScript expands the century.
  put("birthDate", birthDate)
  put("expiryDate", expiryDate)
  put("documentNo", documentNo)
  put("firstName", firstName)
  put("lastName", lastName)
  put("gender", gender)
  put("nationality", nationality)
  put("mrz", mrz)
  placeOfBirth?.let { put("placeOfBirth", it) }
  identityNo?.let { put("identityNo", it) }
  originalFacePhoto?.let { put("originalFacePhoto", it) }
  put("verification", verification.toNativeMap())
  putAll(evidence.toNativeMap())
}

private fun ChipAuthenticationData.toNativeMap(): Map<String, Any?> = buildMap {
  put("sod", sod)
  putAll(evidence.toNativeMap())
}

private fun ChipEvidence.toNativeMap(): Map<String, Any?> = buildMap {
  put("accessControl", accessControl)
  put("chipAuthentication", chipAuthentication)
  put("dataGroups", dataGroups)
  activeAuthentication?.let {
    put(
      "activeAuthentication",
      mapOf("challenge" to it.challenge, "signature" to it.signature, "verified" to it.verified),
    )
  }
}

/** JavaScript has already checked the shape: 16 hex characters. */
private fun hexBytes(hex: String): ByteArray =
  ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

private fun VerificationResult.toNativeMap(): Map<String, Any?> = buildMap {
  put("passportCorrectlySigned", passportCorrectlySigned)
  put("documentSigningCertificateVerified", documentSigningCertificateVerified)
  put("passportDataNotTampered", passportDataNotTampered)
  put("errors", errors)
  securityObject?.let { put("securityObject", it.toNativeMap()) }
}

private fun SecurityObject.toNativeMap(): Map<String, Any?> = buildMap {
  put("sod", sod)
  put("hashAlgorithm", hashAlgorithm)
  put(
    "dataGroupHashes",
    dataGroupHashes.map {
      mapOf(
        "dataGroup" to it.dataGroup,
        "sodHash" to it.sodHash,
        "computedHash" to it.computedHash,
        "match" to it.match,
      )
    },
  )
  documentSignerCertificate?.let { put("documentSignerCertificate", it.toNativeMap()) }
  countrySigningCertificate?.let { put("countrySigningCertificate", it.toNativeMap()) }
}

private fun CertificateInfo.toNativeMap(): Map<String, Any?> =
  mapOf(
    "subject" to subject,
    "issuer" to issuer,
    "serialNumber" to serialNumber,
    "notBefore" to notBefore,
    "notAfter" to notAfter,
    "signatureAlgorithm" to signatureAlgorithm,
    "pem" to pem,
  )
