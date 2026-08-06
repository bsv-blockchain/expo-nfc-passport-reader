# Third-party licenses — example app

**Nothing here is a dependency of the published library.** `expo-nfc-passport-reader`
itself depends only on what
[../THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md) lists. Everything below
exists because the example demonstrates MRZ scanning, a liveness check and a face
comparison, and those need a camera, a text recogniser, a face detector and an
inference runtime. A consumer of the library inherits none of it.

## Packages

| Dependency | License | How it is used |
| --- | --- | --- |
| [@react-native-ml-kit/face-detection](https://github.com/a7medev/react-native-ml-kit) 2.0.1 | MIT | Face bounding box, five landmarks, head Euler angles, eye-open and smiling probabilities. |
| [@react-native-ml-kit/text-recognition](https://github.com/a7medev/react-native-ml-kit) 2.0.0 | MIT | OCR for the MRZ scanner. |
| [onnxruntime-react-native](https://github.com/microsoft/onnxruntime) 1.24.3 | MIT | Runs the face embedding model on device. |
| [jpeg-js](https://github.com/jpeg-js/jpeg-js) 0.4.4 | BSD-3-Clause | Pure-JS JPEG decode. The only way to get raw pixels for a tensor — `expo-image-manipulator` cannot expose them. |
| expo-camera, expo-image-manipulator, expo-file-system, expo-asset | MIT | Capture, orientation baking, crops, temp files. |

## Google ML Kit — read this one properly

The two `@react-native-ml-kit/*` packages are MIT, but they are **thin wrappers**.
The MIT licence covers a few hundred lines of Objective-C and Java that marshal
arguments; it does **not** cover the detector doing the work.

Underneath, they pull in Google's ML Kit SDKs — `GoogleMLKit/FaceDetection` and
`GoogleMLKit/TextRecognition` on iOS, `com.google.mlkit:*` on Android. Those are
**not open source**. No licence file ships inside the `MLKitFaceDetection` pod, and
their terms live at <https://developers.google.com/ml-kit/terms>, which is the
document to read before shipping anything built on this.

Two things worth knowing about them:

- **They run on device.** ML Kit's face detection and text recognition are local
  APIs; no image is sent to Google. That is why they are used here at all — the
  whole point of this example is that nothing leaves the phone.
- **They are Google-terms, not OSS-terms.** If your organisation requires every
  dependency to carry an approved open-source licence, these two will not pass, and
  the replacements are a different face detector and a different OCR engine.

## The face embedding model

`assets/models/face_recognition_sface_2021dec.onnx` is **not in this repository** —
it is gitignored, at 38MB. Fetch it yourself; `example/README.md` explains how.

| | |
| --- | --- |
| Model | SFace, `face_recognition_sface_2021dec` (fp32) |
| Source | [OpenCV Zoo](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface) |
| License | Apache 2.0 |
| Size | 38,696,353 bytes |
| SHA-256 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |

Apache 2.0 means it *is* redistributable — unlike the CSCA master list, which is
gitignored for licensing reasons rather than size. This one is gitignored purely to
keep a 38MB binary out of the history.

The 0.363 similarity figure quoted in `faceEmbed.ts` comes from OpenCV Zoo's own
`sface.py` (`self._threshold_cosine = 0.363`) and is reproduced as documentation,
not as a threshold this code applies. See `example/README.md` for why that
distinction matters.
