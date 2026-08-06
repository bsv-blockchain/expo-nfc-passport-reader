import { Asset } from 'expo-asset';
import { InferenceSession, Tensor } from 'onnxruntime-react-native';

import { flipHorizontal } from './faceAlign';

/**
 * SFace face embedding, run on device.
 *
 * The model is OpenCV Zoo's `face_recognition_sface_2021dec` (Apache 2.0) — the same
 * network OpenBiometrics uses server-side, but nothing leaves the phone.
 *
 * The fp32 file is used rather than the smaller int8 one, deliberately. The int8 graph
 * is not a clean integer pipeline: batch-norm was never folded, so it round-trips
 * through float at every one of 27 layers via 56 quantise/dequantise nodes, and it
 * pulls in `com.microsoft` contrib ops. It is not reliably faster, it scores slightly
 * worse on LFW, and — decisively — every published number including the 0.363 threshold
 * was measured on fp32. If size ever forces the issue, `int8bq` is the one to try:
 * weight-only quantisation, standard ops, and equal reported accuracy.
 */

/** Aligned face crop side length the model expects. */
export const FACE_SIZE = 112;

/** Embedding length. Verified from the model's `fc1` output. */
export const EMBEDDING_SIZE = 128;

/** Byte count of the expected model file, to catch a Git LFS pointer (133 bytes). */
const MODEL_BYTES = 38_696_353;

/**
 * Cosine similarity at which OpenCV Zoo's `sface.py` calls two faces a match
 * (`self._threshold_cosine = 0.363`).
 *
 * Documented as the reference point it is. It is **not** used as the decision
 * boundary — see {@link classify}.
 */
export const REFERENCE_THRESHOLD = 0.363;

/**
 * Decision bands.
 *
 * 0.363 was calibrated on LFW: web photo against web photo, same domain. Here a
 * chip-stored DG2 portrait — often small, heavily compressed, sometimes grayscale,
 * printed and rescanned, and up to ten years old — is compared against a live selfie.
 * Cross-domain matching shifts the genuine-pair distribution **down**, so reusing
 * 0.363 unchanged would produce false rejections.
 *
 * These are **placeholders pending calibration on consented real pairs**, which is why
 * an explicit inconclusive band exists rather than a single cut-off.
 */
const MATCH_AT = 0.45;
const NO_MATCH_AT = 0.3;

export type MatchVerdict = 'match' | 'no-match' | 'inconclusive';

export function classify(score: number): MatchVerdict {
  if (score >= MATCH_AT) return 'match';
  if (score <= NO_MATCH_AT) return 'no-match';
  return 'inconclusive';
}

/** What the model reports about itself, surfaced by the self-test. */
export type ModelInfo = {
  inputName: string;
  outputName: string;
  inputShape: readonly (number | string)[];
  sizeBytes: number;
};

let loading: Promise<{ session: InferenceSession; info: ModelInfo }> | null = null;

/**
 * Loads the model once and reuses the session.
 *
 * Loaded **by file path, not by bytes**, for two reasons: it avoids a 38MB allocation
 * on the JS heap, and `onnxruntime-react-native` reads an ArrayBuffer's base pointer
 * while ignoring the view's `byteOffset`, so buffer loading is the less safe path.
 *
 * `downloadAsync()` is required, not optional. On Android a bundled asset resolves to
 * `file:///android_res/raw/...`, which `expo-asset` reports with a null `localUri`
 * because it is not directly openable; `downloadAsync` copies it into the cache and
 * yields a real path that ONNX Runtime can open.
 */
export function loadModel(): Promise<{ session: InferenceSession; info: ModelInfo }> {
  loading ??= (async () => {
    const asset = Asset.fromModule(require('./assets/models/face_recognition_sface_2021dec.onnx'));
    await asset.downloadAsync();

    const uri = asset.localUri ?? asset.uri;
    if (!uri) {
      throw new Error('Could not resolve the face model asset');
    }

    const session = await InferenceSession.create(uri.replace(/^file:\/\//, ''), {
      // CPU deliberately, not CoreML or NNAPI. Those change numerics and can partition
      // the graph differently per device, so iOS and Android would produce different
      // embeddings and a shared threshold would mean different things on each.
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
    });

    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    if (!inputName || !outputName) {
      throw new Error('The face model exposes no inputs or outputs');
    }

    // Assert the contract rather than trusting it. A wrong or truncated model file
    // otherwise produces confident nonsense instead of an error.
    if (inputName !== 'data' || outputName !== 'fc1') {
      throw new Error(
        `Unexpected model interface: input "${inputName}", output "${outputName}". ` +
          'Expected "data" and "fc1" — is this the right model file?'
      );
    }

    return {
      session,
      info: { inputName, outputName, inputShape: [1, 3, FACE_SIZE, FACE_SIZE], sizeBytes: MODEL_BYTES },
    };
  })();
  return loading;
}

/**
 * Runs the model on one aligned face.
 *
 * @param rgb Row-major RGB bytes for a {@link FACE_SIZE}² image.
 * @returns A unit-length embedding, so comparison is a plain dot product.
 */
export async function embed(rgb: Uint8Array): Promise<Float32Array> {
  const pixels = FACE_SIZE * FACE_SIZE;
  if (rgb.length !== pixels * 3) {
    throw new Error(`Expected ${pixels * 3} RGB bytes, received ${rgb.length}`);
  }

  const { session, info } = await loadModel();

  // NCHW planar: every red, then every green, then every blue.
  //
  // Values stay at 0-255 on purpose. The model's own first two nodes are
  // Sub(127.5) then Mul(1/128), so it normalises internally — which is why OpenCV
  // passes scalefactor 1 and mean 0. Dividing by 255 here would feed the network a
  // near-constant ≈ -0.996 for every pixel, and it would then return a near-constant
  // embedding that makes *every* pair score ~0.99. See `assertPlausibleInput`.
  //
  // A standalone array, never a subarray or view: onnxruntime-react-native reads the
  // underlying ArrayBuffer's base pointer and ignores `byteOffset`, so a view would
  // silently feed it the wrong memory.
  const data = new Float32Array(pixels * 3);
  for (let index = 0; index < pixels; index++) {
    data[index] = rgb[index * 3]!;
    data[pixels + index] = rgb[index * 3 + 1]!;
    data[pixels * 2 + index] = rgb[index * 3 + 2]!;
  }

  assertPlausibleInput(data);
  if (data.byteOffset !== 0 || data.byteLength !== data.buffer.byteLength) {
    throw new Error('Input tensor must own its whole buffer');
  }

  const output = await session.run({
    [info.inputName]: new Tensor('float32', data, [1, 3, FACE_SIZE, FACE_SIZE]),
  });

  const raw = output[info.outputName]?.data;
  if (!(raw instanceof Float32Array) || raw.length !== EMBEDDING_SIZE) {
    throw new Error(
      `Expected a ${EMBEDDING_SIZE}-value embedding, got ${
        raw instanceof Float32Array ? raw.length : typeof raw
      }`
    );
  }

  return normalise(raw);
}

/** One face embedded both ways round. */
export type FaceEmbedding = {
  /** The crop as it was captured. */
  asIs: Float32Array;
  /** The crop mirrored left-to-right. */
  mirrored: Float32Array;
  /** Both averaged. Compare with this one. */
  combined: Float32Array;
};

/**
 * Embeds an aligned crop and its mirror image, and averages the two.
 *
 * This exists because "is the capture mirrored?" is unanswerable and shouldn't have to
 * be answered. A mirrored face is geometrically still a face, so the alignment cannot
 * tell; iOS mirrors a front-camera preview but not the photo it takes, so the naive
 * expectation is wrong; and a passport portrait is never mirrored. Averaging the two
 * orientations makes the comparison independent of the question — the same horizontal-flip
 * augmentation the ArcFace family is trained and evaluated with.
 *
 * The cost is one extra inference per face, which is milliseconds. It leaves
 * {@link asIs} and {@link mirrored} available so the question stays *visible*: if the
 * mirrored pairing consistently scored higher, a capture really would be flipped.
 *
 * Note this shifts scores slightly relative to {@link REFERENCE_THRESHOLD}, which was
 * measured without augmentation. One more reason it is documentation, not a boundary.
 */
export async function embedBothWays(rgb: Uint8Array): Promise<FaceEmbedding> {
  const asIs = await embed(rgb);
  const mirrored = await embed(flipHorizontal(rgb, FACE_SIZE, FACE_SIZE));

  const sum = new Float32Array(asIs.length);
  for (let index = 0; index < sum.length; index++) {
    sum[index] = asIs[index]! + mirrored[index]!;
  }

  return { asIs, mirrored, combined: normalise(sum) };
}

/**
 * Catches the pre-normalisation mistake before it can reach the model.
 *
 * The cheapest high-value assertion in the pipeline: 0-1 scaled input is the natural
 * reflex, produces no error, and makes every comparison a false accept while a
 * "same image scores 1.0" test still passes happily.
 */
function assertPlausibleInput(data: Float32Array): void {
  let sum = 0;
  for (const value of data) sum += value;
  const mean = sum / data.length;

  let variance = 0;
  for (const value of data) variance += (value - mean) ** 2;
  const deviation = Math.sqrt(variance / data.length);

  if (!(mean >= 1 && mean <= 254)) {
    throw new Error(
      `Model input mean ${mean.toFixed(3)} is outside 0-255 — has it been normalised twice? ` +
        'The model scales internally; feed raw byte values.'
    );
  }
  if (!(deviation > 5)) {
    throw new Error(
      `Model input is nearly constant (sd ${deviation.toFixed(3)}), so the crop is blank`
    );
  }
}

/**
 * Scales an embedding to unit length.
 *
 * The model's `fc1` output is not normalised, so this is required before comparison.
 * A zero or non-finite vector means the pipeline is broken rather than the face being
 * unusual, and must not be passed off as comparable.
 */
function normalise(vector: Float32Array): Float32Array {
  let sumSquares = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) {
      throw new Error('The face model returned a non-finite embedding');
    }
    sumSquares += value * value;
  }

  const length = Math.sqrt(sumSquares);
  if (!(length > 1e-6)) {
    throw new Error('The face model returned an empty embedding');
  }

  const unit = new Float32Array(vector.length);
  for (let index = 0; index < vector.length; index++) {
    unit[index] = vector[index]! / length;
  }
  return unit;
}

/**
 * Cosine similarity between two embeddings, in `[-1, 1]`.
 *
 * Both are unit length already, so this is their dot product.
 */
export function similarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`Cannot compare embeddings of length ${a.length} and ${b.length}`);
  }
  let total = 0;
  for (let index = 0; index < a.length; index++) {
    total += a[index]! * b[index]!;
  }
  return total;
}
