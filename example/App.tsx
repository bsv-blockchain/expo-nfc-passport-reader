import {
  addTagDiscoveredListener,
  isNfcEnabled,
  isNfcSupported,
  openNfcSettings,
  readPassport,
  stopReading,
  type PassportResult,
} from 'expo-nfc-passport-reader';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Button,
  Image,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

export default function App() {
  const [documentNo, setDocumentNo] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [expiryDate, setExpiryDate] = useState('');

  const [status, setStatus] = useState('Enter the MRZ values from the document.');
  const [reading, setReading] = useState(false);
  const [result, setResult] = useState<PassportResult | null>(null);

  useEffect(() => {
    // Android only; returns an inert subscription on iOS.
    const subscription = addTagDiscoveredListener(() => setStatus('Tag found — hold still…'));
    return () => subscription.remove();
  }, []);

  const onRead = async () => {
    setResult(null);

    if (!(await isNfcSupported())) {
      setStatus('This device has no usable NFC hardware.');
      return;
    }
    if (!(await isNfcEnabled())) {
      setStatus('NFC is switched off.');
      await openNfcSettings();
      return;
    }

    setReading(true);
    setStatus(
      Platform.OS === 'android' ? 'Hold the document to the phone…' : 'Follow the system prompt…'
    );

    try {
      const passport = await readPassport({
        bacKey: { documentNo, birthDate, expiryDate },
        includeImages: true,
      });
      setResult(passport);
      setStatus('Read complete.');
    } catch (error) {
      const { code, message } = error as { code?: string; message?: string };
      setStatus(`Failed (${code ?? 'unknown'}): ${message ?? String(error)}`);
    } finally {
      setReading(false);
    }
  };

  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>NFC Passport Reader</Text>

        <Field label="Document number" value={documentNo} onChange={setDocumentNo} placeholder="L898902C3" />
        <Field label="Date of birth" value={birthDate} onChange={setBirthDate} placeholder="1974-08-12" />
        <Field label="Expiry date" value={expiryDate} onChange={setExpiryDate} placeholder="2012-04-15" />

        <View style={styles.actions}>
          <Button title={reading ? 'Reading…' : 'Read document'} onPress={onRead} disabled={reading} />
          {reading && Platform.OS === 'android' && <Button title="Cancel" onPress={stopReading} />}
        </View>

        {reading && <ActivityIndicator style={styles.spinner} />}
        <Text style={styles.status}>{status}</Text>

        {result && <Result result={result} />}
      </ScrollView>
    </SafeAreaView>
  );
}

function Result({ result }: { result: PassportResult }) {
  const { verification } = result;

  return (
    <View style={styles.result}>
      {/* The headline is the verdict, not the name — a read that succeeded is
          not the same as a document that is genuine. */}
      <Text style={[styles.verdict, verification.passportCorrectlySigned ? styles.ok : styles.warn]}>
        {verification.passportCorrectlySigned
          ? 'Issuer verified against a trusted CSCA'
          : 'Issuer NOT established'}
      </Text>

      <Row label="SOD signature" value={yesNo(verification.documentSigningCertificateVerified)} />
      <Row label="Data untampered" value={yesNo(verification.passportDataNotTampered)} />
      {verification.errors.map((error, index) => (
        <Text key={index} style={styles.error}>
          • {error}
        </Text>
      ))}

      <View style={styles.divider} />

      <Row label="Name" value={`${result.firstName} ${result.lastName}`.trim()} />
      <Row label="Document" value={result.documentNo} />
      <Row label="Nationality" value={result.nationality} />
      <Row label="Born" value={result.birthDate} />
      <Row label="Expires" value={result.expiryDate} />
      <Row label="Gender" value={result.gender} />
      {result.placeOfBirth ? <Row label="Place of birth" value={result.placeOfBirth} /> : null}
      {result.identityNo ? <Row label="Identity no." value={result.identityNo} /> : null}

      {result.originalFacePhoto ? (
        <Image
          style={styles.photo}
          source={{ uri: `data:image/jpeg;base64,${result.originalFacePhoto}` }}
        />
      ) : null}
    </View>
  );
}

const yesNo = (value: boolean) => (value ? 'yes' : 'no');

function Field({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        autoCapitalize="characters"
        autoCorrect={false}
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
  content: { padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: '600', marginBottom: 8 },
  field: { gap: 4 },
  label: { fontSize: 13, color: '#555' },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 6, padding: 10, fontSize: 16 },
  actions: { flexDirection: 'row', gap: 12, marginTop: 8 },
  spinner: { marginTop: 12 },
  status: { marginTop: 8, color: '#333' },
  result: { marginTop: 20, gap: 4 },
  verdict: { fontSize: 15, fontWeight: '600', marginBottom: 8 },
  ok: { color: '#1a7f37' },
  warn: { color: '#b35900' },
  error: { color: '#b35900', fontSize: 12 },
  divider: { height: 1, backgroundColor: '#eee', marginVertical: 12 },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  rowLabel: { color: '#555' },
  rowValue: { fontWeight: '500', flexShrink: 1, textAlign: 'right' },
  photo: { width: 120, height: 150, marginTop: 16, borderRadius: 6, resizeMode: 'cover' },
});
