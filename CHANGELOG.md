# Changelog

## Unpublished

### 🛠 Breaking changes

### 🎉 New features

- Active Authentication on chips with DG15, with an optional caller challenge (`activeAuthChallenge`). The result carries the challenge, the chip's signature and this phone's check of it.
- `authenticateChip({ bacKey, challenge })`: proof of possession that reads only EF.SOD, DG14 and DG15.
- Chip Authentication on chips with DG14 (`chipAuthentication`), and how the channel was opened (`accessControl`: PACE, BAC or none).
- Raw DG11, DG14 and DG15 in `dataGroups`, so a server can check them against the SOD. DG14 and DG15 are now in the Passive Authentication hash check.
- JVM unit tests for the Android Active Authentication check.

### 🐛 Bug fixes

### 💡 Others
