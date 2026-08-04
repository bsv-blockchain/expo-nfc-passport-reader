import { findMrz, type ParsedMrz } from 'expo-nfc-passport-reader';
import { useCallback, useRef, useState } from 'react';
import { Button, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useCameraDevice, useCameraPermission } from 'react-native-vision-camera';
import { Camera } from 'react-native-vision-camera-text-recognition';

/**
 * Live-frame MRZ scanner.
 *
 * Uses the same ML Kit Latin recogniser as the still-capture scanner — there is
 * no free OCR-B-trained model for React Native — but processes camera frames
 * directly instead of round-tripping a JPEG through disk. That buys roughly an
 * order of magnitude more samples per second, and volume is what makes an
 * imperfect recogniser workable when every candidate is check-digit validated.
 *
 * Frames that fail their check digits are not discarded outright: each is kept as
 * a vote, and character-level consensus across frames is retried. OCR noise is
 * largely independent between frames, so it cancels.
 */
export function MrzScannerLive({
  onFound,
  onCancel,
}: {
  onFound: (mrz: ParsedMrz) => void;
  onCancel: () => void;
}) {
  const { hasPermission, requestPermission } = useCameraPermission();
  const device = useCameraDevice('back');

  const settled = useRef(false);
  const votes = useRef<string[]>([]);
  const [frames, setFrames] = useState(0);
  const [message, setMessage] = useState('Hold the data page in view.');
  const [lastText, setLastText] = useState('');

  const accept = useCallback(
    (mrz: ParsedMrz) => {
      if (settled.current) return;
      settled.current = true;
      onFound(mrz);
    },
    [onFound]
  );

  const onText = useCallback(
    (data: unknown) => {
      if (settled.current) return;

      // The wrapper hands back either a string or an array of blocks depending
      // on mode; normalise both shapes rather than trusting one.
      const text = Array.isArray(data)
        ? data.map((block: { resultText?: string }) => block?.resultText ?? '').join('\n')
        : String(data ?? '');
      if (!text) return;

      setFrames((count) => count + 1);
      setLastText(text.slice(0, 400));

      const mrz = findMrz(text);
      if (mrz?.valid) {
        accept(mrz);
        return;
      }

      // Keep the best-looking rows as votes for consensus.
      for (const line of candidateLines(text)) {
        votes.current.push(line);
      }
      // Bound memory; recent frames are the relevant ones anyway.
      if (votes.current.length > 400) {
        votes.current = votes.current.slice(-400);
      }

      const consensus = consensusOf(votes.current);
      if (consensus) {
        const merged = findMrz(consensus);
        if (merged?.valid) {
          setMessage('Resolved by combining frames.');
          accept(merged);
          return;
        }
      }

      setMessage(
        mrz
          ? `Partial read (${mrz.failedChecks.join(', ')}) — holding for consensus…`
          : 'Looking for the code rows…'
      );
    },
    [accept]
  );

  if (!hasPermission) {
    return (
      <View style={styles.centered}>
        <Text style={styles.centeredText}>Camera access is needed to scan the MRZ.</Text>
        <Button title="Grant camera access" onPress={requestPermission} />
        <Button title="Enter manually instead" onPress={onCancel} />
      </View>
    );
  }

  if (!device) {
    return (
      <View style={styles.centered}>
        <Text style={styles.centeredText}>No back camera available on this device.</Text>
        <Button title="Enter manually instead" onPress={onCancel} />
      </View>
    );
  }

  return (
    <View style={styles.fill}>
      <View style={styles.cameraArea}>
        <Camera
          style={StyleSheet.absoluteFill}
          device={device}
          isActive
          mode="recognize"
          options={{ language: 'latin' }}
          callback={onText}
        />

        <View style={[StyleSheet.absoluteFill, styles.overlay]} pointerEvents="none">
          <View style={styles.pageGuide}>
            <View style={styles.mrzBand}>
              <Text style={styles.bandLabel}>line up the two code rows here</Text>
            </View>
          </View>
          <View style={styles.messageBox}>
            <Text style={styles.message}>{message}</Text>
            <Text style={styles.hint}>Live frames — {frames} processed</Text>
          </View>
        </View>
      </View>

      <View style={styles.controls}>
        {/* What the recogniser is actually returning, so a framing problem is
            distinguishable from a recognition problem. Live frames have no
            captured file to show, so this is text only. */}
        <Text style={styles.recognised} numberOfLines={4}>
          {lastText || '(nothing recognised yet)'}
        </Text>

        <Text style={styles.tip}>
          Keep the passport flat in even light. Frames are read continuously and combined, so holding
          steady for a second or two helps more than repositioning.
        </Text>
        <Pressable style={styles.cancel} onPress={onCancel}>
          <Text style={styles.cancelText}>Enter values manually</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Rows that plausibly belong to an MRZ, normalised to the MRZ alphabet. */
function candidateLines(text: string): string[] {
  return text
    .replace(/«/g, '<<')
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\s+/g, '').toUpperCase())
    .filter((line) => line.length >= 28 && line.length <= 46)
    .filter((line) => line.replace(/[^A-Z0-9<]/g, '').length / line.length >= 0.9);
}

/**
 * Character-level majority vote across observations of the same row.
 *
 * Rows are grouped by length, since MRZ formats are fixed width, and each
 * position takes the most frequently seen character. Independent OCR noise
 * cancels: a character misread in a minority of frames loses the vote.
 *
 * Returns the voted rows joined, or null if there is not yet enough evidence.
 */
function consensusOf(lines: string[]): string | null {
  const byLength = new Map<number, string[]>();
  for (const line of lines) {
    const group = byLength.get(line.length) ?? [];
    group.push(line);
    byLength.set(line.length, group);
  }

  const voted: string[] = [];
  for (const [length, group] of [...byLength.entries()].sort((a, b) => b[1].length - a[1].length)) {
    // Two observations cannot outvote each other usefully.
    if (group.length < 3) continue;

    let row = '';
    for (let index = 0; index < length; index++) {
      const counts = new Map<string, number>();
      for (const line of group) {
        const character = line[index]!;
        counts.set(character, (counts.get(character) ?? 0) + 1);
      }
      const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      row += best ? best[0] : '<';
    }
    voted.push(row);
  }

  return voted.length > 0 ? voted.join('\n') : null;
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: '#000' },
  cameraArea: { flex: 1, position: 'relative', overflow: 'hidden' },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  centeredText: { textAlign: 'center' },
  overlay: { alignItems: 'center', justifyContent: 'center', padding: 16, gap: 14 },
  pageGuide: {
    width: '94%',
    aspectRatio: 1.42,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.85)',
    borderRadius: 8,
    justifyContent: 'flex-end',
  },
  mrzBand: {
    height: '20%',
    margin: 6,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: '#ffd60a',
    borderRadius: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bandLabel: { color: '#ffd60a', fontSize: 11, fontWeight: '600' },
  messageBox: { backgroundColor: 'rgba(0,0,0,0.6)', padding: 10, borderRadius: 6, gap: 2 },
  message: { color: '#fff', textAlign: 'center' },
  hint: { color: '#bbb', fontSize: 11, textAlign: 'center' },
  controls: { padding: 20, gap: 12, backgroundColor: '#fff' },
  tip: { fontSize: 12, color: '#555' },
  recognised: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 8,
    color: '#333',
  },
  cancel: { paddingVertical: 12, alignItems: 'center' },
  cancelText: { color: '#0a84ff', fontSize: 16 },
});
