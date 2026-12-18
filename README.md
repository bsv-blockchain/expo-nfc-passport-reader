# expo-nfc-passport-reader

Reads NFC-enabled passports and ID cards (eMRTDs) on device, and verifies them
on device. Returns the document's data plus an explicit verdict on whether it is
authentic.

- **iOS** — [NFCPassportReader](https://github.com/AndyQ/NFCPassportReader) over CoreNFC
- **Android** — [jmrtd](https://jmrtd.org/) over `IsoDep`
- Passive Authentication on both platforms: SOD signature, data-group hashes, CSCA chain

> **Expo Go will never work.** CoreNFC, OpenSSL and jmrtd are not in it. You need
> a [development build](https://docs.expo.dev/develop/development-builds/introduction/).
> There is no simulator or emulator support either — NFC needs real hardware.

## What this does and does not prove

The part to read before trusting a result.

`readPassport` resolving does **not** mean the document is genuine. It means the
chip answered. Authenticity lives in `result.verification`:

| Field | Means | If false |
| --- | --- | --- |
| `documentSigningCertificateVerified` | The SOD's signature checks out under the Document Signer certificate in the SOD. | The signed manifest is broken or forged. |
| `passportDataNotTampered` | Every data group **that was read** hashes to the value the SOD records. | Chip contents disagree with the signed manifest. |
| `passportCorrectlySigned` | The Document Signer certificate chains to a trusted CSCA. | The issuer could not be established. |

The one that catches a **fabricated** document is `passportCorrectlySigned` —
without it, an attacker who generates their own key pair and signs a consistent
set of data groups passes the first two checks. It needs a CSCA master list,
which **this package does not ship** (the ICAO PKD is not redistributable). See
[`scripts/build-master-list.md`](scripts/build-master-list.md). Until you supply
one, `passportCorrectlySigned` is always `false` and `verification.errors` says
why.

Two further limits worth knowing:

- `passportDataNotTampered` covers only the data groups actually read (DG1,
  DG11, DG14, DG15, plus DG2 when `includeImages` is set). It says nothing
  about the others.
- A **cloned** chip, a byte-for-byte copy of a genuine one, passes Passive
  Authentication. Active Authentication catches it on chips that have DG15: the
  chip signs a challenge with a key that cannot be copied out of it. Chips with
  only Chip Authentication (DG14) are checked too, but that result convinces
  this phone and nobody else. Chips with neither cannot be told from a clone.
  See [Proving the chip is here](#proving-the-chip-is-here).
- Nothing here connects the document to the **person presenting it**. A genuine
  passport in someone else's hands verifies perfectly. The example app
  demonstrates the missing half — an active liveness check and a face comparison
  against the DG2 portrait, on device — as a *demonstration*, not a verification
  decision: see [`example/README.md`](example/README.md#liveness-and-face-matching).
  None of it is a dependency of this library.

## Install

```sh
npx expo install expo-nfc-passport-reader
```

Add the config plugin, then rebuild. It writes the iOS `Info.plist` keys and
entitlement iOS requires before it will show the NFC sheet at all:

```json
{
  "expo": {
    "plugins": [
      ["expo-nfc-passport-reader", {
        "nfcReaderUsageDescription": "We read your passport chip to verify your identity."
      }]
    ]
  }
}
```

```sh
npx expo prebuild --clean
```

Android needs no plugin configuration — the NFC permission and `uses-feature`
come from the library's own manifest through merging.

### Plugin options

| Option | Default | Purpose |
| --- | --- | --- |
| `nfcReaderUsageDescription` | generic string | `NFCReaderUsageDescription`. Never overwrites one you set yourself. |
| `selectIdentifiers` | ICAO LDS1 AIDs | Extra ISO-7816 AIDs, for national cards with their own. Merged with the defaults. |
| `mergeDefaultSelectIdentifiers` | `true` | Set `false` to replace the defaults. Dropping `A0000002471001` stops iOS talking to passports at all. |

You also need the **Near Field Communication Tag Reading** capability on your
Apple developer App ID. The plugin writes the entitlement; only Apple grants the
capability.

## Use

```ts
import { readPassport, isNfcSupported, NfcPassportReaderErrorCode } from 'expo-nfc-passport-reader';

if (!(await isNfcSupported())) return;

try {
  const result = await readPassport({
    // Read these off the printed MRZ.
    bacKey: {
      documentNo: 'L898902C3',
      birthDate: '1974-08-12', // YYYY-MM-DD
      expiryDate: '2012-04-15', // YYYY-MM-DD
    },
    includeImages: true,
  });

  if (!result.verification.passportCorrectlySigned) {
    console.warn('Issuer not established:', result.verification.errors);
  }

  console.log(result.lastName, result.firstName, result.birthDate);
} catch (error) {
  if (error.code === NfcPassportReaderErrorCode.INVALID_MRZ_KEY) {
    // Almost always mistyped MRZ input rather than a bad document.
  }
}
```

The three `bacKey` fields must match the MRZ exactly. They are not a formality —
they derive the key that decrypts the chip.

### Result

```ts
{
  birthDate: string;          // YYYY-MM-DD
  documentNo: string;
  expiryDate: string;         // YYYY-MM-DD
  firstName: string;
  lastName: string;
  gender: string;
  nationality: string;
  mrz: string;
  placeOfBirth?: string;      // DG11, optional and often absent
  identityNo?: string;
  originalFacePhoto?: string; // base64 JPEG, only with includeImages
  verification: {
    passportCorrectlySigned: boolean;
    documentSigningCertificateVerified: boolean;
    passportDataNotTampered: boolean;
    errors: string[];
  };
  accessControl: 'PACE' | 'BAC' | 'none';
  chipAuthentication: 'passed' | 'failed' | 'notSupported' | 'notRun';
  dataGroups: { DG11?: string; DG14?: string; DG15?: string }; // raw, base64
  activeAuthentication?: {    // only when the chip has DG15
    challenge: string;        // hex, the 8 bytes the chip signed
    signature: string;        // base64
    verified: boolean;        // this phone's check; a verifier makes its own
  };
}
```

`dataGroups` returns DG11, DG14 and DG15 raw, so a server can hash them against
the SOD itself. DG11 can carry a personal number and an address; send it on only
when you mean to.

`originalFacePhoto` is always JPEG on both platforms, so it goes straight into an
`<Image source={{ uri: 'data:image/jpeg;base64,' + photo }} />`. Chips usually
store JPEG2000, which React Native cannot render; it is transcoded for you.

### Error codes

`error.code` is one of these, identically on both platforms:

| Code | Cause |
| --- | --- |
| `INVALID_BAC_KEY` | `bacKey` failed validation in JS. No NFC session was started. |
| `INVALID_MRZ_KEY` | The chip rejected the derived key. Check the MRZ values. |
| `TAG_LOST` | The document moved out of range mid-read. |
| `TIMEOUT` | No document presented, or the read overran. |
| `USER_CANCELED` | iOS sheet dismissed, or `stopReading()` on Android. |
| `NFC_DISABLED` | NFC switched off. Android only. |
| `NFC_UNSUPPORTED` | No usable NFC hardware. |
| `INVALID_CHALLENGE` | The Active Authentication challenge is not 8 bytes of hex. No NFC session was started. |
| `BUSY` | A read is already in flight. |
| `PA_FAILED` | An explicitly supplied `masterListPath` could not be read. |
| `READ_FAILED` | Anything else; read the message. |

## API

| Function | Notes |
| --- | --- |
| `readPassport(options)` | The main call. One at a time; a concurrent call rejects with `BUSY`. |
| `authenticateChip(options)` | Proof of possession: the chip signs your challenge. Reads no personal data. Shares the one session with `readPassport`. See below. |
| `stopReading()` | **Android only.** No-op on iOS — see below. |
| `verifyMasterList(path)` | Checks a CSCA master list and reports its certificate count and whether an ICAO signature was verified. Use before adopting a fetched list — see below. |
| `isNfcSupported()` | Both platforms. |
| `isNfcEnabled()` | Android reads the adapter. iOS has no NFC toggle, so it mirrors `isNfcSupported()`. |
| `openNfcSettings()` | Android opens the settings screen. Resolves `false` on iOS, which has none. |
| `addTagDiscoveredListener(cb)` | **Android only.** Returns an inert subscription on iOS, so you need no platform branch. |
| `addNfcStateChangedListener(cb)` | **Android only.** Same. |
| `parseMrz`, `findMrz` | Parse MRZ text into a validated `bacKey`. `findMrz` locates the rows inside noisy OCR output. Both verify every check digit and repair common misreads. |
| `deriveBacCredentials`, `mrzCheckDigit`, `toMrzDate`, `fromMrzDate` | MRZ helpers, exported for testing and for building your own scan flows. |

### Proving the chip is here

Active Authentication (ICAO 9303-11 §6.1) has the chip sign an 8-byte
challenge with a private key it never releases. The public key is in DG15, and
the SOD hashes DG15, so the issuing state vouches for the key. A verifier holding
the SOD and DG15 can check the signature without trusting the phone.

Who picks the challenge decides what the signature proves:

- **A verifier's nonce** proves the chip was present just now, to that verifier.
  Pass it as `activeAuthChallenge` to `readPassport`, or to `authenticateChip`.
- **No challenge** makes the chip sign a random one. That convinces this phone
  only, which is what `verified` reports.

```ts
const proof = await authenticateChip({ bacKey, challenge: nonceFromVerifier });
// proof.sod, proof.dataGroups.DG15 (and DG14 for an ECDSA key),
// proof.activeAuthentication?.signature: send these to the verifier.
```

`authenticateChip` reads EF.SOD, DG14 and DG15 only: none of the holder's
details, and quicker than a full read. It skips Chip Authentication and Passive
Authentication; the verifier does the checking. On a chip without DG15 the
result has no `activeAuthentication`, and there is nothing to prove possession
with.

An ECDSA key needs its hash named in DG14 (`ActiveAuthenticationInfo`). When
DG14 does not name one, `verified` is false: nothing here guesses a hash.

AA proves the chip is present, not who is holding it.

### Keeping the master list current

A CSCA that appears after your release is a CSCA your app cannot verify: documents
issued under it fail with the issuer not established, and nothing about that
improves on its own. So the list has two halves.

**A snapshot bundled at build time** is the default and the fallback. It works
offline, out of the box, and the app signature covers it — no signature check is
needed or possible on a file you compiled in.

**A signed list fetched at runtime** closes the gap without a release. Download the
ICAO `.ml`, check it, and only then use it:

```ts
const info = await verifyMasterList(path);
if (!info.signed) throw new Error('unsigned list from a network — refuse it');

const passport = await readPassport({ bacKey, masterListPath: path });
```

**Verification, not the transport, is what makes this safe.** The `.ml` is CMS-signed
by ICAO and checked against an anchor compiled into this library, on both platforms.
The host serving the file is therefore not trusted: it can withhold an update or
serve a stale one, but it cannot forge a list. That is why `signed` exists and why
you should require it — a PEM bundle proves nothing about its origin, so accepting
one from a network hands the choice of trusted CSCAs to whoever answered the request.

Verify *before* adopting rather than during a read. A read that fails on a bad
download has already passed over the bundled list; checking first means a failure
costs nothing.

Two things this does not decide for you:

- **Whether you may host the list at all.** ICAO PKD terms restrict
  redistribution — the same reason no list ships here. That is a licensing question,
  and it needs answering before you point a client at a URL.
- **How often to refresh.** ICAO publishes irregularly. Fetching on launch is
  wasteful; fetching never defeats the purpose.

The example app implements the whole flow in `example/masterList.ts`, with the
endpoint left unset.

## Troubleshooting

### A read fails partway through, usually around 80%

Symptom: `TAG_LOST`, with a message about the session ending, consistently at
roughly the same point in a read that is slower than usual on other documents.

Cause: DG2 (the portrait) is the largest data group — 20–30KB is normal — and it
is fetched in chunks. Too small a chunk means hundreds of secure-messaged round
trips, and on a slow chip the NFC session can be invalidated before the group
finishes. It fails in the largest group, at a similar point each time.

This is why `maxReadAmount` defaults to 256 rather than the 160 the underlying
iOS reader prefers: ~100 exchanges instead of ~160 for the same photo.
Chips that cannot handle 256 answer with a length error, and the reader drops to
160 and retries by itself, so the larger default costs nothing in compatibility.

If you still hit it on a specific document, in order:

1. Confirm size is the variable — read with `includeImages: false`. If DG1, DG11
   and the SOD complete fine, it is the portrait.
2. Keep the document still. A slow read has less margin for RF interruption.
3. Only then try `maxReadAmount: 160`, which is slower but occasionally suits a
   chip that misbehaves at 256 without reporting a length error.

`useExtendedMode` will **not** help here — it only affects Active Authentication.

### `passportCorrectlySigned` is false on a document you know is genuine

Either no CSCA master list is bundled (the default — see
[`scripts/build-master-list.md`](scripts/build-master-list.md)), or the list
predates the issuer rotating its CSCA. Check `verification.errors` for which.
`passportDataNotTampered` and `documentSigningCertificateVerified` remain
meaningful without a list.

### Platform differences that are real, not oversights

- **`stopReading()` does nothing on iOS.** The system NFC sheet owns
  cancellation and has its own Cancel button (which yields `USER_CANCELED`).
  `NFCPassportReader` keeps its `NFCTagReaderSession` private, so there is no way
  to invalidate it from outside. Abandoning the Swift task instead would settle
  your promise while leaving the sheet on screen — worse than a no-op.
- **`timeoutMs` is Android-only**, for the same reason. iOS applies its own
  session timeout, surfacing through the same `TIMEOUT` code.
- **Tag-discovery and NFC-state events are Android-only.** iOS's sheet gives no
  discovery callback, and NFC cannot be toggled.

## Design notes

**All MRZ logic lives in TypeScript.** Check-digit derivation, date validation
and two-digit-year expansion happen once, in `src/mrz.ts`; the native layers
receive already-normalised values. Keeping two native implementations in step is
how the library this replaces ended up with divergent document-number padding,
lenient date parsing that silently produced wrong keys, and a portrait field that
held a different format on each platform.

**Reads are serialised in JS.** Both platforms hold a single NFC session, so
overlapping reads corrupt each other. Guarding once in JS means neither native
side has to defend against it.

**DG11 is optional**, as ICAO 9303 specifies. Names come from the MRZ in DG1 and
are upgraded from DG11 when it is present.

## Licensing

MIT. The Android dependencies (jmrtd, scuba) are **LGPL** — see
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md), which carries a sign-off to
obtain before publishing the package or shipping an app built from it. Reading or
building this repository is unaffected: neither jar is in the tree.

## Contributing

```sh
npm test         # MRZ logic, JS API, config plugin
npm run lint
npm run build
```

CI runs exactly those three plus a typecheck of the example, and the Android
JVM unit tests (below), on push to `main` and on every pull request. It does
**not** build an app: no CI runner has NFC, so the things most likely to break —
chip reads, PACE fallback, Chip and Active Authentication, Passive
Authentication against a real document — can only be verified on a phone with a
passport in hand. Treat a green tick as "the logic is intact",
not "it works".

### Building the native side

```sh
cd example
npx expo prebuild --clean

# iOS
cd ios && pod install && cd ..
npx expo run:ios --device

# Android — needs JDK 17 or 21, the Android SDK, and the NDK.
# Note: JDK 25 fails expo-modules-core's CMake step with
# "A restricted method in java.lang.System has been called".
npx expo run:android --device
```

To compile just this module's Kotlin without the NDK:

```sh
cd example/android && ./gradlew :expo-nfc-passport-reader:compileDebugKotlin
```

The Active Authentication check and the DG14/DG15 parsing have JVM unit tests,
with keys generated in the test standing in for a chip:

```sh
cd example/android && ./gradlew :expo-nfc-passport-reader:testDebugUnitTest
```

### Testing a change for real

Native changes need a physical device — there is no NFC on simulators or
emulators. Read the same document on both platforms and diff the results field by
field. Cover specifically:

- a passport **without DG11**, which is most of them,
- one with an absent `placeOfBirth` or `identityNo`,
- `verification` failing loudly against a master list that omits the issuing
  country's CSCA — a false "verified" is the worst possible bug here,
- wrong MRZ input, document pulled mid-read, iOS sheet cancelled, Android NFC
  off, and two concurrent `readPassport` calls.
