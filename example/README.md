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

Android also needs a **patch to `onnxruntime-react-native`**, applied
automatically by `patch-package` on install. Upstream's `android/build.gradle`
calls `org.gradle.util.VersionNumber`, which **Gradle 9 removed**, so the build
failed while merely *evaluating* the file:

```
Could not get unknown property 'VersionNumber' for object of type
  org.gradle.api.internal.artifacts.dsl.dependencies.DefaultDependencyHandler
```

The branch it guarded only applied to React Native < 0.71 — dead code at 0.86 — so
the patch deletes it. Worth knowing that this failure also **cascaded**: it made
`:expo` fail with an unrelated-looking `SoftwareComponent with name 'release' not
found`, which disappeared once the real cause was fixed. Chase the first failure,
not the strangest one.

If you bump `onnxruntime-react-native`, the patch will refuse to apply and say so.
Check whether upstream has fixed it before re-cutting the patch.

## What the screen does

| Section | Exercises |
| --- | --- |
| **Device** | `isNfcSupported`, `isNfcEnabled`, `openNfcSettings` |
| **MRZ** | `deriveBacCredentials` via **Validate only**, then `readPassport` |
| **Events** | `addTagDiscoveredListener`, `addNfcStateChangedListener` — Android only |
| **Cancel** | `stopReading` — shown on Android only, because it is a no-op on iOS |
| **Verification** | The three `verification` booleans and any error reasons |
| **Raw result** | The whole payload as JSON, for checking the exact shape |
| **Liveness** | Randomised active challenges, then a face comparison against DG2 — see below. Not part of the library. |

**Validate only** is the useful one before you have a document to hand: it
derives the BAC key from your MRZ input and reports whether the input is valid,
without starting an NFC session.

## Reading the verdict

The result being returned does **not** mean the document is genuine. That is what
the Verification section is for:

- `Issuer NOT established` is expected out of the box — no CSCA master list ships
  with the package, so `passportCorrectlySigned` cannot be true. See
  [`../scripts/build-master-list.md`](../scripts/build-master-list.md).
  The **CSCA master list** section can also fetch a signed ICAO `.ml` and adopt it
  once it verifies, which is how a newly-published country CSCA is picked up without
  an app release. **No source is configured** — set `MASTER_LIST_URL` in
  `masterList.ts`; until then the button explains that rather than failing obscurely.
  A fetched list is only used if ICAO's signature verifies against the anchor
  compiled into the library, so the host serving it is not trusted.
- `Data groups untampered` and `SOD signature valid` are meaningful without a
  master list, and should both be `yes` for a genuine document.

## Liveness and face matching

The library proves a *document* is genuine. It says nothing about whether the person
holding it is the person in it. The last two sections of the screen demonstrate the
missing half, **entirely on device**: an active liveness check, then a comparison of
the live face against the DG2 portrait from the chip.

**This is a demonstration, not a verification decision.** Read that literally:

- **The match bands are placeholders.** `MATCH_AT 0.45` and `NO_MATCH_AT 0.30` in
  `faceEmbed.ts` are values I picked, not calibrated ones. The often-quoted 0.363 is
  OpenCV Zoo's figure from LFW — web photo against web photo. Here a chip portrait
  that is small, heavily compressed, sometimes grayscale and up to ten years old is
  compared against a live selfie, and cross-domain matching shifts the genuine-pair
  distribution *down*. Calibrating properly needs a corpus of consented real pairs.
  Until then the UI leads with the number and keeps an explicit inconclusive band.
- **Active liveness resists photographs and replays. It does not defeat a
  determined attacker.** Every challenge requires a transition through states over
  consecutive frames, so a held photograph can never complete one, and the challenge
  order is randomised so a recording cannot be replayed. A high-quality mask or a
  live deepfake feed will still pass. Real anti-spoofing (MiniFASNet or similar) is
  a separate piece of work.
- **No demographic bias evaluation.** SFace's 99.4% LFW number does not
  characterise error rates across skin tones, ages or genders. Any production use
  needs its own evaluation, and that is not an optional extra.

### Get the model

`assets/models/face_recognition_sface_2021dec.onnx` is gitignored — 38MB. Without
it the comparison reports that the model failed to load.

OpenCV Zoo serves it through **Git LFS**, which is the trap: a plain
`raw.githubusercontent.com` URL returns a **133-byte pointer file**, not a model, and
it looks like a successful download. `faceEmbed.ts` carries the expected byte count
for exactly this reason.

```sh
# Either clone with LFS support:
git lfs install
git clone --depth 1 https://github.com/opencv/opencv_zoo.git
cp opencv_zoo/models/face_recognition_sface/face_recognition_sface_2021dec.onnx \
   example/assets/models/

# ...or fetch the LFS media directly:
curl -L -o example/assets/models/face_recognition_sface_2021dec.onnx \
  https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx
```

Then check you got a model and not a pointer:

```sh
shasum -a 256 example/assets/models/face_recognition_sface_2021dec.onnx
# 0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79
```

The **fp32** file is deliberate, not the smaller int8 one — `faceEmbed.ts` explains
why in full, but briefly: the int8 graph never folded batch-norm, so it round-trips
through float at every layer, it is not reliably faster, and every published number
including 0.363 was measured on fp32.

### Run the self-test first

The **Run self-test** button exists because *a broken embedding pipeline does not
throw* — it returns a plausible number. Wrong channel order, a planar buffer fed an
interleaved tensor, mirrored landmarks or a stray `/255` all produce *some*
similarity score, and one pair's score cannot distinguish "different people" from
"broken code". Note what the obvious test cannot do: comparing an image with itself
scores ~1.0 under every one of those bugs.

The suite pins the model's input/output contract, the alignment geometry, and
determinism, and proves it can *see* the normalisation bug by feeding one in
deliberately. What it cannot establish is accuracy on real faces — its fixture is a
synthetic oval, outside the model's training distribution, so the embedding numbers
it reports are informational rather than pass/fail.

### Three left/right conventions, all of which were wrong once

Worth reading before touching this code, because each was invisible until a device
disagreed:

- **Landmark pairing.** ML Kit does not document whether "left eye" means the
  subject's left or the picture's left — its header says only `/** The left eye. */`.
  Guessing wrongly swaps the pairs, which is a *reflection*, and a similarity
  transform cannot represent one: the fit leaves exactly **22.65px** of residual.
  `orderLandmarks` therefore ignores the names and orders by handedness, which is
  invariant under head roll where sorting by `x` is not.
- **Capture mirroring.** iOS mirrors a front-camera *preview* but not the photo it
  takes — verified in expo-camera's `CameraPhotoCapture.swift`, which sets
  `isVideoMirrored` only when asked. Rather than depend on that, each crop is
  embedded both ways round and averaged, the same horizontal-flip augmentation the
  ArcFace family is evaluated with. The two unaveraged halves are shown under the
  score so the question stays visible.
- **Yaw sign.** ML Kit reports a **negative** `rotationY` for a turn to the
  subject's own left. Measured on a device, because nothing documents it. Getting it
  backwards is invisible in review: the challenge reads correctly and simply refuses
  to advance until you turn the way it did not ask. The liveness screen prints live
  yaw and pitch every frame so this can be re-measured in seconds on a new device.

Licences for the face dependencies — including the fact that Google's ML Kit is
**not** open source — are in
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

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
