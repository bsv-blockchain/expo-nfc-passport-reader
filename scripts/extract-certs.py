#!/usr/bin/env python3
"""Extract X.509 certificates from an ICAO CSCA master list into a PEM bundle.

The ICAO PKD publishes the CSCA master list as a CMS SignedData whose
encapsulated content is an ASN.1 ``CscaMasterList``::

    CscaMasterList ::= SEQUENCE {
        version  INTEGER,
        certSet  SET OF Certificate }

Usage:
    openssl cms -verify -noverify -inform DER -in icao.ml \\
      -out content.der -outform DER
    python3 scripts/extract-certs.py content.der > masterList.pem

Also accepts a raw DER blob of concatenated certificates, so it works on partial
dumps and national publications too. Reads stdin when given no path.

Only the standard library is used, so this runs anywhere without a virtualenv.
"""

from __future__ import annotations

import base64
import sys
from typing import Iterator, NamedTuple

# ASN.1 DER tags we care about.
_SEQUENCE = 0x30
_SET = 0x31
_INTEGER = 0x02
_OID = 0x06


class Element(NamedTuple):
    """One DER TLV, with offsets into the enclosing buffer."""

    tag: int
    start: int  # first byte of the tag
    value_start: int
    end: int  # one past the last content byte

    def raw(self, data: bytes) -> bytes:
        """The complete encoding, tag and length included."""
        return data[self.start : self.end]


def _read_length(data: bytes, offset: int) -> tuple[int, int]:
    """Return (length, offset just past the length octets)."""
    first = data[offset]
    offset += 1
    if first < 0x80:
        return first, offset
    count = first & 0x7F
    if count == 0 or count > 4:
        raise ValueError(f"unsupported DER length form at offset {offset - 1}")
    length = int.from_bytes(data[offset : offset + count], "big")
    return length, offset + count


def _iter_tlv(data: bytes, start: int, end: int) -> Iterator[Element]:
    """Yield each TLV in a range, without recursing."""
    offset = start
    while offset < end:
        tag = data[offset]
        length, value_start = _read_length(data, offset + 1)
        value_end = value_start + length
        if value_end > end:
            raise ValueError("truncated DER structure")
        yield Element(tag=tag, start=offset, value_start=value_start, end=value_end)
        offset = value_end


def _certificates(data: bytes) -> list[Element]:
    """Locate every Certificate in the blob."""
    outer = list(_iter_tlv(data, 0, len(data)))

    if len(outer) == 1 and outer[0].tag == _SEQUENCE:
        members = list(_iter_tlv(data, outer[0].value_start, outer[0].end))

        # A CMS SignedData starts SEQUENCE { OBJECT IDENTIFIER, [0] ... } — that is a
        # whole .ml file, not the content inside it. Refuse it explicitly.
        #
        # Without this it fell through to the concatenated-certificates case below and
        # emitted the entire file as one base64 block that looks exactly like a
        # certificate. The resulting bundle is syntactically fine PEM containing zero
        # usable CSCAs, so every document would simply fail to establish an issuer, with
        # nothing anywhere saying why. A certificate never begins with an OID, so this
        # test cannot misfire on real input.
        if members and members[0].tag == _OID:
            raise ValueError(
                "this looks like a CMS SignedData (a raw .ml file), not the content "
                "inside it. Unwrap it first:\n"
                "  openssl cms -verify -inform DER -in icao.ml -purpose any \\\n"
                "    -CAfile ios/assets/icaoMasterListAnchor.pem \\\n"
                "    -out content.der -outform DER"
            )

        # CscaMasterList: SEQUENCE { INTEGER version, SET OF Certificate }
        if len(members) == 2 and members[0].tag == _INTEGER and members[1].tag == _SET:
            return [
                element
                for element in _iter_tlv(data, members[1].value_start, members[1].end)
                if element.tag == _SEQUENCE
            ]

    # A bare SET OF Certificate.
    if len(outer) == 1 and outer[0].tag == _SET:
        return [
            element
            for element in _iter_tlv(data, outer[0].value_start, outer[0].end)
            if element.tag == _SEQUENCE
        ]

    # Concatenated certificates.
    return [element for element in outer if element.tag == _SEQUENCE]


def _to_pem(der: bytes) -> str:
    encoded = base64.b64encode(der).decode("ascii")
    lines = "\n".join(encoded[i : i + 64] for i in range(0, len(encoded), 64))
    return f"-----BEGIN CERTIFICATE-----\n{lines}\n-----END CERTIFICATE-----\n"


def main(argv: list[str]) -> int:
    data = open(argv[1], "rb").read() if len(argv) > 1 else sys.stdin.buffer.read()
    if not data:
        print("error: no input", file=sys.stderr)
        return 2

    try:
        certificates = _certificates(data)
    except (ValueError, IndexError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1

    if not certificates:
        print("error: no certificates found", file=sys.stderr)
        return 1

    for element in certificates:
        sys.stdout.write(_to_pem(element.raw(data)))

    print(f"extracted {len(certificates)} certificate(s)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
