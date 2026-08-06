import type { Face } from '@react-native-ml-kit/face-detection';

import {
  advanceChallenge,
  frameProblem,
  frameQuality,
  missingSignal,
  randomChallenges,
  startChallenge,
  type ChallengeKind,
} from '../liveness';

/** A cooperative, forward-facing, eyes-open, neutral face filling much of the frame. */
function face(overrides: Partial<Face> = {}): Face {
  return {
    frame: { width: 300, height: 300, top: 100, left: 100 },
    rotationX: 0,
    rotationY: 0,
    rotationZ: 0,
    leftEyeOpenProbability: 0.95,
    rightEyeOpenProbability: 0.95,
    smilingProbability: 0.05,
    ...overrides,
  } as Face;
}

/** Feeds a sequence of observations through one challenge and reports completion. */
function run(kind: ChallengeKind, observations: Partial<Face>[]): boolean {
  let state = startChallenge(kind);
  for (const observation of observations) {
    state = advanceChallenge(state, face(observation));
  }
  return state.phase === 'done';
}

const IMAGE = { width: 1000, height: 1000 };

describe('frameProblem', () => {
  it('accepts a good frame', () => {
    expect(frameProblem([face()], IMAGE.width, IMAGE.height)).toBeNull();
  });

  it('rejects an empty frame', () => {
    expect(frameProblem([], IMAGE.width, IMAGE.height)).toBe('no-face');
  });

  it('rejects two faces rather than picking one', () => {
    // With a second face in shot we cannot say whose liveness was proven.
    expect(frameProblem([face(), face()], IMAGE.width, IMAGE.height)).toBe('multiple-faces');
  });

  it('rejects a face too far from the camera to judge', () => {
    const distant = face({ frame: { width: 80, height: 80, top: 0, left: 0 } });
    expect(frameProblem([distant], IMAGE.width, IMAGE.height)).toBe('face-too-small');
  });

  it('rejects a face turned so far away the probabilities are unreliable', () => {
    expect(frameProblem([face({ rotationY: 60 })], IMAGE.width, IMAGE.height)).toBe(
      'face-turned-away'
    );
  });

  it('accepts a face ML Kit could not classify, rather than blocking every challenge', () => {
    // ML Kit computes the probabilities only for a sufficiently prominent, frontal face.
    // Rejecting the frame outright stalled liveness on a face it had genuinely found;
    // each challenge now reports its own missing signal instead.
    const unclassified = face({ smilingProbability: undefined });
    expect(frameProblem([unclassified], IMAGE.width, IMAGE.height)).toBeNull();
  });

  it('accepts a face whose head rotation ML Kit did not report', () => {
    // Undefined rotation used to become NaN, and every comparison against NaN is false —
    // which silently disabled the pose challenges instead of failing visibly.
    const unposed = face({ rotationX: undefined, rotationY: undefined } as Partial<Face>);
    expect(frameProblem([unposed], IMAGE.width, IMAGE.height)).toBeNull();
  });

  it('accepts a face occupying an eighth of the frame, as ML Kit does', () => {
    // A full-resolution selfie is often 3000px on its short side; requiring 20% of that
    // rejected faces the detector was perfectly happy with.
    const modest = face({ frame: { width: 150, height: 150, top: 0, left: 0 } });
    expect(frameProblem([modest], IMAGE.width, IMAGE.height)).toBeNull();
  });
});

describe('missingSignal', () => {
  it('names the signal a challenge cannot proceed without', () => {
    expect(missingSignal('smile', face({ smilingProbability: undefined }))).toMatch(/smile/);
    expect(missingSignal('blink', face({ leftEyeOpenProbability: undefined }))).toMatch(/eye/);
    expect(
      missingSignal('turnLeft', face({ rotationY: undefined } as Partial<Face>))
    ).toMatch(/yaw/);
    expect(missingSignal('nod', face({ rotationX: undefined } as Partial<Face>))).toMatch(
      /pitch/
    );
  });

  it('is null when the needed signal is present', () => {
    expect(missingSignal('smile', face())).toBeNull();
    expect(missingSignal('blink', face())).toBeNull();
    expect(missingSignal('turnLeft', face())).toBeNull();
    expect(missingSignal('nod', face())).toBeNull();
  });

  it('does not care about signals a challenge has no use for', () => {
    // A blink challenge must not be blocked by an unavailable smile probability.
    expect(missingSignal('blink', face({ smilingProbability: undefined }))).toBeNull();
    expect(
      missingSignal('smile', face({ rotationY: undefined } as Partial<Face>))
    ).toBeNull();
  });
});

describe('challenges cannot advance without their signal', () => {
  it('does not complete a smile when the probability is absent', () => {
    // Silently treating absence as 0 would let a challenge complete on no evidence.
    expect(run('smile', [{ smilingProbability: undefined }, { smilingProbability: undefined }])).toBe(
      false
    );
  });

  it('does not complete a turn when the yaw is absent', () => {
    const noYaw = { rotationY: undefined } as Partial<Face>;
    expect(run('turnLeft', [noYaw, noYaw, noYaw])).toBe(false);
  });
});

describe('blink', () => {
  it('completes on open -> shut -> open', () => {
    expect(
      run('blink', [
        {},
        { leftEyeOpenProbability: 0.1, rightEyeOpenProbability: 0.1 },
        { leftEyeOpenProbability: 0.9, rightEyeOpenProbability: 0.9 },
      ])
    ).toBe(true);
  });

  it('does not complete while the eyes stay open — a held photo cannot pass', () => {
    expect(run('blink', [{}, {}, {}, {}])).toBe(false);
  });

  it('does not complete on shut eyes alone', () => {
    expect(run('blink', [{ leftEyeOpenProbability: 0.1, rightEyeOpenProbability: 0.1 }])).toBe(
      false
    );
  });

  it('ignores a one-eyed wink, which is not a blink', () => {
    expect(
      run('blink', [
        {},
        { leftEyeOpenProbability: 0.1, rightEyeOpenProbability: 0.9 },
        { leftEyeOpenProbability: 0.9, rightEyeOpenProbability: 0.9 },
      ])
    ).toBe(false);
  });
});

describe('smile', () => {
  it('completes on smile then relax', () => {
    expect(run('smile', [{}, { smilingProbability: 0.9 }, { smilingProbability: 0.1 }])).toBe(
      true
    );
  });

  it('does not complete for a permanently smiling photo', () => {
    expect(
      run('smile', [{ smilingProbability: 0.9 }, { smilingProbability: 0.9 }])
    ).toBe(false);
  });
});

describe('head pose', () => {
  // ML Kit reports a **negative** rotationY for a turn towards the subject's own left.
  // This sign was measured on a device, because neither ML Kit nor the wrapper documents
  // it — and getting it backwards is invisible in code review: the challenge still looks
  // correct, it just refuses to advance until you turn the way it did not ask.
  const OWN_LEFT = -30;
  const OWN_RIGHT = 30;

  it('turnLeft completes on a turn to the subject own left, then back to centre', () => {
    expect(run('turnLeft', [{}, { rotationY: OWN_LEFT }, { rotationY: 2 }])).toBe(true);
  });

  it('turnLeft does not accept a turn the other way', () => {
    expect(run('turnLeft', [{}, { rotationY: OWN_RIGHT }, { rotationY: 2 }])).toBe(false);
  });

  it('turnRight completes on the opposite rotation', () => {
    expect(run('turnRight', [{}, { rotationY: OWN_RIGHT }, { rotationY: 2 }])).toBe(true);
  });

  it('turnRight does not accept a turn the other way', () => {
    expect(run('turnRight', [{}, { rotationY: OWN_LEFT }, { rotationY: 2 }])).toBe(false);
  });

  it('does not complete for a photo held permanently at an angle', () => {
    expect(
      run('turnLeft', [
        { rotationY: OWN_LEFT },
        { rotationY: OWN_LEFT },
        { rotationY: OWN_LEFT },
      ])
    ).toBe(false);
  });

  it('nod completes on tilt down then return', () => {
    expect(run('nod', [{}, { rotationX: -25 }, { rotationX: 3 }])).toBe(true);
  });
});

describe('randomChallenges', () => {
  it('returns the requested number without repeats', () => {
    const challenges = randomChallenges(3);
    expect(challenges).toHaveLength(3);
    expect(new Set(challenges).size).toBe(3);
  });

  it('never asks for both head turns, which are easy to confuse', () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const challenges = randomChallenges(4);
      const turns = challenges.filter((c) => c === 'turnLeft' || c === 'turnRight');
      expect(turns.length).toBeLessThanOrEqual(1);
    }
  });

  it('varies the order between attempts, so a recording cannot be replayed', () => {
    const orders = new Set(Array.from({ length: 40 }, () => randomChallenges(3).join(',')));
    expect(orders.size).toBeGreaterThan(1);
  });

  it('is deterministic given a seeded random, so the sequence is testable', () => {
    const seeded = () => 0.99;
    expect(randomChallenges(3, seeded)).toEqual(randomChallenges(3, seeded));
  });
});

describe('frameQuality', () => {
  it('prefers a frontal face over a turned one', () => {
    expect(frameQuality(face())).toBeGreaterThan(frameQuality(face({ rotationY: 25 })));
  });

  it('prefers open eyes', () => {
    const shut = face({ leftEyeOpenProbability: 0.05, rightEyeOpenProbability: 0.05 });
    expect(frameQuality(face())).toBeGreaterThan(frameQuality(shut));
  });

  it('prefers a larger face', () => {
    const small = face({ frame: { width: 120, height: 120, top: 0, left: 0 } });
    expect(frameQuality(face())).toBeGreaterThan(frameQuality(small));
  });

  it('prefers a neutral expression, closer to how a passport portrait is taken', () => {
    expect(frameQuality(face())).toBeGreaterThan(frameQuality(face({ smilingProbability: 0.95 })));
  });
});
