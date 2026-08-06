/**
 * Minimal PNG encoder for RGB buffers.
 *
 * Exists so the aligned 112×112 face crop can be written to a file and both **shown**
 * and **re-analysed**. Eyeballing the aligned crop is the fastest way to spot an
 * alignment bug, and re-running face detection on it turns that into a numeric check.
 *
 * There is no image encoder available otherwise: `expo-image-manipulator` only
 * transforms existing files, and `jpeg-js`'s encoder reaches for `Buffer`, which React
 * Native does not provide.
 *
 * Compression is deliberately omitted — the deflate stream uses *stored* (uncompressed)
 * blocks, which are valid deflate. A 112×112 crop is ~38KB, so there is nothing to be
 * gained by pulling in a compressor.
 */

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Largest payload a single stored deflate block can carry. */
const MAX_BLOCK = 0xffff;

/** Encodes row-major RGB bytes as a PNG. */
export function encodePng(rgb: Uint8Array, width: number, height: number): Uint8Array {
  if (rgb.length !== width * height * 3) {
    throw new Error(`Expected ${width * height * 3} RGB bytes, received ${rgb.length}`);
  }

  // PNG scanlines are each prefixed with a filter-type byte; 0 means "no filtering",
  // which keeps this encoder trivial and the output exactly reproducible.
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const target = y * (1 + width * 3);
    raw[target] = 0;
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), target + 1);
  }

  return concat([
    new Uint8Array(SIGNATURE),
    chunk('IHDR', header(width, height)),
    chunk('IDAT', zlibStored(raw)),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

function header(width: number, height: number): Uint8Array {
  const data = new Uint8Array(13);
  writeUint32(data, 0, width);
  writeUint32(data, 4, height);
  data[8] = 8; // bit depth
  data[9] = 2; // colour type 2 = truecolour RGB
  data[10] = 0; // deflate
  data[11] = 0; // adaptive filtering
  data[12] = 0; // no interlacing
  return data;
}

/** Wraps data in a zlib stream whose deflate blocks are all stored. */
function zlibStored(data: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [
    // 0x78 0x01: deflate, 32K window, no preset dictionary. (0x7801 % 31 === 0.)
    new Uint8Array([0x78, 0x01]),
  ];

  for (let offset = 0; offset < data.length || offset === 0; offset += MAX_BLOCK) {
    const slice = data.subarray(offset, Math.min(offset + MAX_BLOCK, data.length));
    const final = offset + MAX_BLOCK >= data.length ? 1 : 0;
    const block = new Uint8Array(5 + slice.length);
    block[0] = final; // BFINAL, with BTYPE 00 = stored
    // LEN then its one's complement, both little-endian.
    block[1] = slice.length & 0xff;
    block[2] = (slice.length >> 8) & 0xff;
    block[3] = ~slice.length & 0xff;
    block[4] = (~slice.length >> 8) & 0xff;
    block.set(slice, 5);
    parts.push(block);
  }

  const adler = adler32(data);
  parts.push(new Uint8Array([adler >>> 24, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff]));
  return concat(parts);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeUint32(out, 0, data.length);
  for (let index = 0; index < 4; index++) {
    out[4 + index] = type.charCodeAt(index);
  }
  out.set(data, 8);
  // The CRC covers the type and the data, but not the length.
  writeUint32(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function writeUint32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
