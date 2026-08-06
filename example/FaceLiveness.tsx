import FaceDetection, { type Face } from '@react-native-ml-kit/face-detection';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { File } from 'expo-file-system';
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
    let uri: string | undefined;
    let keep = false;

    try {
      const photo = await camera.current?.takePictureAsync({
        quality: 0.7,
        shutterSound: false,
      });
      uri = photo?.uri;
      if (!photo?.uri || !photo.width || !photo.height) {
        return false;
      }

      const faces = await FaceDetection.detect(photo.uri, {
        landmarkMode: 'all',
        classificationMode: 'all',
        performanceMode: 'accurate',
      });

      if (!active.current) {
        return false;
      }
      setCaptureAspect(photo.width / photo.height);

      // Report the raw facts every frame. Without this a stall is indistinguishable
      // from a crash, and the cause has to be guessed.
      const biggest = faces[0];
      setDetail(
        `${photo.width}x${photo.height} · ${faces.length} face(s)` +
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

      const problem = frameProblem(faces, photo.width, photo.height);
      if (problem) {
        setHint(PROBLEM_HINTS[problem]);
        return false;
      }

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
          result: { uri: photo.uri, face, imageWidth: photo.width, imageHeight: photo.height },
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
      // The retained best frame is owned by `best`/the caller; everything else goes.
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
