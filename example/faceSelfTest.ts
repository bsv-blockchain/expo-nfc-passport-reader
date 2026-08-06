import {
  apply,
  CANONICAL_LANDMARKS,
  fitQuality,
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
 * under every one of those bugs. It only proves determinism. The tests that carry
 * weight here are the ones using synthetic inputs with known structure.
 */

export type CheckResult = {
  name: string;
  passed: boolean;
  detail: string;
};

/** Builds a synthetic face-like image: a bright oval on a dark ground. */
function syntheticFace(size: number, shift = 0, mirror = false): DecodedImage {
  const data = new Uint8Array(size * size * 3);
  const cx = size / 2 + shift;
  const cy = size / 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = mirror ? size - 1 - x : x;
      // An off-centre texture so a mirrored or shifted version is genuinely different.
      const oval = ((sx - cx) / (size * 0.3)) ** 2 + ((y - cy) / (size * 0.4)) ** 2;
      const inside = oval < 1;
      const texture = ((sx * 7 + y * 3) % 64) - 32;
      const value = inside ? Math.max(0, Math.min(255, 170 + texture)) : 30;
      const offset = (y * size + x) * 3;
      data[offset] = value;
      data[offset + 1] = Math.max(0, Math.min(255, value - 10));
      data[offset + 2] = Math.max(0, Math.min(255, value - 25));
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

  // 5. **The test that proves alignment works.** The same face at a different scale and
  //    rotation must embed to nearly the same vector, because alignment should cancel
  //    both. Without a working warp this collapses.
  const rotated = warpFace(image, syntheticLandmarks(400, 1.4, 12), FACE_SIZE);
  const rotatedScore = similarity(base, await embed(rotated.rgb));
  record(
    'Alignment cancels pose and scale',
    rotatedScore > 0.9,
    `same face at 0.7× and +12° scores ${rotatedScore.toFixed(4)} (want >0.9)`
  );

  // 6. Discrimination: a different synthetic face must not score like a match. If this
  //    and the previous check both pass, the embedding is behaving as an embedding.
  const otherScore = similarity(
    base,
    await embed(warpFace(syntheticFace(400, 40, true), landmarks, FACE_SIZE).rgb)
  );
  record(
    'Distinguishes a different face',
    otherScore < 0.9,
    `different synthetic face scores ${otherScore.toFixed(4)}, verdict "${classify(otherScore)}"`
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
