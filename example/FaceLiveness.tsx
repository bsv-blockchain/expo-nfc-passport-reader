import FaceDetection, { type Face } from '@react-native-ml-kit/face-detection';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Button,
  Platform,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {
  advanceChallenge,
  CHALLENGE_PROMPTS,
  frameProblem,
  frameQuality,
  missingSignal,
  randomChallenges,
  startChallenge,
  type ChallengeState,
  type FrameProblem,
} from './liveness';

/** The frame chosen to compare against the passport portrait. */
export type LivenessResult = {
  /** File URI of the best frame. The caller owns it and must delete it. */
  uri: string;
  /** ML Kit's detection for that frame, including the 5 landmarks for alignment. */
  face: Face;
  imageWidth: number;
  imageHeight: number;
};

/** Human-readable guidance for a frame we could not judge. */
const PROBLEM_HINTS: Record<FrameProblem, string> = {
  'no-face': 'No face detected — centre your face in the frame.',
  'multiple-faces': 'More than one face in shot. Only you should be visible.',
  'face-too-small': 'Move closer to the camera.',
  'face-turned-away': 'Look towards the camera.',
};

/**
 * Long edge to reduce captures to before detection.
 *
 * A full-resolution selfie is ~12MP, which is far more than the detector needs and slow
 * to move around. It also keeps every frame well inside ML Kit's limits.
 */
const DETECT_LONG_EDGE = 1200;

/** Consecutive faceless frames before the permissive probe runs, once. */
const PROBE_AFTER_MISSES = 5;

/**
 * Re-encodes a capture so EXIF orientation is baked into the pixels, and shrinks it.
 *
 * This is not optional. `[UIImage imageWithData:]` carries EXIF orientation into the
 * `UIImage`, and ML Kit's detector is not rotation-invariant — a sideways or mirrored
 * front-camera frame yields **no face at all**, which is exactly what was happening.
 * `ImageManipulator` applies its orientation transformer unconditionally on iOS and goes
 * through Glide on Android, so afterwards the pixels are upright either way.
 *
 * The result is also what gets handed on for the comparison, so both paths see the same
 * upright image.
 */
async function normaliseCapture(
  uri: string,
  width: number,
  height: number
): Promise<{ uri: string; width: number; height: number }> {
  const context = ImageManipulator.manipulate(uri);
  const longEdge = Math.max(width, height);
  if (longEdge > DETECT_LONG_EDGE) {
    const scale = DETECT_LONG_EDGE / longEdge;
    context.resize({ width: Math.round(width * scale), height: Math.round(height * scale) });
  }
  const rendered = await context.renderAsync();
  const saved = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.9 });
  return { uri: saved.uri, width: saved.width, height: saved.height };
}

/** Formats a value ML Kit may not have computed. */
function fmt(value: number | undefined, digits = 0): string {
  return Number.isFinite(value) ? (value as number).toFixed(digits) : '—';
}

/** Deletes a temp capture, ignoring failures — cleanup must never break a scan. */
function discard(uri?: string) {
  if (!uri) return;
  try {
    new File(uri).delete();
  } catch {
    // Already gone, or outside our sandbox.
  }
}

/**
 * Active liveness check.
 *
 * Prompts a randomised sequence of challenges and watches ML Kit's per-frame
 * classification to confirm each was actually performed. See `liveness.ts` for why
 * every challenge requires a transition rather than a single frame's value.
 *
 * Camera scaffolding is deliberately the same as `MrzScanner`: the aspect-ratio
 * pinning, the overlay-as-sibling, `animateShutter={false}` and the capture loop all
 * exist there for reasons discovered on device, and are not worth rediscovering.
 */
export function FaceLiveness({
  onPassed,
  onCancel,
}: {
  onPassed: (result: LivenessResult) => void;
  onCancel: () => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const camera = useRef<CameraView>(null);
  const active = useRef(true);

  const [ready, setReady] = useState(false);
  const [captureAspect, setCaptureAspect] = useState<number | null>(null);
  const [frames, setFrames] = useState(0);
  const [hint, setHint] = useState('Hold your phone at eye level.');
  /** What the detector actually returned, so a stall is diagnosable rather than guessed at. */
  const [detail, setDetail] = useState('');

  // Challenge progress.
  //
  // The ref is the source of truth for the capture loop; the state exists only so the
  // prompt re-renders. Reading progress from state instead would be wrong twice over:
  // a `setState` updater does not run synchronously, so completion could not be
  // detected inside the loop, and making the loop depend on the state would tear it
  // down and restart it on every advance.
  const progress = useRef<{ challenges: ChallengeState[]; index: number }>({
    challenges: [],
    index: 0,
  });
  const [display, setDisplay] = useState<{ challenges: ChallengeState[]; index: number }>({
    challenges: [],
    index: 0,
  });

  // Best frame so far. A ref because the capture loop compares against it without
  // needing a re-render, and because it owns a file that must be cleaned up.
  const best = useRef<{ result: LivenessResult; score: number } | null>(null);
  const settled = useRef(false);
  /** Consecutive frames with no face, used to trigger the one-off probe. */
  const misses = useRef(0);
  const [probe, setProbe] = useState('');

  useEffect(() => {
    active.current = true;
    const challenges = randomChallenges().map(startChallenge);
    progress.current = { challenges, index: 0 };
    setDisplay({ challenges, index: 0 });
    return () => {
      active.current = false;
      // Abandoned attempt: do not leak the retained frame.
      if (!settled.current) {
        discard(best.current?.result.uri);
        best.current = null;
      }
    };
  }, []);

  const attempt = useCallback(async (): Promise<boolean> => {
    let rawUri: string | undefined;
    let uri: string | undefined;
    let keep = false;

    try {
      const photo = await camera.current?.takePictureAsync({
        quality: 0.7,
        shutterSound: false,
      });
      rawUri = photo?.uri;
      if (!photo?.uri || !photo.width || !photo.height) {
        return false;
      }

      // Orientation must be baked in before the detector sees it — see normaliseCapture.
      const normalised = await normaliseCapture(photo.uri, photo.width, photo.height);
      uri = normalised.uri;

      const faces = await FaceDetection.detect(normalised.uri, {
        landmarkMode: 'all',
        classificationMode: 'all',
        performanceMode: 'accurate',
      });

      if (!active.current) {
        return false;
      }
      setCaptureAspect(normalised.width / normalised.height);

      // Report the raw facts every frame. Without this a stall is indistinguishable
      // from a crash, and the cause has to be guessed.
      const biggest = faces[0];
      setDetail(
        `raw ${photo.width}x${photo.height} → ${normalised.width}x${normalised.height}` +
          ` · ${faces.length} face(s)` +
          (biggest
            ? ` · box ${Math.round(biggest.frame.width)}px (${(
                (biggest.frame.width / Math.min(photo.width, photo.height)) *
                100
              ).toFixed(0)}% of frame)` +
              ` · yaw ${fmt(biggest.rotationY)} pitch ${fmt(biggest.rotationX)}` +
              ` · eyes ${fmt(biggest.leftEyeOpenProbability, 2)}/${fmt(
                biggest.rightEyeOpenProbability,
                2
              )} smile ${fmt(biggest.smilingProbability, 2)}`
            : '')
      );

      const problem = frameProblem(faces, normalised.width, normalised.height);
      if (problem) {
        setHint(PROBLEM_HINTS[problem]);

        // If nothing is being found at all, probe once with the least demanding options.
        // A face appearing here but not above means the strict options are at fault
        // rather than the image, which is otherwise indistinguishable from outside.
        if (problem === 'no-face') {
          misses.current += 1;
          if (misses.current === PROBE_AFTER_MISSES) {
            const permissive = await FaceDetection.detect(normalised.uri, {
              performanceMode: 'fast',
              minFaceSize: 0.05,
            });
            setProbe(
              permissive.length > 0
                ? `probe: fast mode found ${permissive.length} — the strict options are the problem`
                : 'probe: fast mode also found none — the image is the problem, not the options'
            );
          }
        }
        return false;
      }
      misses.current = 0;

      const face = faces[0]!;

      // If the current challenge's signal is absent, say which one rather than stalling.
      const absent = missingSignal(progress.current.challenges[progress.current.index]?.kind ?? 'blink', face);
      if (absent) {
        setHint(`Cannot read ${absent} — try brighter, even lighting and face the camera.`);
        return false;
      }

      // Retain the best frame seen during the whole attempt, not just at the end:
      // the moment a challenge completes the subject may be mid-blink or turned.
      const score = frameQuality(face);
      if (!best.current || score > best.current.score) {
        discard(best.current?.result.uri);
        best.current = {
          score,
          result: {
            uri: normalised.uri,
            face,
            imageWidth: normalised.width,
            imageHeight: normalised.height,
          },
        };
        keep = true;
      }

      // Advance only the current challenge, so they must be done in the order asked.
      const { challenges, index } = progress.current;
      const current = challenges[index];
      if (!current) {
        return false;
      }

      const advanced = advanceChallenge(current, face);
      if (advanced.phase === current.phase) {
        return false;
      }

      const updated = [...challenges];
      updated[index] = advanced;
      const isLast = index >= updated.length - 1;
      const nextIndex = advanced.phase === 'done' && !isLast ? index + 1 : index;

      progress.current = { challenges: updated, index: nextIndex };
      setDisplay({ challenges: updated, index: nextIndex });

      if (advanced.phase !== 'done') {
        return false;
      }
      if (!isLast) {
        setHint('Good.');
        return false;
      }

      const chosen = best.current;
      if (!chosen) {
        return false;
      }
      settled.current = true;
      onPassed(chosen.result);
      return true;
    } finally {
      // The raw capture is never retained; the normalised one is, when it is the best so
      // far, in which case `best` owns it.
      discard(rawUri);
      if (!keep) {
        discard(uri);
      }
    }
  }, [onPassed]);

  useEffect(() => {
    if (!ready || !permission?.granted) {
      return;
    }

    let cancelled = false;
    (async () => {
      while (!cancelled && active.current && !settled.current) {
        try {
          if (await attempt()) {
            return;
          }
        } catch (error) {
          if (!cancelled) {
            setHint(`Camera error: ${(error as Error).message}`);
          }
        }
        if (!cancelled) {
          setFrames((count) => count + 1);
        }
        // Challenges are human-paced; sampling faster just heats the phone.
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, permission?.granted, attempt]);

  if (!permission) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.centered}>
        <Text style={styles.centeredText}>Camera access is needed for the liveness check.</Text>
        <Button title="Grant camera access" onPress={requestPermission} />
        <Button title="Cancel" onPress={onCancel} />
      </View>
    );
  }

  const current = display.challenges[display.index];

  return (
    <SafeAreaView style={styles.fill}>
      <View style={styles.cameraWrap}>
        <View style={[styles.cameraArea, captureAspect ? { aspectRatio: captureAspect } : null]}>
          {/* No `mirror` prop, deliberately. iOS mirrors the front-camera *preview*, but
              expo-camera leaves the captured photo alone unless asked — its
              CameraPhotoCapture sets `isVideoMirrored` only when `mirror` is set. So the
              capture is a plain photograph, like the passport portrait it is compared
              with. Setting `mirror` here to make the result match the preview would flip
              the face away from the only thing it has to agree with. */}
          <CameraView
            ref={camera}
            style={StyleSheet.absoluteFill}
            facing="front"
            animateShutter={false}
            onCameraReady={() => setReady(true)}
          />

          {/* Sibling, not a child of CameraView — as a child it disappears on the
              first capture. */}
          <View style={[StyleSheet.absoluteFill, styles.overlay]} pointerEvents="none">
            <View style={styles.faceGuide} />
            <View style={styles.promptBox}>
              <Text style={styles.prompt}>
                {current ? CHALLENGE_PROMPTS[current.kind] : 'Starting…'}
              </Text>
              <Text style={styles.step}>
                Step {Math.min(display.index + 1, display.challenges.length)} of{' '}
                {display.challenges.length}
              </Text>
              <Text style={styles.hint}>{hint}</Text>
            </View>
          </View>
        </View>
      </View>

      <View style={styles.controls}>
        <Text style={styles.tip}>
          {ready ? `Checking — ${frames} frame(s)` : 'Starting camera…'}
        </Text>
        <Text style={styles.diagnostic}>{detail || 'no frame analysed yet'}</Text>
        {probe ? <Text style={styles.diagnostic}>{probe}</Text> : null}
        <Text style={styles.tip}>
          A photograph of a face cannot pass: each step needs a real change of
          expression or pose.
        </Text>
        <Pressable style={styles.cancel} onPress={onCancel}>
          <Text style={styles.cancelText}>Cancel</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: '#000' },
  cameraWrap: { flex: 1, justifyContent: 'center', backgroundColor: '#000' },
  cameraArea: {
    width: '100%',
    aspectRatio: 3 / 4,
    position: 'relative',
    overflow: 'hidden',
    alignSelf: 'center',
  },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  centeredText: { textAlign: 'center' },
  overlay: { alignItems: 'center', justifyContent: 'center', padding: 16, gap: 16 },
  faceGuide: {
    width: '62%',
    aspectRatio: 0.78,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.85)',
    borderRadius: 999,
  },
  promptBox: {
    backgroundColor: 'rgba(0,0,0,0.62)',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 8,
    gap: 3,
    alignItems: 'center',
  },
  prompt: { color: '#fff', fontSize: 20, fontWeight: '600' },
  step: { color: '#ffd60a', fontSize: 12 },
  hint: { color: '#ddd', fontSize: 12, textAlign: 'center' },
  controls: { padding: 20, gap: 8, backgroundColor: '#fff' },
  tip: { fontSize: 12, color: '#555' },
  diagnostic: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 9,
    color: '#333',
  },
  cancel: { paddingVertical: 12, alignItems: 'center' },
  cancelText: { color: '#0a84ff', fontSize: 16 },
});
