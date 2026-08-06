# Building the CSCA master list

Passive Authentication answers one question: **was this document issued by a
country we trust?** Answering it needs the Country Signing CA (CSCA)
certificates to chain the document's signer against.

**No master list ships with this package.** The ICAO PKD is not freely
redistributable, and shipping a placeholder would be worse than shipping
nothing — a caller could not tell "verified" from "nothing to verify against".

## What happens without one

Reads still work. You get every document field, and:

| Field | Without a master list |
| --- | --- |
| `passportDataNotTampered` | Still meaningful — data groups are hashed against the SOD |
| `documentSigningCertificateVerified` | Still meaningful — the SOD signature is checked |
| `passportCorrectlySigned` | **Always `false`**, with an explicit reason in `verification.errors` |

So you can detect a *tampered* document, but not a *fabricated* one signed with
an attacker's own key pair. If your product needs to reject forgeries, you need
the list.

## Getting the certificates

1. **ICAO PKD** — <https://www.icao.int/Security/FAL/PKD/> — the authoritative
   source. Requires participant registration. Download the CSCA master list
   (`*.ml`), a CMS/PKCS#7 `SignedData` wrapping an ASN.1 `CscaMasterList`.
2. **National publications** — many states publish their own CSCA certificates
   directly. Enough if you only accept documents from specific countries.
3. **German BSI** publishes a periodically-updated aggregate master list.

## Converting to the bundle format

Both platforms consume the same artefact: **one PEM file, `masterList.pem`,
containing every CSCA certificate concatenated.** iOS hands it to OpenSSL's
`X509_LOOKUP_file`; Android parses it with `CertificateFactory` into
`TrustAnchor`s.

### From an ICAO `.ml` file

Verified against `ICAO_ML_20260721154956.ml` (July 2026): 581 certificates,
91 countries.

```sh
# 1. Unwrap the CMS SignedData, verifying it. The encapsulated content type is
#    2.23.136.1.1.2 (id-icao-cscaMasterList).
#
#    -purpose any is required, not a relaxation: OpenSSL's CMS code applies an
#    "smime_sign" purpose by default, and the master list signer is a document
#    signer, so without it a genuine list fails with "unsuitable certificate
#    purpose". iOS sets X509_PURPOSE_ANY for the same reason.
#
#    -CAfile is what makes this worth doing: it checks the list really was signed
#    by ICAO, against the same anchor compiled into the app. Prefer this over the
#    -noverify shortcut — you are about to bake the result in as a trust anchor.
openssl cms -verify -inform DER -in ICAO_ML_*.ml -purpose any \
  -CAfile ios/assets/icaoMasterListAnchor.pem \
  -out masterlist-content.der -outform DER

# 2. Extract the certificate set. The content is
#    SEQUENCE { INTEGER version, SET OF Certificate }.
python3 scripts/extract-certs.py masterlist-content.der > masterList.pem
```

Then sanity check — every block must parse, and the country list should look
plausible:

```sh
grep -c 'BEGIN CERTIFICATE' masterList.pem      # 581 for the July 2026 list

openssl crl2pkcs7 -nocrl -certfile masterList.pem \
  | openssl pkcs7 -print_certs -noout > subjects.txt
grep -c '^subject=' subjects.txt                 # must equal the count above
grep -oE 'C ?= ?[A-Z]{2}' subjects.txt | sed 's/C *= *//' | sort -u | tr '\n' ' '
```

If the second count is lower than the first, some blocks are malformed and the
extraction went wrong — do not ship the result.

**Check the countries you actually accept are present.** A missing CSCA produces
`passportCorrectlySigned: false` on a genuine document, which reads like a bug in
the reader rather than a gap in the list.

From a directory of individual DER or PEM certificates:

```sh
for f in certs/*; do
  openssl x509 -inform DER -in "$f" -outform PEM 2>/dev/null \
    || openssl x509 -inform PEM -in "$f" -outform PEM
done > masterList.pem
```

Sanity check the result — it should list one subject per CSCA:

```sh
grep -c 'BEGIN CERTIFICATE' masterList.pem
openssl crl2pkcs7 -nocrl -certfile masterList.pem \
  | openssl pkcs7 -print_certs -noout | head
```

## Installing it

**Bundled into the package** (all consumers get it):

- iOS: `ios/assets/masterList.pem` — picked up by the podspec's resource bundle.
- Android: `android/src/main/assets/masterList.pem`.

**Supplied at runtime** (no rebuild needed, and how to stay current between
releases):

```ts
await readPassport({ bacKey, masterListPath: `${FileSystem.documentDirectory}masterList.pem` });
```

An explicitly supplied path that cannot be read is a hard `PA_FAILED` error —
if you name a list, we do not silently ignore it.

## Keeping it fresh

CSCA certificates roll. A stale list produces false negatives: genuine
documents from a country that rotated its CSCA report
`passportCorrectlySigned: false`. Refresh on a schedule, and prefer the runtime
path over the bundled copy if your release cadence is slower than quarterly.
