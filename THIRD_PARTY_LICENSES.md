# Third-party licenses

This package is MIT. Its dependencies are not all MIT, and one of them needs a
deliberate decision before the package is **published or shipped in an app** —
see **LGPL** below.

The example app pulls in further dependencies for its face-matching demonstration.
Those are listed separately in
[example/THIRD_PARTY_LICENSES.md](example/THIRD_PARTY_LICENSES.md), because the
published library depends on none of them.

## iOS

| Dependency | License | How it is used |
| --- | --- | --- |
| [AndyQ/NFCPassportReader](https://github.com/AndyQ/NFCPassportReader) 2.3.x | MIT | CocoaPods dependency. The eMRTD/CoreNFC protocol stack and Passive Authentication. |
| [OpenSSL-Universal](https://github.com/krzyzanowskim/OpenSSL) 3.3.x | Apache 2.0 | Transitive, pinned by NFCPassportReader. Certificate and CMS handling. |

Both are consumed as unmodified CocoaPods dependencies. Nothing is vendored, so
upstream fixes arrive by bumping a version.

## Android

| Dependency | License | How it is used |
| --- | --- | --- |
| [org.jmrtd:jmrtd](https://jmrtd.org/) 0.7.18 | **LGPL 2.1+** | eMRTD protocol: BAC, PACE, secure messaging, LDS parsing. |
| [net.sf.scuba:scuba-sc-android](https://sourceforge.net/projects/scuba/) 0.0.20 | **LGPL 2.1+** | Smartcard abstraction over `IsoDep`. |
| org.bouncycastle:bcprov-jdk15on 1.64 | MIT-style (Bouncy Castle) | Transitive via jmrtd. Crypto primitives. |
| [edu.ucar:jj2000](https://mvnrepository.com/artifact/edu.ucar/jj2000) 5.2 | BSD-style (JJ2000) | JPEG2000 decoding for the DG2 portrait. |
| [com.github.mhshams:jnbis](https://github.com/mhshams/jnbis) 1.1.0 | Apache 2.0 | WSQ decoding for the DG2 portrait. |

## LGPL — read before releasing publicly

**jmrtd and scuba are LGPL 2.1+, and they are on the Android side only.** iOS is
MIT-clean. There is no permissively-licensed Android eMRTD stack of comparable
maturity, so this is a constraint to accept knowingly rather than engineer
around.

The position this package takes:

1. **Both jars are consumed unmodified**, as ordinary Gradle dependencies. No
   forking, no patching, no repackaging. This keeps them replaceable, which is
   what LGPL §6 is concerned with.
2. **No LGPL code is copied into this repository.**
3. The licenses are recorded here, and the sources are obtainable from the
   upstream projects linked above.

LGPL in a mobile app — where the linker output is a single APK — is a
long-standing grey area, because "the user can substitute their own version of
the library" is harder to satisfy than with a shared object. Reasonable legal
teams differ on it.

### Where the decision bites

Publishing this **source** repository does not distribute jmrtd or scuba. Neither
jar is in the tree; Gradle fetches them at build time, so a reader of this
repository receives no LGPL code from us. The obligations attach to distributing
a **linked binary** — an APK, or an app built from this package.

So the gate is deliberately placed there:

**Before `npm publish`, or before shipping any app built from this package, have
whoever owns legal sign off on distributing LGPL dependencies inside an APK.**
Source publication and further development are not blocked by it.

If the answer is no, the Android implementation needs replacing, which is a
ground-up rewrite of the protocol layer — not a dependency swap. That is the
reason to ask early rather than at release: the cost of a "no" is measured in
weeks, and it does not shrink by being discovered later.

## Prior work

The public API's shape is derived from
[batuhanoztrk/react-native-nfc-passport-reader](https://github.com/batuhanoztrk/react-native-nfc-passport-reader)
(MIT), which is where the `bacKey` / result-field vocabulary comes from. No code
was copied; the implementation here is new, and several defects in the original
were deliberately not carried over — see the commit history and README.
