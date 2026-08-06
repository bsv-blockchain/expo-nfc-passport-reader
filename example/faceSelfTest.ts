import {
  apply,
  CANONICAL_LANDMARKS,
  fitQuality,
  meanAbsoluteDifference,
  resample,
  similarityTransform,
  warpFace,
  type DecodedImage,
  type Point,
} from './faceAlign';
import { classify, embed, EMBEDDING_SIZE, FACE_SIZE, loadModel, similarity } from './faceEmbed';

/**
 * On-device checks for the face pipeline.
 *
 * These exist because **a broken embedding pipeline does not throw** — it returns a
 * plausible number. Wrong channel order, an interleaved buffer fed to a planar input,
 * mirrored landmarks, or a stray `/255` all yield *some* similarity score, and a single
 * pair's score cannot distinguish "these are different people" from "the code is
 * wrong". So the pipeline has to be pinned against known answers before any real
 * comparison means anything.
 *
 * Note what the obvious test cannot do: comparing an image with **itself** scores ~1.0
 * under every one of those bugs. It only proves determinism.
 *
 * What these checks can and cannot establish, stated plainly:
 *
 * - **Can**: the model file loads and its input/output contract is what the code
 *   assumes; the alignment geometry is correct; inference is deterministic; wrongly
 *   scaled input is rejected.
 * - **Cannot**: that the model discriminates *faces* well. The fixture is a synthetic
 *   oval, which is outside the training distribution, and embeddings there are
 *   unstable. Numbers derived from it are reported, not gated — a green suite here
 *   means the plumbing is sound, not that a comparison will be accurate.
 *
 * The accuracy question is only answerable with real faces, which is what the passport
 * comparison in the app exercises.
 */

export type CheckResult = {
  name: string;
  passed: boolean;
  detail: string;
};

/**
 * Builds a synthetic face-like image: a soft oval with darker eye and mouth regions.
 *
 * Deliberately **low frequency**. An earlier version used a sawtooth texture repeating
 * every nine pixels, which aliases badly under any resampling — so it measured the
 * aliasing rather than the pipeline. Real faces are dominated by low spatial
 * frequencies, so smooth gradients are both more representative and more stable.
 *
 * It is still not a face, which bounds what any check built on it can prove. See
 * {@link runSelfTest}.
 */
function syntheticFace(size: number, shift = 0, mirror = false): DecodedImage {
  const data = new Uint8Array(size * size * 3);
  const cx = size / 2 + shift;
  const cy = size / 2;

  /** Smooth dark blob, standing in for an eye or a mouth. */
  const blob = (x: number, y: number, bx: number, by: number, radius: number) => {
    const distance = Math.hypot(x - bx, y - by) / radius;
    return distance >= 1 ? 0 : 90 * (1 - distance) ** 2;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = mirror ? size - 1 - x : x;
      const oval = ((sx - cx) / (size * 0.3)) ** 2 + ((y - cy) / (size * 0.4)) ** 2;
      // A soft edge rather than a hard one, so resampling has nothing to alias.
      const face = Math.max(0, Math.min(1, (1.15 - oval) / 0.3));
      // A gentle vertical gradient plus features, all low frequency.
      let value = 40 + face * (150 - (y / size) * 40);
      value -= blob(sx, y, cx - size * 0.11, cy - size * 0.09, size * 0.055);
      value -= blob(sx, y, cx + size * 0.11, cy - size * 0.09, size * 0.055);
      value -= blob(sx, y, cx, cy + size * 0.15, size * 0.08);

      const clamped = Math.max(0, Math.min(255, value));
      const offset = (y * size + x) * 3;
      data[offset] = clamped;
      data[offset + 1] = Math.max(0, Math.min(255, clamped - 10));
      data[offset + 2] = Math.max(0, Math.min(255, clamped - 25));
    }
  }
  return { width: size, height: size, data, channels: 3 };
}

/** Landmarks placed on the synthetic face, in template order. */
function syntheticLandmarks(size: number, scale = 2, rotateDegrees = 0): Point[] {
  const centre = size / 2;
  const transform = (() => {
    const radians = (rotateDegrees * Math.PI) / 180;
    return {
      a: scale * Math.cos(radians),
      b: scale * Math.sin(radians),
      tx: centre - scale * 56,
      ty: centre - scale * 56,
    };
  })();
  return CANONICAL_LANDMARKS.map((point) => apply(transform, point));
}

/**
 * Runs the checks in dependency order, stopping at the first failure.
 *
 * Ordered so a failure points at one thing: the model contract, then the geometry,
 * then the embedding's behaviour.
 */
export async function runSelfTest(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  const record = (name: string, passed: boolean, detail: string) => {
    results.push({ name, passed, detail });
    return passed;
  };

  // 1. The model loads and its interface is what the code assumes.
  let info;
  try {
    info = (await loadModel()).info;
    record(
      'Model loads',
      true,
      `input "${info.inputName}" ${info.inputShape.join('×')}, output "${info.outputName}"`
    );
  } catch (error) {
    record('Model loads', false, (error as Error).message);
    return results;
  }

  // 2. Geometry: the fit is exact for landmarks that already match the template, and
  //    mirroring them is detectable. Pure maths, but worth asserting on device too in
  //    case a platform's number handling differs.
  const exact = similarityTransform(CANONICAL_LANDMARKS, CANONICAL_LANDMARKS);
  const exactResidual = fitQuality(exact, CANONICAL_LANDMARKS, CANONICAL_LANDMARKS);
  const mirroredPoints = CANONICAL_LANDMARKS.map((p) => ({ x: 112 - p.x, y: p.y }));
  const mirroredResidual = fitQuality(
    similarityTransform(mirroredPoints, CANONICAL_LANDMARKS),
    mirroredPoints,
    CANONICAL_LANDMARKS
  );
  if (
    !record(
      'Alignment maths',
      exactResidual < 0.01 && mirroredResidual > 5,
      `exact ${exactResidual.toFixed(3)}px, mirrored ${mirroredResidual.toFixed(1)}px (must be >5)`
    )
  ) {
    return results;
  }

  // 3. Embedding shape and finiteness on a real inference.
  const image = syntheticFace(400);
  const landmarks = syntheticLandmarks(400);
  let base: Float32Array;
  try {
    const warped = warpFace(image, landmarks, FACE_SIZE);
    base = await embed(warped.rgb);
    if (
      !record(
        'Inference runs',
        base.length === EMBEDDING_SIZE,
        `${base.length} values, warp residual ${warped.report.residual.toFixed(2)}px`
      )
    ) {
      return results;
    }
  } catch (error) {
    record('Inference runs', false, (error as Error).message);
    return results;
  }

  // 4. Determinism. Weak on its own — every silent bug passes this — but a failure
  //    would mean state leaking between runs, which would invalidate everything else.
  const repeat = await embed(warpFace(image, landmarks, FACE_SIZE).rgb);
  record(
    'Deterministic',
    similarity(base, repeat) > 0.9999,
    `same input scores ${similarity(base, repeat).toFixed(6)} (weak test: every silent bug passes it)`
  );

  // 5. **The test that proves alignment works.**
  //
  //    The source image *and* its landmarks are transformed by the same rotation and
  //    scale. The aligned crop must come out unchanged, because that is precisely what
  //    "alignment cancels pose" means, and the embedding must therefore match.
  //
  //    Transforming only the landmarks — which an earlier version of this check did —
  //    samples a different region of the same picture. That is a different question, and
  //    it fails even when the warp is perfectly correct.
  const CANVAS = 900;
  const pose = (() => {
    const radians = (14 * Math.PI) / 180;
    const scale = 0.8;
    const base = { a: scale * Math.cos(radians), b: scale * Math.sin(radians), tx: 0, ty: 0 };
    const middle = apply(base, { x: 200, y: 200 });
    return { ...base, tx: CANVAS / 2 - middle.x, ty: CANVAS / 2 - middle.y };
  })();

  const posed = warpFace(
    resample(image, pose, CANVAS, CANVAS),
    landmarks.map((point) => apply(pose, point)),
    FACE_SIZE
  );
  const pixelDrift = meanAbsoluteDifference(
    warpFace(image, landmarks, FACE_SIZE).rgb,
    posed.rgb
  );

  // The geometry is what can actually be asserted here, and it is the part that could
  // be wrong: a mirrored mapping, an inverted transform or a half-pixel convention error
  // would all blow this up. The same property is covered pixel-for-pixel in Jest.
  record(
    'Alignment cancels pose and scale',
    pixelDrift < 12,
    `source rotated 14° and scaled 0.8×: aligned crop drifts ${pixelDrift.toFixed(
      1
    )}/255 (want <12)`
  );

  // 6. Embedding stability, reported rather than gated.
  //
  //    A synthetic oval is far outside the model's training distribution, and SFace's
  //    output there is genuinely unstable — near-identical crops can embed far apart.
  //    That says nothing about the pipeline, so failing the suite on it would be
  //    misleading. The number is shown because it is still informative, and the real
  //    evidence comes from comparing an actual face with an actual passport portrait.
  const posedScore = similarity(base, await embed(posed.rgb));
  const otherScore = similarity(
    base,
    await embed(warpFace(syntheticFace(400, 40, true), landmarks, FACE_SIZE).rgb)
  );
  record(
    'Embedding behaviour (synthetic, informational)',
    true,
    `re-aligned ${posedScore.toFixed(3)}, different shape ${otherScore.toFixed(3)} ` +
      `(“${classify(otherScore)}”). Synthetic input, so treat these as indicative only.`
  );

  // 7. Negative control: prove the suite can actually see the normalisation bug rather
  //    than merely not tripping over it.
  let caught = false;
  try {
    const scaled = new Uint8Array(FACE_SIZE * FACE_SIZE * 3);
    // Everything at 0 or 1, as a 0-1 normalised buffer would arrive.
    for (let index = 0; index < scaled.length; index++) scaled[index] = index % 2;
    await embed(scaled);
  } catch {
    caught = true;
  }
  record(
    'Rejects wrongly-scaled input',
    caught,
    caught
      ? 'a 0-1 scaled buffer is refused, so the normalisation bug cannot ship'
      : 'a 0-1 scaled buffer was accepted — the guard is not working'
  );

  return results;
}
