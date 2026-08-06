/**
 * Face alignment for the SFace model.
 *
 * SFace expects a 112×112 crop in which the eyes, nose and mouth sit at fixed
 * positions — the ArcFace convention. Getting there needs a **similarity transform**
 * (uniform scale, rotation, translation) fitted to five landmarks.
 *
 * The warp is done here in pure JS rather than with `expo-image-manipulator`'s
 * rotate/crop/resize. Those *could* express a similarity transform, but they resample
 * twice with platform-specific filters and iOS rounds the rotated canvas down while
 * Android does not — so the two platforms would produce different aligned crops, hence
 * different embeddings, hence a threshold meaning different things per platform. One
 * deterministic JS pass costs ~12k pixels and is identical everywhere.
 *
 * The maths is closed-form and pure, so it is unit tested directly.
 */

export type Point = { x: number; y: number };

/**
 * Where the five landmarks must land in the 112×112 output.
 *
 * Verified against OpenCV `modules/objdetect/src/face_recognize.cpp`, whose
 * `alignCrop` uses exactly these coordinates. Identical to insightface's
 * `arcface_src`.
 *
 * Note the ordering is by **position in the image**, not by the subject's anatomy. See
 * {@link orderLandmarks}, which is why that distinction matters.
 */
export const CANONICAL_LANDMARKS: readonly Point[] = [
  { x: 38.2946, y: 51.6963 }, // image-left eye
  { x: 73.5318, y: 51.5014 }, // image-right eye
  { x: 56.0252, y: 71.7366 }, // nose
  { x: 41.5493, y: 92.3655 }, // image-left mouth corner
  { x: 70.7299, y: 92.2041 }, // image-right mouth corner
];

/** Distance between the template's eyes, used to sanity-check recovered scale. */
export const CANONICAL_EYE_DISTANCE =
  CANONICAL_LANDMARKS[1]!.x - CANONICAL_LANDMARKS[0]!.x;

/** The landmark names this module needs, as ML Kit reports them. */
export type NamedLandmarks = {
  leftEye: Point;
  rightEye: Point;
  noseBase: Point;
  mouthLeft: Point;
  mouthRight: Point;
};

/**
 * Puts ML Kit's landmarks into the template's order, **by geometry rather than by name**.
 *
 * The names cannot be trusted. "Left eye" is ambiguous — the subject's own left eye, or
 * the one on the left of the picture? — and ML Kit documents neither: its headers say
 * only "The left eye." Guessing wrongly swaps the pairs, which is a *reflection*, and a
 * similarity transform cannot represent a reflection: the fit then leaves a 22.65px
 * residual and the crop is ruined. A device reported exactly that figure.
 *
 * So the names are ignored. Which eye lies on the image-left is decided by handedness:
 * going from one eye to the other and then down to the mouth turns one way for a face
 * and the other way for its reflection, and the sign of that turn survives any rotation.
 * Sorting by `x` would not — a head rolled past 90° puts the image-left eye on the right.
 *
 * What this cannot do — and nothing can — is tell a mirrored photograph from a real
 * face; a mirrored face is geometrically still a face. It aligns cleanly and the crop is
 * simply mirrored, which the embedding tolerates well.
 */
export function orderLandmarks(landmarks: NamedLandmarks): Point[] {
  const { noseBase } = landmarks;

  // Whichever eye ordering turns the right way is the image-left-to-image-right one.
  const mouthMiddle = midpoint(landmarks.mouthLeft, landmarks.mouthRight);
  const [firstEye, secondEye] =
    turn(landmarks.leftEye, landmarks.rightEye, mouthMiddle) > 0
      ? [landmarks.leftEye, landmarks.rightEye]
      : [landmarks.rightEye, landmarks.leftEye];

  // Pair each mouth corner with the eye on its side, by position along the eye line.
  // Ordering the eyes but not the mouth is not a reflection, so it would leave a
  // plausible-looking residual while skewing the crop.
  const axis = { x: secondEye.x - firstEye.x, y: secondEye.y - firstEye.y };
  const [firstMouth, secondMouth] =
    along(axis, landmarks.mouthLeft) <= along(axis, landmarks.mouthRight)
      ? [landmarks.mouthLeft, landmarks.mouthRight]
      : [landmarks.mouthRight, landmarks.mouthLeft];

  return [firstEye, secondEye, noseBase, firstMouth, secondMouth];
}

/**
 * Sign of the turn from the `a`→`b` direction towards `towards`.
 *
 * The 2D cross product. Positive for the template's own ordering, in image coordinates
 * where y grows downwards.
 */
function turn(a: Point, b: Point, towards: Point): number {
  const middle = midpoint(a, b);
  return (b.x - a.x) * (towards.y - middle.y) - (b.y - a.y) * (towards.x - middle.x);
}

/** Position of a point along a direction, for ordering along the eye line. */
function along(axis: Point, point: Point): number {
  return axis.x * point.x + axis.y * point.y;
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * A 2D similarity transform, `[x', y'] = [a·x − b·y + tx, b·x + a·y + ty]`.
 *
 * Storing `a` and `b` rather than an angle and a scale keeps it linear: `a = s·cosθ`
 * and `b = s·sinθ`, so there is no trigonometry and no quadrant branching. `det` is
 * `a² + b² > 0`, so it structurally cannot represent a reflection.
 */
export type Similarity = { a: number; b: number; tx: number; ty: number };

/** Uniform scale factor. */
export function scaleOf({ a, b }: Similarity): number {
  return Math.hypot(a, b);
}

/** Rotation in degrees, positive clockwise in image coordinates. */
export function rollOf({ a, b }: Similarity): number {
  return (Math.atan2(b, a) * 180) / Math.PI;
}

/**
 * Least-squares similarity transform mapping `from` onto `to`.
 *
 * The 2D closed form of the Procrustes/Umeyama fit. In two dimensions the normal
 * equations decouple, so no SVD is needed — OpenCV uses one, but it is not required.
 * Solved source → template, matching OpenCV's residual direction so the fit is
 * numerically comparable to the reference implementation.
 *
 * @throws if fewer than two points, or if the source points coincide.
 */
export function similarityTransform(from: readonly Point[], to: readonly Point[]): Similarity {
  if (from.length !== to.length || from.length < 2) {
    throw new Error(`Need at least 2 matched points, received ${from.length} and ${to.length}`);
  }

  const fromMean = centroid(from);
  const toMean = centroid(to);

  let dot = 0; // Σ (f · t) — the aligned component
  let cross = 0; // Σ (f × t) — the rotational component
  let spread = 0; // Σ |f|²

  for (let index = 0; index < from.length; index++) {
    const fx = from[index]!.x - fromMean.x;
    const fy = from[index]!.y - fromMean.y;
    const tx = to[index]!.x - toMean.x;
    const ty = to[index]!.y - toMean.y;

    dot += fx * tx + fy * ty;
    cross += fx * ty - fy * tx;
    spread += fx * fx + fy * fy;
  }

  if (spread < 1e-9) {
    throw new Error('Source landmarks are coincident, so no transform can be fitted');
  }

  const a = dot / spread;
  const b = cross / spread;

  return {
    a,
    b,
    tx: toMean.x - (a * fromMean.x - b * fromMean.y),
    ty: toMean.y - (b * fromMean.x + a * fromMean.y),
  };
}

/** Applies a transform to a point. */
export function apply({ a, b, tx, ty }: Similarity, point: Point): Point {
  return { x: a * point.x - b * point.y + tx, y: b * point.x + a * point.y + ty };
}

/**
 * Inverts a transform.
 *
 * The warp maps **destination** pixels back to source coordinates. Iterating the
 * source and scattering forwards instead leaves unwritten holes wherever the scale
 * exceeds 1 — which is the common case, since DG2 portraits are small.
 */
export function invert({ a, b, tx, ty }: Similarity): Similarity {
  const determinant = a * a + b * b;
  if (determinant < 1e-12) {
    throw new Error('Transform is degenerate and cannot be inverted');
  }
  // Inverse of [[a,-b],[b,a]] is [[a,b],[-b,a]] / (a²+b²).
  const ia = a / determinant;
  const ib = -b / determinant;
  return { a: ia, b: ib, tx: -(ia * tx - ib * ty), ty: -(ib * tx + ia * ty) };
}

/**
 * Root-mean-square residual of a fit, in output pixels.
 *
 * A similarity transform has four degrees of freedom against ten constraints, so a
 * genuine five-landmark constellation leaves a small residual — around 1–2px. A
 * reflected one cannot be fitted and leaves 22.65px. That gap is what makes this a
 * reliable guard against landmarks that are not a face at all, or a constellation whose
 * points have been paired up wrongly.
 *
 * It deliberately does **not** catch a whole-image rotation: a rotation is absorbed by
 * the transform, so use {@link rollOf} for that.
 */
export function fitQuality(
  transform: Similarity,
  from: readonly Point[],
  to: readonly Point[]
): number {
  let total = 0;
  for (let index = 0; index < from.length; index++) {
    const mapped = apply(transform, from[index]!);
    const target = to[index]!;
    total += (mapped.x - target.x) ** 2 + (mapped.y - target.y) ** 2;
  }
  return Math.sqrt(total / from.length);
}

/** A decoded image. `channels` is 3 for RGB or 4 for RGBA. */
export type DecodedImage = {
  width: number;
  height: number;
  data: Uint8Array;
  channels: 3 | 4;
};

/** Diagnostics from a warp, for deciding whether to trust the result. */
export type WarpReport = {
  /** RMS landmark residual in output pixels. Above ~5 means the mapping is wrong. */
  residual: number;
  /** Uniform scale. Above 1 means upsampling a small source face. */
  scale: number;
  /** Recovered roll in degrees. */
  roll: number;
  /** Fraction of output pixels that sampled partly outside the source. */
  outOfBounds: number;
};

export type WarpResult = { rgb: Uint8Array; report: WarpReport };

/**
 * Warps a face out of `image` into a `size`×`size` RGB buffer.
 *
 * Conventions chosen to match `cv2.warpAffine`, since that is what produced the
 * embeddings the 0.363 threshold was measured against:
 *
 * - integer indices are **pixel centres**, so no half-pixel offset is applied
 * - out-of-bounds neighbours contribute **black**, as `BORDER_CONSTANT` does, rather
 *   than a clamped edge replicate
 *
 * @param landmarks Five points in source pixels, already in template order — pass
 *   {@link orderLandmarks} output, not ML Kit's record.
 */
export function warpFace(
  image: DecodedImage,
  landmarks: readonly Point[],
  size: number
): WarpResult {
  if (landmarks.length !== CANONICAL_LANDMARKS.length) {
    throw new Error(`Expected ${CANONICAL_LANDMARKS.length} landmarks, got ${landmarks.length}`);
  }

  // The canonical coordinates are defined for 112×112; rescale for another size.
  const factor = size / 112;
  const target = CANONICAL_LANDMARKS.map((point) => ({
    x: point.x * factor,
    y: point.y * factor,
  }));

  const forward = similarityTransform(landmarks, target);
  const inverse = invert(forward);
  const rgb = new Uint8Array(size * size * 3);
  let partial = 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const source = apply(inverse, { x, y });
      const sample = sampleBilinear(image, source.x, source.y);
      if (sample.coverage < 0.999) {
        partial++;
      }
      const offset = (y * size + x) * 3;
      rgb[offset] = sample.r;
      rgb[offset + 1] = sample.g;
      rgb[offset + 2] = sample.b;
    }
  }

  return {
    rgb,
    report: {
      residual: fitQuality(forward, landmarks, target),
      scale: scaleOf(forward),
      roll: rollOf(forward),
      outOfBounds: partial / (size * size),
    },
  };
}

/**
 * Resamples a whole image through a transform.
 *
 * Only used to *test* alignment: applying the same transform to an image and to its
 * landmarks must leave the aligned crop unchanged, which is the property that proves the
 * warp actually cancels pose and scale. Not part of the comparison path.
 */
export function resample(
  image: DecodedImage,
  transform: Similarity,
  width: number,
  height: number
): DecodedImage {
  const inverse = invert(transform);
  const data = new Uint8Array(width * height * 3);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = apply(inverse, { x, y });
      const sample = sampleBilinear(image, source.x, source.y);
      const offset = (y * width + x) * 3;
      data[offset] = sample.r;
      data[offset + 1] = sample.g;
      data[offset + 2] = sample.b;
    }
  }

  return { width, height, data, channels: 3 };
}

/**
 * Mirrors an RGB buffer left-to-right.
 *
 * Used to embed a face both ways round, which makes the comparison independent of
 * whether a capture was mirrored — a question no geometry can answer, since a mirrored
 * face is still a face. See `embedBothWays`.
 */
export function flipHorizontal(rgb: Uint8Array, width: number, height: number): Uint8Array {
  if (rgb.length !== width * height * 3) {
    throw new Error(`Expected ${width * height * 3} RGB bytes, received ${rgb.length}`);
  }

  const flipped = new Uint8Array(rgb.length);
  for (let y = 0; y < height; y++) {
    const row = y * width * 3;
    for (let x = 0; x < width; x++) {
      const from = row + x * 3;
      const to = row + (width - 1 - x) * 3;
      flipped[to] = rgb[from]!;
      flipped[to + 1] = rgb[from + 1]!;
      flipped[to + 2] = rgb[from + 2]!;
    }
  }
  return flipped;
}

/** Mean absolute difference per channel between two equally sized buffers, 0-255. */
export function meanAbsoluteDifference(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) {
    throw new Error(`Cannot compare buffers of length ${a.length} and ${b.length}`);
  }
  let total = 0;
  for (let index = 0; index < a.length; index++) {
    total += Math.abs(a[index]! - b[index]!);
  }
  return total / a.length;
}

function centroid(points: readonly Point[]): Point {
  let x = 0;
  let y = 0;
  for (const point of points) {
    x += point.x;
    y += point.y;
  }
  return { x: x / points.length, y: y / points.length };
}

/**
 * Bilinear sample with a constant black border.
 *
 * `coverage` is the summed weight of in-bounds neighbours; below 1 the sample was
 * partly off the edge of the source, which is worth surfacing rather than hiding.
 */
function sampleBilinear(
  image: DecodedImage,
  x: number,
  y: number
): { r: number; g: number; b: number; coverage: number } {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;

  let r = 0;
  let g = 0;
  let b = 0;
  let coverage = 0;

  for (let dy = 0; dy < 2; dy++) {
    const sy = y0 + dy;
    if (sy < 0 || sy >= image.height) continue;
    const wy = dy ? fy : 1 - fy;

    for (let dx = 0; dx < 2; dx++) {
      const sx = x0 + dx;
      if (sx < 0 || sx >= image.width) continue;
      const weight = wy * (dx ? fx : 1 - fx);
      if (weight === 0) continue;

      const offset = (sy * image.width + sx) * image.channels;
      r += weight * image.data[offset]!;
      g += weight * image.data[offset + 1]!;
      b += weight * image.data[offset + 2]!;
      coverage += weight;
    }
  }

  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), coverage };
}
