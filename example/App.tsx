import {
  addNfcStateChangedListener,
  addTagDiscoveredListener,
  authenticateChip,
  type ChipAuthenticationResult,
  deriveBacCredentials,
  isNfcEnabled,
  isNfcSupported,
  openNfcSettings,
  readPassport,
  stopReading,
  type ParsedMrz,
  type PassportResult,
} from 'expo-nfc-passport-reader';
import { File } from 'expo-file-system';
import { useCallback, useEffect, useState } from 'react';

import { fetchMasterList, type AdoptedMasterList } from './masterList';
import { FaceLiveness, type LivenessResult } from './FaceLiveness';
import { compareFaces, type Comparison } from './faceCompare';
import { FacePrepError } from './faceImage';
import { runSelfTest, type CheckResult } from './faceSelfTest';
import { MrzScanner } from './MrzScanner';
import {
  ActivityIndicator,
  Button,
  Image,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

/**
 * Test harness for expo-nfc-passport-reader.
 *
 * Exercises every public API on one screen. Needs a physical device — there is
 * no NFC on simulators or emulators — and a development build, since this module
 * cannot run in Expo Go.
 *
 * MRZ values are held in component state only and never persisted. Writing them
 * to disk is a real privacy defect, not a convenience: they are the key that
 * decrypts the chip.
 */
export default function App() {
  const [documentNo, setDocumentNo] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [includePhoto, setIncludePhoto] = useState(true);
  const [smallReads, setSmallReads] = useState(false);

  const [supported, setSupported] = useState<boolean | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);

  const [scanning, setScanning] = useState(false);
  const [checkingLiveness, setCheckingLiveness] = useState(false);
  const [liveness, setLiveness] = useState<LivenessResult | null>(null);
  const [selfTesting, setSelfTesting] = useState(false);
  const [selfTest, setSelfTest] = useState<CheckResult[]>([]);
  const [comparing, setComparing] = useState(false);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  /** Stage or error text shown beside the Compare button, where it can be seen. */
  const [compareNote, setCompareNote] = useState('');
  const [masterList, setMasterList] = useState<AdoptedMasterList | null>(null);
  const [fetchingList, setFetchingList] = useState(false);
  const [listNote, setListNote] = useState('');
  const [reading, setReading] = useState(false);
  const [status, setStatus] = useState('Scan the MRZ, or type the values in.');
  const [derived, setDerived] = useState<string | null>(null);
  const [result, setResult] = useState<PassportResult | null>(null);
  const [proof, setProof] = useState<ChipAuthenticationResult | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [events, setEvents] = useState<string[]>([]);

  const logEvent = useCallback((message: string) => {
    setEvents((previous) => [message, ...previous].slice(0, 6));
  }, []);

  const refreshCapabilities = useCallback(async () => {
    setSupported(await isNfcSupported());
    setEnabled(await isNfcEnabled());
  }, []);

  useEffect(() => {
    refreshCapabilities();

    // Both are Android-only and return inert subscriptions on iOS, so there is
    // no platform branch to write here.
    const onTag = addTagDiscoveredListener(() => logEvent('onTagDiscovered'));
    const onState = addNfcStateChangedListener(({ state }) => {
      logEvent(`onNfcStateChanged: ${state}`);
      setEnabled(state === 'on');
    });

    return () => {
      onTag.remove();
      onState.remove();
    };
  }, [logEvent, refreshCapabilities]);

  /** Deletes a retained capture, ignoring failures. */
  const discardFile = (uri: string) => {
    try {
      new File(uri).delete();
    } catch {
      // Already gone.
    }
  };

  /** Clears everything back to a fresh state, for testing repeatedly. */
  const onReset = useCallback(() => {
    setDocumentNo('');
    setBirthDate('');
    setExpiryDate('');
    setResult(null);
    setDerived(null);
    setEvents([]);
    setShowRaw(false);
    setLiveness((previous) => {
      // The capture is a file we own; resetting must not leak it.
      if (previous) discardFile(previous.uri);
      return null;
    });
    setCompareNote('');
    setComparison((previous) => {
      // Same for the two aligned crops the comparison rendered.
      if (previous) {
        discardFile(previous.passport.previewUri);
        discardFile(previous.live.previewUri);
      }
      return null;
    });
    // Back to the list bundled with the app, so a reset really is a clean start.
    // The fetched file stays in the cache; refetching overwrites it.
    setMasterList(null);
    setListNote('');
    setStatus('Scan the MRZ, or type the values in.');
    refreshCapabilities();
  }, [refreshCapabilities]);

  /**
   * Reports the outcome, because the answer is genuinely "no" on some platforms
   * and a button that silently does nothing is indistinguishable from a bug.
   */
  const onOpenSettings = useCallback(async () => {
    const opened = await openNfcSettings();
    setStatus(
      opened
        ? 'Opened the system NFC settings.'
        : 'No NFC settings screen on this platform — iOS does not let NFC be toggled.'
    );
  }, []);

  /** Runs the face-pipeline checks. See faceSelfTest.ts for why they matter. */
  const onSelfTest = useCallback(async () => {
    setSelfTesting(true);
    setSelfTest([]);
    try {
      setSelfTest(await runSelfTest());
    } catch (error) {
      setSelfTest([
        { name: 'Self-test crashed', passed: false, detail: (error as Error).message },
      ]);
    } finally {
      setSelfTesting(false);
    }
  }, []);

  /** Compares the live capture with the passport portrait, on device. */
  const onCompare = useCallback(async () => {
    if (!result?.originalFacePhoto) {
      setCompareNote('No passport portrait — read a passport with images enabled.');
      return;
    }
    if (!liveness) {
      setCompareNote('No live capture — run the liveness check first.');
      return;
    }

    setComparing(true);
    setComparison(null);
    setCompareNote('Starting…');
    try {
      const outcome = await compareFaces(result.originalFacePhoto, liveness.uri, setCompareNote);
      setComparison(outcome);
      setCompareNote('');
      setStatus(`Similarity ${outcome.score.toFixed(3)} — ${outcome.verdict}.`);
    } catch (error) {
      // Reported next to the button, not only in the status line at the top of the
      // screen: with the page scrolled to the comparison, a status update up there is
      // invisible and the button looks like it did nothing.
      //
      // A refused alignment is deliberately not reported as a low score — an
      // untrustworthy crop would be indistinguishable from two different people.
      const message =
        error instanceof FacePrepError
          ? `Could not compare: ${error.message}`
          : `Comparison failed: ${(error as Error).name}: ${(error as Error).message}`;
      setCompareNote(message);
      setStatus(message);
    } finally {
      setComparing(false);
    }
  }, [result, liveness]);

  /** Validates the MRZ input and shows the derived key without any NFC. */
  const onDerive = () => {
    setResult(null);
    try {
      const credentials = deriveBacCredentials({ documentNo, birthDate, expiryDate });
      setDerived(credentials.mrzKey);
      setStatus('MRZ input is valid.');
    } catch (error) {
      setDerived(null);
      setStatus(`Invalid MRZ input: ${(error as Error).message}`);
    }
  };

  /**
   * Fetches and adopts a newer master list.
   *
   * The previous list stays in use unless the new one verifies — a failure here must
   * never leave verification worse off than it was.
   */
  const onFetchMasterList = async () => {
    setFetchingList(true);
    setListNote('');
    try {
      const adopted = await fetchMasterList(setListNote);
      setMasterList(adopted);
      setListNote(
        `Verified: ${adopted.info.certificateCount} certificates, signed by ICAO. Using it from now on.`
      );
    } catch (error) {
      setListNote(`Still using the bundled list: ${(error as Error).message}`);
    } finally {
      setFetchingList(false);
    }
  };

  const onRead = async () => {
    setResult(null);
    setDerived(null);
    setEvents([]);
    setReading(true);
    setStatus(
      Platform.OS === 'android'
        ? 'Hold the document against the back of the phone…'
        : 'Follow the system prompt…'
    );

    try {
      const passport = await readPassport({
        bacKey: { documentNo, birthDate, expiryDate },
        includeImages: includePhoto,
        ...(smallReads ? { maxReadAmount: 0xa0 } : {}),
        // Omitted unless a fetched list has verified, which leaves the library on the
        // list bundled at build time.
        ...(masterList ? { masterListPath: masterList.path } : {}),
      });
      setResult(passport);
      setStatus('Read complete. Check the verdict below.');
    } catch (error) {
      // `code` is stable across platforms; see NfcPassportReaderErrorCode.
      const { code, message } = error as { code?: string; message?: string };
      setStatus(`${code ?? 'ERROR'} — ${message ?? String(error)}`);
    } finally {
      setReading(false);
      refreshCapabilities();
    }
  };

  /**
   * Proof of possession. A verifier would send the challenge; the example makes
   * one up, so the result here proves the chip to this screen only.
   */
  const onAuthenticate = async () => {
    setProof(null);
    setReading(true);
    setStatus(
      Platform.OS === 'android'
        ? 'Hold the document against the back of the phone…'
        : 'Follow the system prompt…'
    );

    try {
      const challenge = Array.from({ length: 8 }, () =>
        Math.floor(Math.random() * 256).toString(16).padStart(2, '0')
      ).join('');
      const chip = await authenticateChip({
        bacKey: { documentNo, birthDate, expiryDate },
        challenge,
        ...(smallReads ? { maxReadAmount: 0xa0 } : {}),
      });
      setProof(chip);
      setStatus(
        chip.activeAuthentication
          ? `Chip signed the challenge. Verified on this phone: ${yesNo(chip.activeAuthentication.verified)}.`
          : 'This chip has no Active Authentication key (DG15): nothing to prove possession with.'
      );
    } catch (error) {
      const { code, message } = error as { code?: string; message?: string };
      setStatus(`${code ?? 'ERROR'} — ${message ?? String(error)}`);
    } finally {
      setReading(false);
      refreshCapabilities();
    }
  };

  const canRead = documentNo.length > 0 && birthDate.length > 0 && expiryDate.length > 0;

  if (checkingLiveness) {
    return (
      <FaceLiveness
        onCancel={() => setCheckingLiveness(false)}
        onPassed={(result) => {
          // Replacing an earlier capture: delete the file it owned.
          setLiveness((previous) => {
            if (previous) discardFile(previous.uri);
            return result;
          });
          setCheckingLiveness(false);
          setStatus('Liveness passed.');
        }}
      />
    );
  }

  if (scanning) {
    return (
      <MrzScanner
        onCancel={() => setScanning(false)}
        onFound={(mrz: ParsedMrz) => {
          // findMrz already verified every check digit, so these values are known
          // good before any NFC session starts.
          setDocumentNo(mrz.bacKey.documentNo);
          setBirthDate(mrz.bacKey.birthDate);
          setExpiryDate(mrz.bacKey.expiryDate);
          setScanning(false);
          const repaired = mrz.repairs.length > 0 ? ` (${mrz.repairs.length} correction(s))` : '';
          setStatus(
            `Scanned ${mrz.format}: ${
              `${mrz.givenNames} ${mrz.surname}`.trim() || 'name not read'
            }${repaired} — check digits verified.`
          );
        }}
      />
    );
  }

  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>NFC Passport Reader</Text>

        <Section title="Device">
          <Row label="NFC hardware" value={tristate(supported)} />
          <Row label="NFC enabled" value={tristate(enabled)} />
          <View style={styles.buttonRow}>
            <Button title="Reset" onPress={onReset} />
            <Button title="Recheck NFC" onPress={refreshCapabilities} />
            {/* Android only: iOS has no NFC settings screen, so the button would
                silently do nothing there and look broken. */}
            {Platform.OS === 'android' ? (
              <Button title="Open NFC settings" onPress={onOpenSettings} />
            ) : null}
          </View>
        </Section>

        <Section title="CSCA master list">
          <Row
            label="In use"
            value={
              masterList
                ? `fetched — ${masterList.info.certificateCount} certificates`
                : 'bundled with the app'
            }
          />
          <Button
            title={fetchingList ? 'Fetching…' : 'Fetch a newer signed list'}
            onPress={onFetchMasterList}
            disabled={fetchingList}
          />
          {listNote ? <Text style={styles.compareNote}>{listNote}</Text> : null}
          <Text style={styles.muted}>
            The bundled list is used until a fetched one verifies. A fetched list must be a
            CMS-signed ICAO `.ml`, checked against the anchor compiled into the library —
            so the server cannot forge one, only withhold updates. No source is configured
            yet: set MASTER_LIST_URL in example/masterList.ts.
          </Text>
        </Section>

        <Section title="MRZ">
          <Button title="Scan MRZ with camera" onPress={() => setScanning(true)} />
          <Field label="Document number" value={documentNo} onChange={setDocumentNo} hint="L898902C3" />
          <Field label="Date of birth" value={birthDate} onChange={setBirthDate} hint="1974-08-12" />
          <Field label="Expiry date" value={expiryDate} onChange={setExpiryDate} hint="2012-04-15" />

          <View style={styles.switchRow}>
            <Text style={styles.label}>Include portrait (DG2)</Text>
            <Switch value={includePhoto} onValueChange={setIncludePhoto} />
          </View>

          {/*
            Read chunk size. Larger is faster: a big DG2 read in small chunks can
            take so many round trips that the NFC session dies before it finishes.
            160 is the most chip-compatible value but the slowest; the library
            defaults to 256 and falls back to 160 automatically if a chip refuses.
          */}
          <View style={styles.switchRow}>
            <Text style={styles.label}>Read chunk: {smallReads ? '160 (slow)' : '256 (default)'}</Text>
            <Switch value={smallReads} onValueChange={setSmallReads} />
          </View>

          <View style={styles.buttonRow}>
            <Button title="Validate only" onPress={onDerive} disabled={!canRead || reading} />
            <Button
              title={reading ? 'Reading…' : 'Read document'}
              onPress={onRead}
              disabled={!canRead || reading}
            />
            <Button title="Authenticate chip" onPress={onAuthenticate} disabled={!canRead || reading} />
            {/* Android only: on iOS the system sheet owns cancellation. */}
            {reading && Platform.OS === 'android' ? (
              <Button title="Cancel" onPress={stopReading} color="#b00" />
            ) : null}
          </View>
        </Section>

        {reading ? <ActivityIndicator style={styles.spinner} /> : null}
        <Text style={styles.status}>{status}</Text>

        {proof ? (
          <Section title="Chip authentication">
            <Text style={styles.mono} selectable>
              {JSON.stringify(
                { ...proof, sod: `<${proof.sod.length} chars>`, dataGroups: elideGroups(proof.dataGroups) },
                null,
                2
              )}
            </Text>
          </Section>
        ) : null}

        {derived ? (
          <Section title="Derived BAC key">
            <Text style={styles.mono}>{derived}</Text>
          </Section>
        ) : null}

        {events.length > 0 ? (
          <Section title="Events (Android only)">
            {events.map((event, index) => (
              <Text key={`${event}-${index}`} style={styles.mono}>
                {event}
              </Text>
            ))}
          </Section>
        ) : null}

        <Section title="Face pipeline self-test">
          {/*
            Run this before trusting any comparison. A broken embedding pipeline
            returns plausible numbers rather than throwing, so the numbers mean
            nothing until these pass.
          */}
          <Button
            title={selfTesting ? 'Running…' : 'Run self-test'}
            onPress={onSelfTest}
            disabled={selfTesting}
          />
          {selfTest.map((check) => (
            <View key={check.name} style={styles.row}>
              <Text style={check.passed ? styles.ok : styles.warn}>
                {check.passed ? '✓' : '✗'} {check.name}
              </Text>
              <Text style={[styles.mono, styles.checkDetail]}>{check.detail}</Text>
            </View>
          ))}
        </Section>

        {result ? (
          <>
            <Verdict result={result} />

            <Section title="Document">
              <Row label="Name" value={`${result.firstName} ${result.lastName}`.trim()} />
              <Row label="Document no." value={result.documentNo} />
              <Row label="Nationality" value={result.nationality} />
              <Row label="Date of birth" value={result.birthDate} />
              <Row label="Expires" value={result.expiryDate} />
              <Row label="Gender" value={result.gender} />
              <Row label="Place of birth" value={result.placeOfBirth ?? '— (DG11 absent)'} />
              <Row label="Identity no." value={result.identityNo ?? '—'} />
            </Section>

            <Section title="Portrait">
              {result.originalFacePhoto ? (
                // Always JPEG on both platforms, so it drops straight into <Image>.
                <Image
                  style={styles.photo}
                  source={{ uri: `data:image/jpeg;base64,${result.originalFacePhoto}` }}
                />
              ) : (
                <Text style={styles.muted}>
                  {includePhoto ? 'No portrait returned.' : 'Not requested.'}
                </Text>
              )}
            </Section>

            <Section title="Liveness">
              {/* Only offered once there is a portrait to compare against. */}
              {result.originalFacePhoto ? (
                <>
                  <Button title="Check liveness" onPress={() => setCheckingLiveness(true)} />
                  {liveness ? (
                    <View style={styles.debugRow}>
                      <Image
                        source={{ uri: liveness.uri }}
                        style={styles.photo}
                        resizeMode="cover"
                      />
                      <View style={styles.debugText}>
                        <Text style={styles.ok}>Liveness passed</Text>
                        <Row
                          label="Head pose"
                          value={`${liveness.face.rotationY.toFixed(0)}° / ${liveness.face.rotationX.toFixed(0)}°`}
                        />
                        <Row
                          label="Frame"
                          value={`${Math.round(liveness.face.frame.width)}px face`}
                        />
                      </View>
                    </View>
                  ) : (
                    <Text style={styles.muted}>
                      Proves a live person is present, then enables the comparison.
                    </Text>
                  )}
                  {liveness ? (
                    <Button
                      title={comparing ? 'Comparing…' : 'Compare with passport photo'}
                      onPress={onCompare}
                      disabled={comparing}
                    />
                  ) : null}
                  {comparing ? <ActivityIndicator /> : null}
                  {compareNote ? <Text style={styles.compareNote}>{compareNote}</Text> : null}
                  {comparison ? <ComparisonView comparison={comparison} /> : null}
                </>
              ) : (
                <Text style={styles.muted}>Read a passport with the portrait first.</Text>
              )}
            </Section>

            <Section title="Raw result">
              <Button
                title={showRaw ? 'Hide JSON' : 'Show JSON'}
                onPress={() => setShowRaw((value) => !value)}
              />
              {showRaw ? (
                <Text style={styles.mono} selectable>
                  {JSON.stringify(elideBlobs(result), null, 2)}
                </Text>
              ) : null}
            </Section>
          </>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

/**
 * The headline. A read that succeeded is not the same as a document that is
 * genuine, so the verdict goes above the data, not below it.
 */
function Verdict({ result }: { result: PassportResult }) {
  const { verification } = result;

  return (
    <Section title="Verification">
      <Text
        style={[styles.verdict, verification.passportCorrectlySigned ? styles.ok : styles.warn]}>
        {verification.passportCorrectlySigned
          ? 'Issuer verified against a trusted CSCA'
          : 'Issuer NOT established'}
      </Text>

      <Row label="SOD signature valid" value={yesNo(verification.documentSigningCertificateVerified)} />
      <Row label="Data groups untampered" value={yesNo(verification.passportDataNotTampered)} />
      <Row label="Chains to trusted CSCA" value={yesNo(verification.passportCorrectlySigned)} />

      {verification.errors.map((error, index) => (
        <Text key={index} style={styles.error}>
          • {error}
        </Text>
      ))}

      {verification.securityObject ? (
        <>
          <Row label="SOD hash algorithm" value={verification.securityObject.hashAlgorithm} />
          <Row
            label="Data groups hashed"
            value={verification.securityObject.dataGroupHashes
              .map((entry) => `${entry.dataGroup}${entry.match ? '' : ' ✗'}`)
              .join(', ')}
          />
          <Row
            label="Signed by"
            value={
              verification.securityObject.documentSignerCertificate?.subject ?? '— no certificate'
            }
          />
          <Row
            label="Issuer CSCA"
            value={verification.securityObject.countrySigningCertificate?.subject ?? '— not chained'}
          />
        </>
      ) : null}
    </Section>
  );
}

/**
 * Shows a face comparison.
 *
 * The **score** leads, not the verdict. A cosine similarity is a measurement with a
 * wide error bar, and the bands it is judged against are uncalibrated placeholders — so
 * presenting a bare MATCH would claim far more certainty than exists. The aligned crops
 * are shown because a glance at them is the fastest way to spot an alignment problem.
 */
function ComparisonView({ comparison }: { comparison: Comparison }) {
  const { score, verdict, referenceThreshold, orientation, passport, live } = comparison;
  const tone =
    verdict === 'match' ? styles.ok : verdict === 'no-match' ? styles.warn : styles.muted;

  return (
    <View style={styles.debugText}>
      <Text style={[styles.verdict, tone]}>
        {score.toFixed(3)} — {verdict.replace('-', ' ')}
      </Text>
      <Text style={styles.muted}>
        Reference threshold {referenceThreshold} (LFW-calibrated; not the decision
        boundary here — see faceEmbed.ts).
      </Text>

      <View style={styles.debugRow}>
        {[
          { label: 'Passport', side: passport, mirror: false },
          { label: 'Live (mirrored)', side: live, mirror: true },
        ].map(({ label, side, mirror }) => (
          <View key={label} style={styles.debugText}>
            <Text style={styles.label}>{label}</Text>
            <Image
              source={{ uri: side.previewUri }}
              // Shown mirrored because that is how you saw yourself while the camera was
              // open, and an unmirrored self-portrait reads as wrong to its own subject.
              // Only the display is flipped; the score below is computed both ways round.
              style={[styles.alignedFace, mirror ? styles.mirrored : null]}
            />
            <Text style={styles.mono}>
              fit {side.residual.toFixed(1)}px{'\n'}
              scale {side.scale.toFixed(2)}×{'\n'}
              roll {side.roll.toFixed(0)}°
            </Text>
          </View>
        ))}
      </View>
      <Text style={styles.muted}>
        Both crops should show an upright, centred face filling the frame. If they do
        not, the alignment is wrong and the score means nothing.
      </Text>
      <Text style={styles.mono}>
        live as captured {orientation.asCaptured.toFixed(3)} · live mirrored{' '}
        {orientation.mirrored.toFixed(3)}
      </Text>
      <Text style={styles.muted}>
        The score above averages both orientations, so it does not matter that iOS mirrors
        a front-camera preview but not the photo it takes. These two are the unaveraged
        halves: near-equal means orientation is a non-issue, and a persistent gap would
        mean one of the two images is flipped relative to the other.
      </Text>
    </View>
  );
}

const yesNo = (value: boolean) => (value ? 'yes' : 'no');
const tristate = (value: boolean | null) => (value === null ? '…' : yesNo(value));

/**
 * Replaces the large base64 payloads with a size marker so the JSON stays
 * readable on a phone. The real values are all present in `result` — the SOD and
 * the PEM certificates are what you would archive or post to a backend for
 * independent re-verification.
 */
function elideBlobs(result: PassportResult) {
  const size = (value?: string) => (value ? `<${value.length} chars>` : undefined);
  const security = result.verification.securityObject;

  return {
    ...result,
    originalFacePhoto: size(result.originalFacePhoto),
    dataGroups: elideGroups(result.dataGroups),
    verification: {
      ...result.verification,
      securityObject: security
        ? {
            ...security,
            sod: size(security.sod),
            documentSignerCertificate: security.documentSignerCertificate
              ? { ...security.documentSignerCertificate, pem: size(security.documentSignerCertificate.pem) }
              : undefined,
            countrySigningCertificate: security.countrySigningCertificate
              ? { ...security.countrySigningCertificate, pem: size(security.countrySigningCertificate.pem) }
              : undefined,
          }
        : undefined,
    },
  };
}

/** Sizes only: DG11 can carry a personal number and an address. */
function elideGroups(groups: Record<string, string | undefined> | undefined) {
  return Object.fromEntries(
    Object.entries(groups ?? {}).map(([name, value]) => [name, `<${value?.length ?? 0} chars>`])
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

function Field({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint: string;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={onChange}
        placeholder={hint}
        autoCapitalize="characters"
        autoCorrect={false}
        spellCheck={false}
      />
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={styles.rowValue}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff' },
  content: { padding: 20, paddingBottom: 60, gap: 16 },
  title: { fontSize: 22, fontWeight: '600' },
  section: { gap: 6 },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#666',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  field: { gap: 4 },
  label: { fontSize: 13, color: '#555' },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 6, padding: 10, fontSize: 16 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  buttonRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 4 },
  spinner: { marginVertical: 4 },
  status: { color: '#333' },
  verdict: { fontSize: 15, fontWeight: '600', marginBottom: 4 },
  ok: { color: '#1a7f37' },
  warn: { color: '#b35900' },
  error: { color: '#b35900', fontSize: 12 },
  muted: { color: '#888' },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  rowLabel: { color: '#555', flexShrink: 0 },
  rowValue: { fontWeight: '500', flexShrink: 1, textAlign: 'right' },
  mono: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    color: '#333',
  },
  photo: { width: 120, height: 150, borderRadius: 6, resizeMode: 'cover' },
  compareNote: { fontSize: 12, color: '#b35900' },
  debugRow: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  debugText: { flex: 1, gap: 2 },
  checkDetail: { flexShrink: 1, textAlign: 'right' },
  alignedFace: { width: 112, height: 112, borderRadius: 4, backgroundColor: '#eee' },
  mirrored: { transform: [{ scaleX: -1 }] },
});
