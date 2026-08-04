# Example app

A single-screen test harness for `expo-nfc-passport-reader`. Every public API is
exercised from `App.tsx`.

## You need a real device

There is **no NFC on simulators or emulators**, and this module cannot run in
**Expo Go** — CoreNFC, OpenSSL and jmrtd are not in it. So: a physical phone with
NFC, and a development build.

You also need a real passport or NFC-enabled ID card, and the values printed in
its MRZ. Those three values derive the key that decrypts the chip, so they have
to match exactly.

## Run it

```sh
npm install          # in the repo root
cd example
npx expo prebuild --clean
```

**iOS** — needs Xcode, and the *Near Field Communication Tag Reading* capability
on the App ID you sign with. Only Apple can grant that; the config plugin writes
the entitlement but cannot grant the capability.

```sh
npx expo run:ios --device
```

**Android** — needs **JDK 17 or 21**, the Android SDK, and the NDK. JDK 25 fails
`expo-modules-core`'s CMake step with *"A restricted method in
`java.lang.System` has been called"*.

```sh
export JAVA_HOME=/path/to/jdk-21
npx expo run:android --device
```

## What the screen does

| Section | Exercises |
| --- | --- |
| **Device** | `isNfcSupported`, `isNfcEnabled`, `openNfcSettings` |
| **MRZ** | `deriveBacCredentials` via **Validate only**, then `readPassport` |
| **Events** | `addTagDiscoveredListener`, `addNfcStateChangedListener` — Android only |
| **Cancel** | `stopReading` — shown on Android only, because it is a no-op on iOS |
| **Verification** | The three `verification` booleans and any error reasons |
| **Raw result** | The whole payload as JSON, for checking the exact shape |

**Validate only** is the useful one before you have a document to hand: it
derives the BAC key from your MRZ input and reports whether the input is valid,
without starting an NFC session.

## Reading the verdict

The result being returned does **not** mean the document is genuine. That is what
the Verification section is for:

- `Issuer NOT established` is expected out of the box — no CSCA master list ships
  with the package, so `passportCorrectlySigned` cannot be true. See
  [`../scripts/build-master-list.md`](../scripts/build-master-list.md).
- `Data groups untampered` and `SOD signature valid` are meaningful without a
  master list, and should both be `yes` for a genuine document.

## Things worth testing deliberately

- A passport **without DG11** — most of them. `Place of birth` should show
  `— (DG11 absent)` and the read should still succeed.
- **Portrait off vs on.** With the switch off the read is noticeably faster. With
  it on, the image must render — it is transcoded to JPEG for you, because chips
  usually store JPEG2000 which React Native cannot display.
- **Wrong MRZ values** → `INVALID_MRZ_KEY`.
- **Pull the document away mid-read** → `TAG_LOST`.
- **Cancel the iOS sheet** → `USER_CANCELED`.
- **NFC off on Android** → `NFC_DISABLED`.
- **Tap Read twice quickly** → the second attempt gives `BUSY`.

MRZ values are kept in memory only and never written to disk. Please keep it that
way — they are key material, and persisting them was one of the defects this
library was written to avoid.
