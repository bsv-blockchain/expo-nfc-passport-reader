import {
  classify,
  embedBothWays,
  REFERENCE_THRESHOLD,
  similarity,
  type MatchVerdict,
} from './faceEmbed';
import { FacePrepError, prepareFace, type PreparedFace } from './faceImage';

/**
 * Compares a live capture against the passport portrait, entirely on device.
 *
 * The result deliberately carries the score and the per-image diagnostics rather than
 * just a verdict. A face comparison is a measurement with a wide error bar, and a bare
 * "match" hides which of the two crops was poor, how well the landmarks fitted, and how
 * far from the decision boundary the answer fell.
 */

export type ComparisonSide = {
  previewUri: string;
  /** Landmark fit residual in aligned pixels. Under ~2 is good. */
  residual: number;
  /** Scale applied to reach 112px. Above 1 means the source face was small. */
  scale: number;
  /** Head roll the alignment had to undo, in degrees. */
  roll: number;
};

export type Comparison = {
  /** Cosine similarity in [-1, 1]. Report this, not just the verdict. */
  score: number;
  verdict: MatchVerdict;
  /** OpenCV Zoo's LFW-calibrated figure, for context only. */
  referenceThreshold: number;
  /**
   * The same comparison with the live crop each way round, before the two were averaged.
   *
   * Kept visible rather than hidden: if `mirrored` were reliably the higher of the two,
   * the capture orientation really would disagree with the passport photograph, and the
   * pipeline should be changed rather than papered over.
   */
  orientation: { asCaptured: number; mirrored: number };
  passport: ComparisonSide;
  live: ComparisonSide;
};

/**
 * Aligns one side, naming it in any failure.
 *
 * The two sides fail for quite different reasons — a chip portrait is small and often
 * grayscale, a live capture can be badly lit or off-centre — so "which image" is the
 * first thing worth knowing, and the stage message alone is gone by the time the error
 * is shown.
 */
async function align(
  which: string,
  source: { uri: string } | { base64: string }
): Promise<PreparedFace> {
  try {
    return await prepareFace(source);
  } catch (error) {
    if (error instanceof FacePrepError) {
      throw new FacePrepError(`${which}: ${error.message}`);
    }
    throw error;
  }
}

function describe(prepared: PreparedFace): ComparisonSide {
  return {
    previewUri: prepared.previewUri,
    residual: prepared.report.residual,
    scale: prepared.report.scale,
    roll: prepared.report.roll,
  };
}

/**
 * Embeds both faces and compares them.
 *
 * @param passportBase64 The DG2 portrait, as the library returns it.
 * @param liveUri A file URI for the frame captured during the liveness check.
 * @throws {FacePrepError} if either image cannot be aligned. Failing is correct here —
 *   a bad alignment would otherwise produce a low score indistinguishable from two
 *   genuinely different people.
 */
export async function compareFaces(
  passportBase64: string,
  liveUri: string,
  /**
   * Called as each stage begins.
   *
   * Reported because these stages take seconds on a phone — decoding JPEG in pure JS,
   * then two inferences — and without it a slow stage is indistinguishable from a hang.
   */
  onStage: (stage: string) => void = () => {}
): Promise<Comparison> {
  // Sequential rather than parallel: both hold decoded bitmaps and run inference, and
  // the phone has less memory headroom than the convenience is worth.
  onStage('Aligning the passport portrait');
  const passport = await align('passport portrait', { base64: passportBase64 });

  onStage('Aligning the live capture');
  const live = await align('live capture', { uri: liveUri });

  onStage('Embedding both faces');
  const passportFace = await embedBothWays(passport.rgb);
  const liveFace = await embedBothWays(live.rgb);

  const score = similarity(passportFace.combined, liveFace.combined);

  return {
    score,
    verdict: classify(score),
    referenceThreshold: REFERENCE_THRESHOLD,
    // Both against the passport as it is: a chip portrait is never mirrored, so it is
    // the fixed reference the live capture's orientation is measured against.
    orientation: {
      asCaptured: similarity(passportFace.asIs, liveFace.asIs),
      mirrored: similarity(passportFace.asIs, liveFace.mirrored),
    },
    passport: describe(passport),
    live: describe(live),
  };
}
