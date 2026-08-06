import { inflateSync } from 'node:zlib';

import { adler32, crc32, encodePng } from '../png';

/** Reads a big-endian uint32. */
function readUint32(data: Uint8Array, offset: number): number {
  return (
    ((data[offset]! << 24) | (data[offset + 1]! << 16) | (data[offset + 2]! << 8) | data[offset + 3]!) >>> 0
  );
}

/** Walks the chunk structure of a PNG. */
function chunks(png: Uint8Array) {
  const found: { type: string; data: Uint8Array; crcValid: boolean }[] = [];
  let offset = 8; // past the signature
  while (offset < png.length) {
    const length = readUint32(png, offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    const stated = readUint32(png, offset + 8 + length);
    const computed = crc32(png.subarray(offset + 4, offset + 8 + length));
    found.push({ type, data, crcValid: stated === computed });
    offset += 12 + length;
  }
  return found;
}

/** A deterministic RGB test image. */
function image(width: number, height: number): Uint8Array {
  const rgb = new Uint8Array(width * height * 3);
  for (let index = 0; index < width * height; index++) {
    rgb[index * 3] = index % 256;
    rgb[index * 3 + 1] = (index * 7) % 256;
    rgb[index * 3 + 2] = (index * 13) % 256;
  }
  return rgb;
}

describe('checksums', () => {
  // Published test vectors, so a subtly wrong table is caught rather than assumed good.
  it('computes known CRC32 values', () => {
    expect(crc32(new Uint8Array())).toBe(0);
    expect(crc32(new Uint8Array([0x61]))).toBe(0xe8b7be43);
    expect(crc32(new Uint8Array([...'123456789'].map((c) => c.charCodeAt(0))))).toBe(0xcbf43926);
  });

  it('computes known Adler32 values', () => {
    expect(adler32(new Uint8Array())).toBe(1);
    expect(adler32(new Uint8Array([0x61]))).toBe(0x00620062);
    expect(adler32(new Uint8Array([...'Wikipedia'].map((c) => c.charCodeAt(0))))).toBe(0x11e60398);
  });
});

describe('encodePng', () => {
  it('starts with the PNG signature', () => {
    const png = encodePng(image(4, 4), 4, 4);
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it('emits IHDR, IDAT and IEND in order, all with valid CRCs', () => {
    const found = chunks(encodePng(image(8, 5), 8, 5));
    expect(found.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(found.every((c) => c.crcValid)).toBe(true);
  });

  it('describes the image correctly in IHDR', () => {
    const [ihdr] = chunks(encodePng(image(9, 7), 9, 7));
    expect(readUint32(ihdr!.data, 0)).toBe(9);
    expect(readUint32(ihdr!.data, 4)).toBe(7);
    expect(ihdr!.data[8]).toBe(8); // 8 bits per channel
    expect(ihdr!.data[9]).toBe(2); // truecolour RGB
    expect(ihdr!.data[10]).toBe(0); // deflate
    expect(ihdr!.data[12]).toBe(0); // not interlaced
  });

  it('produces a zlib stream a real inflater accepts', () => {
    // The point of this test: "stored" deflate blocks are easy to get subtly wrong,
    // and a hand-rolled encoder that only satisfies its own reader is worthless.
    const width = 6;
    const height = 4;
    const rgb = image(width, height);
    const idat = chunks(encodePng(rgb, width, height)).find((c) => c.type === 'IDAT')!;

    const raw = inflateSync(Buffer.from(idat.data));
    expect(raw.length).toBe(height * (1 + width * 3));

    // Every scanline must carry filter byte 0 and then its pixels unchanged.
    for (let y = 0; y < height; y++) {
      const start = y * (1 + width * 3);
      expect(raw[start]).toBe(0);
      const line = Array.from(raw.subarray(start + 1, start + 1 + width * 3));
      expect(line).toEqual(Array.from(rgb.subarray(y * width * 3, (y + 1) * width * 3)));
    }
  });

  it('round-trips a realistic 112x112 face-sized image', () => {
    const rgb = image(112, 112);
    const idat = chunks(encodePng(rgb, 112, 112)).find((c) => c.type === 'IDAT')!;
    const raw = inflateSync(Buffer.from(idat.data));

    const recovered = new Uint8Array(112 * 112 * 3);
    for (let y = 0; y < 112; y++) {
      const start = y * (1 + 112 * 3);
      recovered.set(raw.subarray(start + 1, start + 1 + 112 * 3), y * 112 * 3);
    }
    expect(Array.from(recovered)).toEqual(Array.from(rgb));
  });

  it('spans multiple deflate blocks for data over 64KB', () => {
    // 160x160 RGB with filter bytes is ~77KB, so the stored blocks must chain and only
    // the last may set BFINAL.
    const size = 160;
    const rgb = image(size, size);
    const idat = chunks(encodePng(rgb, size, size)).find((c) => c.type === 'IDAT')!;
    const raw = inflateSync(Buffer.from(idat.data));
    expect(raw.length).toBe(size * (1 + size * 3));
    expect(raw.length).toBeGreaterThan(0xffff);
  });

  it('rejects a buffer whose length does not match the dimensions', () => {
    expect(() => encodePng(new Uint8Array(10), 4, 4)).toThrow(/Expected 48 RGB bytes/);
  });
});
