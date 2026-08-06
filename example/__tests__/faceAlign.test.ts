import {
  apply,
  CANONICAL_EYE_DISTANCE,
  CANONICAL_LANDMARKS,
  fitQuality,
  invert,
  orderLandmarks,
  rollOf,
  scaleOf,
  similarityTransform,
  warpFace,
  type DecodedImage,
  type NamedLandmarks,
  type Point,
} from '../faceAlign';

/** Builds a transform from human-readable parameters, to generate test data. */
function make(scale: number, degrees: number, tx: number, ty: number) {
  const radians = (degrees * Math.PI) / 180;
  return { a: scale * Math.cos(radians), b: scale * Math.sin(radians), tx, ty };
}

const SQUARE: Point[] = [
  { x: 0, y: 0 },
  { x: 10, y: 0 },
  { x: 10, y: 10 },
  { x: 0, y: 10 },
];

describe('similarityTransform', () => {
  it('recovers the identity from identical point sets', () => {
    const fitted = similarityTransform(SQUARE, SQUARE);
    expect(scaleOf(fitted)).toBeCloseTo(1, 6);
    expect(rollOf(fitted)).toBeCloseTo(0, 6);
    expect(fitted.tx).toBeCloseTo(0, 6);
    expect(fitted.ty).toBeCloseTo(0, 6);
  });

  it.each([
    ['scale only', make(2.5, 0, 0, 0)],
    ['rotation only', make(1, 30, 0, 0)],
    ['translation only', make(1, 0, 17, -9)],
    ['all three', make(0.4, -75, 100, 250)],
  ])('recovers a known transform: %s', (_label, truth) => {
    const mapped = SQUARE.map((point) => apply(truth, point));
    const fitted = similarityTransform(SQUARE, mapped);

    expect(fitted.a).toBeCloseTo(truth.a, 6);
    expect(fitted.b).toBeCloseTo(truth.b, 6);
    expect(fitted.tx).toBeCloseTo(truth.tx, 6);
    expect(fitted.ty).toBeCloseTo(truth.ty, 6);
    expect(fitQuality(fitted, SQUARE, mapped)).toBeLessThan(1e-6);
  });

  it('fits exactly when the points admit an exact solution', () => {
    const truth = make(1.7, 22, 5, 6);
    const mapped = SQUARE.map((point) => apply(truth, point));
    expect(fitQuality(similarityTransform(SQUARE, mapped), SQUARE, mapped)).toBeLessThan(1e-6);
  });

  it('cannot represent a reflection, so a mirrored target leaves a large residual', () => {
    // Mirroring is outside the transform family — that is what makes `fitQuality`
    // a usable guard against the landmark mapping being applied backwards.
    const mirrored = SQUARE.map((point) => ({ x: -point.x, y: point.y }));
    const fitted = similarityTransform(SQUARE, mirrored);
    expect(fitQuality(fitted, SQUARE, mirrored)).toBeGreaterThan(1);
  });

  it('rejects coincident source points rather than dividing by zero', () => {
    const same = [
      { x: 3, y: 3 },
      { x: 3, y: 3 },
    ];
    expect(() => similarityTransform(same, SQUARE.slice(0, 2))).toThrow(/coincident/i);
  });

  it('rejects mismatched or too-short inputs', () => {
    expect(() => similarityTransform([{ x: 0, y: 0 }], [{ x: 0, y: 0 }])).toThrow(/at least 2/);
    expect(() => similarityTransform(SQUARE, SQUARE.slice(0, 3))).toThrow(/at least 2/);
  });

  it('is not fooled by pure noise into reporting a good fit', () => {
    const noise: Point[] = [
      { x: 0, y: 0 },
      { x: 50, y: 3 },
      { x: 1, y: 44 },
      { x: 90, y: 91 },
    ];
    expect(fitQuality(similarityTransform(SQUARE, noise), SQUARE, noise)).toBeGreaterThan(1);
  });
});

describe('invert', () => {
  it('round-trips a point back to itself', () => {
    const forward = make(1.9, 41, -12, 30);
    const point = { x: 7, y: -3 };
    const back = apply(invert(forward), apply(forward, point));
    expect(back.x).toBeCloseTo(point.x, 6);
    expect(back.y).toBeCloseTo(point.y, 6);
  });

  it('inverts scale and rotation', () => {
    const inverse = invert(make(4, 25, 11, 2));
    expect(scaleOf(inverse)).toBeCloseTo(0.25, 6);
    expect(rollOf(inverse)).toBeCloseTo(-25, 6);
  });

  it('refuses a degenerate transform', () => {
    expect(() => invert({ a: 0, b: 0, tx: 5, ty: 5 })).toThrow(/degenerate/i);
  });
});

describe('orderLandmarks', () => {
  // ML Kit names landmarks after the subject; the template is ordered by position in
  // the image. A subject facing the camera has their right eye on the image-left.
  const named: NamedLandmarks = {
    rightEye: { x: 30, y: 50 }, // image-left
    leftEye: { x: 70, y: 50 }, // image-right
    noseBase: { x: 50, y: 70 },
    mouthRight: { x: 35, y: 90 }, // image-left
    mouthLeft: { x: 65, y: 90 }, // image-right
  };

  it('crosses subject-named landmarks into image order', () => {
    const ordered = orderLandmarks(named);
    expect(ordered[0]).toEqual(named.rightEye);
    expect(ordered[1]).toEqual(named.leftEye);
    expect(ordered[2]).toEqual(named.noseBase);
    expect(ordered[3]).toEqual(named.mouthRight);
    expect(ordered[4]).toEqual(named.mouthLeft);
  });

  it('produces a low residual against the template, unlike the naive mapping', () => {
    const ordered = orderLandmarks(named);
    const correct = fitQuality(
      similarityTransform(ordered, CANONICAL_LANDMARKS),
      ordered,
      CANONICAL_LANDMARKS
    );

    // The mistake this guards against: trusting the names and not crossing them.
    const naive = [named.leftEye, named.rightEye, named.noseBase, named.mouthLeft, named.mouthRight];
    const mirrored = fitQuality(
      similarityTransform(naive, CANONICAL_LANDMARKS),
      naive,
      CANONICAL_LANDMARKS
    );

    expect(correct).toBeLessThan(5);
    expect(mirrored).toBeGreaterThan(10);
  });
});

describe('warpFace', () => {
  /** A synthetic image with a horizontal ramp, so sampling errors are visible. */
  function ramp(width: number, height: number, channels: 3 | 4 = 3): DecodedImage {
    const data = new Uint8Array(width * height * channels);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * channels;
        const value = Math.round((x / Math.max(1, width - 1)) * 255);
        data[offset] = value;
        data[offset + 1] = value;
        data[offset + 2] = value;
        if (channels === 4) data[offset + 3] = 255;
      }
    }
    return { width, height, data, channels };
  }

  /** Landmarks positioned so the face maps almost exactly onto the template. */
  const centred: Point[] = CANONICAL_LANDMARKS.map((point) => ({
    x: point.x + 100,
    y: point.y + 100,
  }));

  it('produces the requested size in RGB', () => {
    const { rgb } = warpFace(ramp(300, 300), centred, 112);
    expect(rgb.length).toBe(112 * 112 * 3);
  });

  it('reports a near-zero residual for landmarks that match the template', () => {
    const { report } = warpFace(ramp(300, 300), centred, 112);
    expect(report.residual).toBeLessThan(0.001);
    expect(report.scale).toBeCloseTo(1, 3);
    expect(report.roll).toBeCloseTo(0, 3);
    expect(report.outOfBounds).toBe(0);
  });

  it('recovers scale when the face is larger in the source', () => {
    const scaled = CANONICAL_LANDMARKS.map((point) => ({
      x: point.x * 3 + 50,
      y: point.y * 3 + 50,
    }));
    // Source eyes are 3x further apart, so the transform must shrink by 3.
    const { report } = warpFace(ramp(600, 600), scaled, 112);
    expect(report.scale).toBeCloseTo(1 / 3, 3);
    expect(CANONICAL_EYE_DISTANCE / (scaled[1]!.x - scaled[0]!.x)).toBeCloseTo(report.scale, 6);
  });

  it('recovers roll when the face is rotated in the source', () => {
    const rotate = make(1, 20, 150, 150);
    const rotated = CANONICAL_LANDMARKS.map((point) => apply(rotate, point));
    const { report } = warpFace(ramp(400, 400), rotated, 112);
    // Undoing a +20 degree source rotation means the fitted transform rolls by -20.
    expect(report.roll).toBeCloseTo(-20, 2);
  });

  it('flags sampling off the edge of the source instead of hiding it', () => {
    // Landmarks near the corner push much of the aligned box outside the image.
    const edge = CANONICAL_LANDMARKS.map((point) => ({ x: point.x - 30, y: point.y - 30 }));
    const { report } = warpFace(ramp(120, 120), edge, 112);
    expect(report.outOfBounds).toBeGreaterThan(0);
  });

  it('fills out-of-bounds pixels with black, matching cv2 BORDER_CONSTANT', () => {
    const edge = CANONICAL_LANDMARKS.map((point) => ({ x: point.x - 60, y: point.y - 60 }));
    const { rgb } = warpFace(ramp(120, 120), edge, 112);
    // The top-left of the output samples well outside the source.
    expect(rgb[0]).toBe(0);
  });

  it('handles RGBA and RGB sources identically', () => {
    const asRgb = warpFace(ramp(300, 300, 3), centred, 112);
    const asRgba = warpFace(ramp(300, 300, 4), centred, 112);
    expect(Array.from(asRgba.rgb)).toEqual(Array.from(asRgb.rgb));
  });

  it('samples without a half-pixel bias, matching OpenCV pixel-centre indexing', () => {
    // With scale 1 and no rotation or offset, output pixel (x,y) must be source
    // (x,y) exactly. A half-pixel convention error shows up as a shifted ramp.
    const identity: Point[] = CANONICAL_LANDMARKS.map((point) => ({ ...point }));
    const image = ramp(112, 112);
    const { rgb } = warpFace(image, identity, 112);
    for (const x of [10, 40, 80]) {
      const expected = image.data[(50 * 112 + x) * 3]!;
      expect(rgb[(50 * 112 + x) * 3]).toBe(expected);
    }
  });

  it('rejects the wrong number of landmarks', () => {
    expect(() => warpFace(ramp(100, 100), centred.slice(0, 3), 112)).toThrow(/5 landmarks/);
  });
});
