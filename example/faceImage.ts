import FaceDetection, { type Face } from '@react-native-ml-kit/face-detection';
import { File, Paths } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { decode } from 'jpeg-js';

import {
  orderLandmarks,
  warpFace,
  type DecodedImage,
  type NamedLandmarks,
  type Point,
  type WarpReport,
} from './faceAlign';
import { FACE_SIZE } from './faceEmbed';
import { encodePng } from './png';

/**
 * Turns an image into an aligned face crop ready for the embedding model.
 *
 * Two constraints shape this pipeline, both discovered rather than assumed:
 *
 * **EXIF orientation.** ML Kit reads EXIF and returns landmarks in *display* space; the
 * pure-JS JPEG decoder reads raw pixels and ignores EXIF. On any camera capture with a
 * rotation tag the two coordinate spaces disagree, the warp samples the wrong region,
 * and — worst of all — the landmark fit still looks perfect, because the constellation
 * is internally consistent. So every image is first re-encoded through
 * `expo-image-manipulator`, which bakes orientation into the pixels on both platforms.
 * Both consumers then see the same thing.
 *
 * **Decoder cost.** `jpeg-js` is pure JS on an interpreter, so decoding a full camera
 * frame would take seconds and allocate tens of megabytes. Instead the face is located
 * natively first and only a crop around it is decoded. The crop is geometrically exact,
 * so unlike a resize it introduces no cross-platform difference.
 */

/** An aligned face, plus everything needed to judge whether to trust it. */
export type PreparedFace = {
  /** Row-major RGB for the 112×112 aligned crop. */
  rgb: Uint8Array;
  report: WarpReport;
  /** The aligned crop as a PNG file, for display and for re-detection. */
  previewUri: string;
  /** ML Kit's detection, on the orientation-baked image. */
  face: Face;
};

/** Why an image could not be prepared. */
export class FacePrepError extends Error {}

/** Long edge above which the image is downscaled before detection. */
const MAX_LONG_EDGE = 1600;

/** How much wider than the detected face box to crop, as a multiplier. */
const ROI_MARGIN = 1.9;

/** Fit residual, in output pixels, above which the landmarks are not believable. */
const MAX_RESIDUAL = 5;

/** Fraction of the aligned crop that may fall outside the source. */
const MAX_OUT_OF_BOUNDS = 0.05;

let counter = 0;
function cachePath(extension: string): string {
  counter += 1;
  return new File(Paths.cache, `face-${Date.now()}-${counter}.${extension}`).uri;
}

/** Deletes a temp file, ignoring failures. */
export function discardFile(uri?: string): void {
  if (!uri) return;
  try {
    new File(uri).delete();
  } catch {
    // Already gone, or outside our sandbox.
  }
}

/**
 * Writes a base64 JPEG to a file.
 *
 * Needed because the passport portrait arrives as base64 in memory while every image
 * API here — ML Kit, the manipulator, the decoder — works on files.
 */
export async function base64ToFile(base64: string): Promise<string> {
  const file = new File(cachePath('jpg'));
  file.create({ overwrite: true });
  // The typings for the native File class are stubs, so this call is not visible to
  // TypeScript even though it exists.
  (file as unknown as { write: (data: string, options: { encoding: string }) => void }).write(
    base64,
    { encoding: 'base64' }
  );
  return file.uri;
}

/**
 * Re-encodes an image so EXIF orientation is baked into the pixel data, optionally
 * shrinking it so the pure-JS decoder is not handed a 12-megapixel frame.
 */
async function bakeOrientation(uri: string): Promise<{ uri: string; width: number; height: number }> {
  const context = ImageManipulator.manipulate(uri);
  const first = await context.renderAsync();

  // Only resize when it is actually needed: a resize resamples, and the two platforms
  // do not use identical filters, so skipping it keeps the common path deterministic.
  const longEdge = Math.max(first.width, first.height);
  if (longEdge > MAX_LONG_EDGE) {
    const scale = MAX_LONG_EDGE / longEdge;
    const resized = ImageManipulator.manipulate(uri);
    resized.resize({
      width: Math.round(first.width * scale),
      height: Math.round(first.height * scale),
    });
    const rendered = await resized.renderAsync();
    const saved = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.95 });
    return { uri: saved.uri, width: saved.width, height: saved.height };
  }

  const saved = await first.saveAsync({ format: SaveFormat.JPEG, compress: 0.95 });
  return { uri: saved.uri, width: saved.width, height: saved.height };
}

/** Decodes a JPEG file to RGB. */
async function decodeJpeg(uri: string): Promise<DecodedImage> {
  const bytes = await new File(uri).bytes();

  const decoded = decode(bytes, {
    // Without this the decoder reaches for `Buffer`, which React Native lacks, and
    // throws. Its own error message even says so.
    useTArray: true,
    // Three channels rather than four: a quarter less memory, and it matches what the
    // warp expects.
    formatAsRGBA: false,
    // Fail fast on an implausibly large image instead of exhausting memory.
    maxResolutionInMP: 40,
    maxMemoryUsageInMB: 256,
  });

  const channels = decoded.data.length / (decoded.width * decoded.height);
  if (channels === 3 || channels === 4) {
    return {
      width: decoded.width,
      height: decoded.height,
      data: decoded.data as unknown as Uint8Array,
      channels,
    };
  }

  if (channels === 1) {
    // Some chip portraits are grayscale. Expand so downstream code has one shape to
    // handle. (Worth knowing: grayscale sources also tend to score lower.)
    const source = decoded.data as unknown as Uint8Array;
    const expanded = new Uint8Array(decoded.width * decoded.height * 3);
    for (let index = 0; index < source.length; index++) {
      expanded[index * 3] = source[index]!;
      expanded[index * 3 + 1] = source[index]!;
      expanded[index * 3 + 2] = source[index]!;
    }
    return { width: decoded.width, height: decoded.height, data: expanded, channels: 3 };
  }

  throw new FacePrepError(`Unsupported JPEG with ${channels} channels per pixel`);
}

/** Pulls the five landmarks the alignment needs out of an ML Kit detection. */
function namedLandmarks(face: Face): NamedLandmarks {
  const marks = face.landmarks;
  const required = ['leftEye', 'rightEye', 'noseBase', 'mouthLeft', 'mouthRight'] as const;
  const missing = required.filter((name) => !marks?.[name]?.position);
  if (!marks || missing.length > 0) {
    throw new FacePrepError(
      `Face detected but landmarks are missing (${missing.join(', ') || 'none returned'}). ` +
        'Was landmarkMode enabled?'
    );
  }
  return {
    leftEye: marks.leftEye.position,
    rightEye: marks.rightEye.position,
    noseBase: marks.noseBase.position,
    mouthLeft: marks.mouthLeft.position,
    mouthRight: marks.mouthRight.position,
  };
}

/**
 * Locates, aligns and packages the single face in an image.
 *
 * @param source Either `{ uri }` for a file, or `{ base64 }` for the passport portrait.
 * @throws {FacePrepError} when there is no usable single face, or when the alignment is
 *   not trustworthy — a bad alignment must fail loudly rather than yield a low score
 *   that looks like a genuine mismatch.
 */
export async function prepareFace(
  source: { uri: string } | { base64: string }
): Promise<PreparedFace> {
  const temporaries: string[] = [];

  try {
    const original = 'uri' in source ? source.uri : await base64ToFile(source.base64);
    if ('base64' in source) {
      temporaries.push(original);
    }

    const baked = await bakeOrientation(original);
    temporaries.push(baked.uri);

    const faces = await FaceDetection.detect(baked.uri, {
      landmarkMode: 'all',
      classificationMode: 'none',
      performanceMode: 'accurate',
    });

    if (faces.length === 0) {
      throw new FacePrepError('No face found in the image');
    }
    // Largest face wins, but a close runner-up is ambiguous: a selfie that also
    // contains the passport's printed photo is a realistic way to get two.
    const sorted = [...faces].sort(
      (a, b) => b.frame.width * b.frame.height - a.frame.width * a.frame.height
    );
    const face = sorted[0]!;
    const runnerUp = sorted[1];
    if (runnerUp) {
      const ratio =
        (runnerUp.frame.width * runnerUp.frame.height) / (face.frame.width * face.frame.height);
      if (ratio > 0.4) {
        throw new FacePrepError('More than one prominent face in the image');
      }
    }

    const marks = namedLandmarks(face);

    // Crop a generous box around the face so the decoder handles thousands of pixels
    // rather than millions. Cropping is exact — no resampling, so no platform drift.
    const halfWidth = (face.frame.width * ROI_MARGIN) / 2;
    const halfHeight = (face.frame.height * ROI_MARGIN) / 2;
    const centreX = face.frame.left + face.frame.width / 2;
    const centreY = face.frame.top + face.frame.height / 2;
    const originX = Math.max(0, Math.round(centreX - halfWidth));
    const originY = Math.max(0, Math.round(centreY - halfHeight));
    const width = Math.min(baked.width - originX, Math.round(halfWidth * 2));
    const height = Math.min(baked.height - originY, Math.round(halfHeight * 2));

    let decoded: DecodedImage;
    let offset: Point;
    if (width > 32 && height > 32) {
      const context = ImageManipulator.manipulate(baked.uri);
      context.crop({ originX, originY, width, height });
      const rendered = await context.renderAsync();
      const roi = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.95 });
      temporaries.push(roi.uri);
      decoded = await decodeJpeg(roi.uri);
      offset = { x: originX, y: originY };
    } else {
      // Degenerate box: fall back to the whole (already bounded) image.
      decoded = await decodeJpeg(baked.uri);
      offset = { x: 0, y: 0 };
    }

    // Landmarks are in baked-image space; shift them into the crop's space.
    const landmarks = orderLandmarks(marks).map((point) => ({
      x: point.x - offset.x,
      y: point.y - offset.y,
    }));

    const { rgb, report } = warpFace(decoded, landmarks, FACE_SIZE);

    // Refuse an untrustworthy alignment rather than returning a misleading score.
    if (report.residual > MAX_RESIDUAL) {
      throw new FacePrepError(
        `Landmarks do not fit a face (residual ${report.residual.toFixed(1)}px). ` +
          'This usually means the landmarks are mirrored or the image is not a face.'
      );
    }
    if (report.outOfBounds > MAX_OUT_OF_BOUNDS) {
      throw new FacePrepError(
        `The face is too close to the edge of the image (${Math.round(
          report.outOfBounds * 100
        )}% of the crop is outside it)`
      );
    }

    // Keep the aligned crop as a real file: it is both the most useful thing to look at
    // when something is off, and re-detectable for a numeric alignment check.
    const previewUri = cachePath('png');
    const preview = new File(previewUri);
    preview.create({ overwrite: true });
    (preview as unknown as { write: (data: Uint8Array) => void }).write(
      encodePng(rgb, FACE_SIZE, FACE_SIZE)
    );

    return { rgb, report, previewUri, face };
  } finally {
    for (const uri of temporaries) {
      discardFile(uri);
    }
  }
}
