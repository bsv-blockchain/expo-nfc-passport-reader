import type { Face } from '@react-native-ml-kit/face-detection';

import {
  advanceChallenge,
  frameProblem,
  frameQuality,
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

  it('reports missing classification instead of assuming values', () => {
    const unclassified = face({ smilingProbability: undefined });
    expect(frameProblem([unclassified], IMAGE.width, IMAGE.height)).toBe(
      'missing-classification'
    );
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
  it('turnLeft completes on turn then return to centre', () => {
    expect(run('turnLeft', [{}, { rotationY: 30 }, { rotationY: 2 }])).toBe(true);
  });

  it('turnLeft does not accept a turn the other way', () => {
    expect(run('turnLeft', [{}, { rotationY: -30 }, { rotationY: 2 }])).toBe(false);
  });

  it('turnRight completes on the opposite rotation', () => {
    expect(run('turnRight', [{}, { rotationY: -30 }, { rotationY: 2 }])).toBe(true);
  });

  it('does not complete for a photo held permanently at an angle', () => {
    expect(run('turnLeft', [{ rotationY: 30 }, { rotationY: 30 }, { rotationY: 30 }])).toBe(
      false
    );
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
