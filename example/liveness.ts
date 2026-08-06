import type { Face } from '@react-native-ml-kit/face-detection';

/**
 * Active-liveness challenge logic, kept apart from the camera screen so it can be
 * unit tested against synthetic `Face` observations.
 *
 * The point of a challenge is that it cannot be satisfied by a still image. So every
 * challenge requires a **transition through states** over consecutive frames, never a
 * single frame's value: a photo held up to the lens reports one constant expression
 * and one constant head pose forever, and so can never complete a transition.
 *
 * Challenge order is randomised per attempt. A fixed order is replayable with a
 * pre-recorded video of someone blinking then smiling; a random order is not.
 */

export type ChallengeKind = 'blink' | 'smile' | 'turnLeft' | 'turnRight' | 'nod';

/** How many challenges one liveness attempt asks for. */
export const CHALLENGES_PER_ATTEMPT = 3;

/** Thresholds, named so the intent is legible at the call site. */
const EYES_OPEN = 0.6;
const EYES_SHUT = 0.35;
const SMILING = 0.7;
const NOT_SMILING = 0.4;
/** Degrees of head rotation that count as a deliberate turn. */
const TURNED = 20;
const FACING_FORWARD = 10;
/** Degrees of head pitch that count as a deliberate nod. */
const NODDED = 15;

/**
 * Smallest fraction of the frame's shorter side the face may occupy.
 *
 * ML Kit's own `minFaceSize` default is 0.1, so demanding much more than that rejects
 * faces the detector was perfectly happy with. A full-resolution selfie is often
 * 3000px+ on its short side, where 0.2 would require a 600px-wide face.
 */
const MIN_FACE_FRACTION = 0.12;
/** Beyond this much rotation we do not trust the classifier probabilities. */
const MAX_RESTING_ROTATION = 25;

export const CHALLENGE_PROMPTS: Record<ChallengeKind, string> = {
  blink: 'Blink',
  smile: 'Smile',
  turnLeft: 'Slowly turn your head left',
  turnRight: 'Slowly turn your head right',
  nod: 'Tilt your head down',
};

/** Why a frame was unusable, or null when it is fine to evaluate. */
export type FrameProblem = 'no-face' | 'multiple-faces' | 'face-too-small' | 'face-turned-away';

/**
 * Reads a head rotation, treating a missing value as facing forward.
 *
 * The native wrapper only includes `rotationX/Y/Z` when ML Kit reports having computed
 * them. Left as `undefined`, arithmetic yields `NaN`, and every comparison against `NaN`
 * is false — which silently disables the pose challenges and poisons frame scoring.
 */
function rotation(value: number | undefined): number {
  return Number.isFinite(value) ? (value as number) : 0;
}

/**
 * Rejects frames that cannot be judged, before any challenge sees them.
 *
 * Deliberately does **not** require the classification probabilities. ML Kit computes
 * those only for a sufficiently prominent, frontal face, so demanding all of them up
 * front means a face it *did* find blocks every challenge — including ones that do not
 * need them. Each challenge reports its own missing signal instead; see
 * {@link missingSignal}.
 *
 * Two faces is a hard fail rather than "pick the biggest": with a second face in shot we
 * cannot say whose liveness was proven.
 */
export function frameProblem(
  faces: Face[],
  imageWidth: number,
  imageHeight: number
): FrameProblem | null {
  if (faces.length === 0) {
    return 'no-face';
  }
  if (faces.length > 1) {
    return 'multiple-faces';
  }

  const face = faces[0]!;
  const shorterSide = Math.min(imageWidth, imageHeight);
  if (shorterSide > 0 && face.frame.width / shorterSide < MIN_FACE_FRACTION) {
    return 'face-too-small';
  }
  if (
    Math.abs(rotation(face.rotationY)) > MAX_RESTING_ROTATION * 2 ||
    Math.abs(rotation(face.rotationX)) > MAX_RESTING_ROTATION * 2
  ) {
    return 'face-turned-away';
  }
  return null;
}

/**
 * The signal a challenge needs but this frame lacks, or null when it can be evaluated.
 *
 * Surfaced so a stall is explainable — "cannot read your expression" rather than an
 * unmoving progress counter.
 */
export function missingSignal(kind: ChallengeKind, face: Face): string | null {
  switch (kind) {
    case 'blink':
      return face.leftEyeOpenProbability === undefined ||
        face.rightEyeOpenProbability === undefined
        ? 'eye-open probability'
        : null;
    case 'smile':
      return face.smilingProbability === undefined ? 'smile probability' : null;
    case 'turnLeft':
    case 'turnRight':
      return Number.isFinite(face.rotationY) ? null : 'head yaw';
    case 'nod':
      return Number.isFinite(face.rotationX) ? null : 'head pitch';
  }
}

/** Progress of one challenge: it must leave a resting state and then return to it. */
type Phase = 'awaiting-action' | 'action-seen' | 'done';

export type ChallengeState = {
  kind: ChallengeKind;
  phase: Phase;
};

export function startChallenge(kind: ChallengeKind): ChallengeState {
  return { kind, phase: 'awaiting-action' };
}

/**
 * Advances a challenge by one observation.
 *
 * Blink and smile complete on the action itself; the head-pose challenges also
 * require a return towards centre, which stops a tilted photo from satisfying them
 * by simply being held at an angle.
 */
export function advanceChallenge(state: ChallengeState, face: Face): ChallengeState {
  if (state.phase === 'done') {
    return state;
  }
  // Without the signal this challenge depends on, no honest progress can be made.
  if (missingSignal(state.kind, face)) {
    return state;
  }

  const leftEye = face.leftEyeOpenProbability ?? 1;
  const rightEye = face.rightEyeOpenProbability ?? 1;
  const smiling = face.smilingProbability ?? 0;
  const eyesShut = leftEye < EYES_SHUT && rightEye < EYES_SHUT;
  const eyesOpen = leftEye > EYES_OPEN && rightEye > EYES_OPEN;

  switch (state.kind) {
    case 'blink':
      // Open -> shut -> open. Starting from shut eyes would let a blinking video
      // be joined mid-loop, so the open state must be observed first.
      if (state.phase === 'awaiting-action') {
        return eyesShut ? { ...state, phase: 'action-seen' } : state;
      }
      return eyesOpen ? { ...state, phase: 'done' } : state;

    case 'smile':
      if (state.phase === 'awaiting-action') {
        return smiling > SMILING ? { ...state, phase: 'action-seen' } : state;
      }
      // Requiring the smile to relax makes a smiling photo insufficient.
      return smiling < NOT_SMILING ? { ...state, phase: 'done' } : state;

    case 'turnLeft':
    case 'turnRight': {
      // ML Kit reports **negative** rotationY when the head turns towards the subject's
      // own left. Measured on device, not read from a specification: neither ML Kit's
      // headers nor the React Native wrapper state the sign, and assuming it produced a
      // challenge that only advanced when you turned the way it had not asked.
      //
      // The prompts mean the subject's own left and right. That also matches the mirrored
      // selfie preview, where turning to your own left looks like turning towards the
      // left of the screen — the mirroring cancels out, so both readings agree.
      const yaw = rotation(face.rotationY);
      const turned = state.kind === 'turnLeft' ? yaw < -TURNED : yaw > TURNED;
      if (state.phase === 'awaiting-action') {
        return turned ? { ...state, phase: 'action-seen' } : state;
      }
      return Math.abs(yaw) < FACING_FORWARD ? { ...state, phase: 'done' } : state;
    }

    case 'nod': {
      const pitch = rotation(face.rotationX);
      if (state.phase === 'awaiting-action') {
        return pitch < -NODDED ? { ...state, phase: 'action-seen' } : state;
      }
      return Math.abs(pitch) < FACING_FORWARD ? { ...state, phase: 'done' } : state;
    }
  }
}

/**
 * Picks a random challenge sequence, with no repeats and at most one head turn.
 *
 * Two turns in a row is tedious and adds no security, and the pair is easy to
 * confuse when prompted quickly.
 */
export function randomChallenges(
  count = CHALLENGES_PER_ATTEMPT,
  random: () => number = Math.random
): ChallengeKind[] {
  const pool: ChallengeKind[] = ['blink', 'smile', 'nod'];
  pool.push(random() < 0.5 ? 'turnLeft' : 'turnRight');

  // Fisher-Yates, so every ordering is equally likely.
  for (let index = pool.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [pool[index], pool[swap]] = [pool[swap]!, pool[index]!];
  }
  return pool.slice(0, Math.min(count, pool.length));
}

/**
 * Scores a frame's suitability as the one to compare against the passport photo.
 *
 * Wants a large, frontal, eyes-open, neutral face — closest to how a passport
 * portrait is captured, which is what the embedding will be compared with.
 * Higher is better.
 */
export function frameQuality(face: Face): number {
  const frontal =
    1 - Math.min(1, (Math.abs(rotation(face.rotationY)) + Math.abs(rotation(face.rotationX))) / 60);
  const eyes = Math.min(face.leftEyeOpenProbability ?? 0, face.rightEyeOpenProbability ?? 0);
  const neutral = 1 - (face.smilingProbability ?? 0);
  const size = Math.min(1, face.frame.width / 400);

  // Frontality dominates: pose hurts an embedding more than expression does.
  return frontal * 3 + eyes * 2 + size * 2 + neutral;
}
