import TextRecognition from '@react-native-ml-kit/text-recognition';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { findMrz, type ParsedMrz } from 'expo-nfc-passport-reader';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Button,
  Image,
  Platform,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

/**
 * Geometry of the on-screen guide. Used for layout *and* read back by measurement
 * for the crop, so the two cannot drift apart.
 */
const GUIDE_WIDTH_PERCENT = '94%';
/** A passport data page is about 125x88mm. */
const GUIDE_ASPECT = 1.42;
/** Share of the page guide's height taken by the MRZ strip. */
const GUIDE_MRZ_PERCENT = '20%';

type Rect = { originX: number; originY: number; width: number; height: number };
type Box = { x: number; y: number; width: number; height: number };

/** Fractions of the preview a region occupies, so it can be applied to any image size. */
type Fractions = { left: number; top: number; right: number; bottom: number };

/**
 * Converts a measured on-screen box into fractions of the preview.
 *
 * Measuring beats deriving. An earlier version computed the guide's size from
 * assumed constants against the raw image dimensions, which put the crop in the
 * wrong place entirely — the document had to be held outside the guide before
 * anything scanned. Layout is the authority on where the guide actually is.
 */
function toFractions(band: Box, area: Box, padding = 0.25): Fractions | null {
  if (area.width <= 0 || area.height <= 0 || band.width <= 0 || band.height <= 0) {
    return null;
  }
  const padY = band.height * padding;
  return {
    left: Math.max(0, band.x / area.width),
    right: Math.min(1, (band.x + band.width) / area.width),
    top: Math.max(0, (band.y - padY) / area.height),
    bottom: Math.min(1, (band.y + band.height + padY) / area.height),
  };
}

/** Applies preview fractions to a captured image. */
function toCropRect(fractions: Fractions, imageWidth: number, imageHeight: number): Rect | null {
  const originX = Math.round(fractions.left * imageWidth);
  const originY = Math.round(fractions.top * imageHeight);
  const width = Math.round((fractions.right - fractions.left) * imageWidth);
  const height = Math.round((fractions.bottom - fractions.top) * imageHeight);

  if (width < 32 || height < 16 || originX + width > imageWidth || originY + height > imageHeight) {
    return null;
  }
  return { originX, originY, width, height };
}

/**
 * Capture width we aim for, in pixels.
 *
 * A TD3 MRZ is 44 characters across the page, so this works out at roughly 60px
 * per character with the page filling the frame. 1600px was tried first and made
 * frames fast but recognition unreliable: ~36px per character is on the edge of
 * what ML Kit reads dependably in OCR-B. Since only the cropped band is sent to
 * OCR, the extra capture resolution costs encoding time but not recognition time.
 */
const TARGET_CAPTURE_WIDTH = 2600;

/**
 * Picks the smallest offered capture size that is still wide enough.
 *
 * Sizes come back as `"WxH"` strings and vary by device, so this cannot be
 * hardcoded. Falls back to the device default by returning undefined.
 */
function chooseCaptureSize(sizes: string[]): string | undefined {
  const parsed = sizes
    .map((size) => {
      const [width, height] = size.split('x').map(Number);
      return { size, width: width ?? 0, height: height ?? 0 };
    })
    .filter((entry) => entry.width > 0 && entry.height > 0)
    .sort((a, b) => a.width * a.height - b.width * b.height);

  return (
    parsed.find((entry) => Math.max(entry.width, entry.height) >= TARGET_CAPTURE_WIDTH)?.size ??
    parsed[parsed.length - 1]?.size
  );
}

/** Deletes a temp capture, ignoring failures — cleanup must never break a scan. */
function discard(uri?: string) {
  if (!uri) return;
  try {
    new File(uri).delete();
  } catch {
    // Already gone, or outside our sandbox. Not worth surfacing.
  }
}

/**
 * Camera + OCR front end for the MRZ.
 *
 * The library does no OCR — that is a camera concern with heavy native
 * dependencies. It does provide `findMrz`, which locates the MRZ rows inside
 * noisy recognised text and verifies every check digit. That check is what makes
 * this workable: we can keep capturing until a scan verifies, instead of trusting
 * one blurry frame and failing later during the NFC read.
 *
 * Two things learned the hard way on device:
 *
 *  - **Do not ask the user to fill the frame with the MRZ strip.** Phone cameras
 *    have a minimum focus distance of roughly 10cm; framing a 2cm-tall strip
 *    pushes the document inside it and nothing ever focuses. Capture the whole
 *    data page from a comfortable distance instead and let `findMrz` do the
 *    locating.
 *  - **Never pass `skipProcessing`.** It bypasses the sharpening that makes
 *    OCR-B legible.
 */
export function MrzScanner({
  onFound,
  onCancel,
}: {
  onFound: (mrz: ParsedMrz) => void;
  onCancel: () => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const camera = useRef<CameraView>(null);
  const active = useRef(true);

  const [ready, setReady] = useState(false);
  const [pictureSize, setPictureSize] = useState<string | undefined>();
  const [attempts, setAttempts] = useState(0);
  const [lastFrameMs, setLastFrameMs] = useState<number | null>(null);
  const [captureInfo, setCaptureInfo] = useState<string | null>(null);
  /** Last cropped frame, shown so it is clear what OCR was given. */
  const [preview, setPreview] = useState<string | null>(null);
  const [recognisedText, setRecognisedText] = useState<string>('');
  /** Preview aspect, taken from the first real capture so it matches exactly. */
  const [captureAspect, setCaptureAspect] = useState<number | null>(null);

  // Measured layout, used to map the guide onto the captured image. Held in refs
  // because the capture loop reads them without needing to re-render.
  const areaBox = useRef<Box | null>(null);
  const guideBox = useRef<Box | null>(null);
  const bandBox = useRef<Box | null>(null);

  /** Fractions of the preview covered by the MRZ band, or null if unmeasured. */
  const bandFractions = useCallback((): Fractions | null => {
    const area = areaBox.current;
    const guide = guideBox.current;
    const band = bandBox.current;
    if (!area || !guide || !band) {
      return null;
    }
    // The band is laid out inside the guide, so its offset is relative to it.
    return toFractions(
      { x: guide.x + band.x, y: guide.y + band.y, width: band.width, height: band.height },
      area
    );
  }, []);
  const [message, setMessage] = useState('Hold the whole data page in view, about 20cm away.');

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  /** One capture → crop → OCR → parse cycle. True when a valid MRZ was found. */
  const attempt = useCallback(async (): Promise<boolean> => {
    const started = Date.now();
    let photoUri: string | undefined;
    let croppedUri: string | undefined;

    try {
      const photo = await camera.current?.takePictureAsync({
        // Compression dominates capture time and OCR is tolerant of it, so this
        // is well below the 0.9 used for the portrait elsewhere.
        quality: 0.7,
        // No skipProcessing: the processed image is markedly sharper, and OCR-B
        // needs every bit of that once the resolution is this modest.
        shutterSound: false,
      });
      photoUri = photo?.uri;
      if (!photo?.uri || !photo.width || !photo.height) {
        return false;
      }

      // Crop to the strip the guide actually occupies, derived from measured
      // layout rather than assumed constants. If anything is unmeasured or the
      // rect does not fit, OCR the whole frame — findMrz locates the rows anyway,
      // so a bad crop must never be preferred over no crop.
      const fractions = bandFractions();
      const rect = fractions ? toCropRect(fractions, photo.width, photo.height) : null;

      let ocrUri = photo.uri;
      if (rect) {
        const context = ImageManipulator.manipulate(photo.uri);
        context.crop(rect);
        const rendered = await context.renderAsync();
        const cropped = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.7 });
        croppedUri = cropped.uri;
        ocrUri = cropped.uri;
      }

      const recognised = await TextRecognition.recognize(ocrUri);
      const mrz = findMrz(recognised.text);
      const elapsed = Date.now() - started;

      if (active.current) {
        // Show exactly the image OCR was given, so the preview can never diverge
        // from what was recognised. This is what surfaced the bad crop.
        if (croppedUri) {
          const shown = croppedUri;
          setPreview((previous) => {
            discard(previous ?? undefined);
            return shown;
          });
          // Owned by the preview now; must not be deleted in the finally block.
          croppedUri = undefined;
        }
        setRecognisedText(recognised.text.trim());
      }

      if (!active.current) {
        return false;
      }
      setLastFrameMs(elapsed);
      // Confirms the requested pictureSize actually took effect; a device that
      // ignores it will show its full sensor resolution here.
      setCaptureInfo(`${photo.width}x${photo.height}`);
      setCaptureAspect(photo.width / photo.height);

      if (!mrz) {
        setMessage('No MRZ rows found yet. Flatten the page and avoid glare.');
        return false;
      }
      if (!mrz.valid) {
        // Check digits caught a misread. Worth another frame rather than a failed
        // NFC session.
        setMessage(`Partially read (${mrz.failedChecks.join(', ')}). Keep holding steady…`);
        return false;
      }

      if (mrz.repairs.length > 0) {
        // Visible, not silent: these were accepted only because the check digits
        // verified afterwards, but they are still corrections to what was read.
        setMessage(`Read with ${mrz.repairs.length} correction(s): ${mrz.repairs.join('; ')}`);
      }
      onFound(mrz);
      return true;
    } finally {
      // Every frame writes files; without this a scan session fills the cache
      // with full-resolution JPEGs.
      discard(photoUri);
      discard(croppedUri);
    }
  }, [onFound]);

  // Capture in a loop until something verifies. Far better than a manual shutter:
  // the user just holds the document still and it resolves itself.
  useEffect(() => {
    if (!ready || !permission?.granted) {
      return;
    }

    let cancelled = false;
    (async () => {
      while (!cancelled && active.current) {
        try {
          if (await attempt()) {
            return;
          }
        } catch (error) {
          if (!cancelled) {
            setMessage(`Scan error: ${(error as Error).message}`);
          }
        }
        if (!cancelled) {
          setAttempts((count) => count + 1);
        }
        // Short breather so autofocus can settle and the UI can repaint. The
        // capture itself already takes long enough to act as a delay; a large
        // sleep on top just made the whole loop feel sluggish.
        await new Promise((resolve) => setTimeout(resolve, 150));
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
        <Text style={styles.centeredText}>Camera access is needed to scan the MRZ.</Text>
        <Button title="Grant camera access" onPress={requestPermission} />
        <Button title="Enter manually instead" onPress={onCancel} />
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.fill}>
      {/*
        The preview is pinned to the capture aspect ratio rather than filling the
        screen: filling a taller view made it a centre-crop of the sensor frame, so
        screen coordinates had no fixed relationship to image coordinates and the
        guide could not be mapped onto the capture.
        Because it is therefore shorter than the screen, it needs centring in the
        space above the controls — left to stack from the top it sat under the
        notch with a black band beneath it.
      */}
      <View style={styles.cameraWrap}>
        <View
          style={[styles.cameraArea, captureAspect ? { aspectRatio: captureAspect } : null]}
          onLayout={({ nativeEvent }) => {
            areaBox.current = nativeEvent.layout;
          }}>
        {/*
          The camera fills this area and the overlay sits on top as a sibling,
          not a child. Rendering the guides inside CameraView made them vanish
          the moment the first capture fired.
        */}
        <CameraView
          ref={camera}
          style={StyleSheet.absoluteFill}
          facing="back"
          autofocus="on"
          // Without this the preview flashes on every frame of the scan loop.
          animateShutter={false}
          pictureSize={pictureSize}
          onCameraReady={async () => {
            // Available sizes are device-specific, so ask rather than assume, and
            // drop to a modest one before scanning starts.
            try {
              const sizes = (await camera.current?.getAvailablePictureSizesAsync()) ?? [];
              setPictureSize(chooseCaptureSize(sizes));
            } catch {
              // Keep the device default; the loop still works, just slower.
            }
            setReady(true);
          }}
        />

        <View style={[StyleSheet.absoluteFill, styles.overlay]} pointerEvents="none">
          {/*
            Outer frame is the whole data page; the inner strip shows where the
            MRZ should land. This deliberately guides *alignment* rather than
            asking the user to move closer — framing the strip alone pushes the
            document inside the lens's minimum focus distance.
          */}
          <View
            style={styles.pageGuide}
            onLayout={({ nativeEvent }) => {
              guideBox.current = nativeEvent.layout;
            }}>
            <View
              style={styles.mrzBand}
              onLayout={({ nativeEvent }) => {
                bandBox.current = nativeEvent.layout;
              }}>
              <Text style={styles.bandLabel}>line up the two code rows here</Text>
            </View>
          </View>

          <View style={styles.instructions}>
            <Text style={styles.step}>1. Lay the passport flat, photo page up</Text>
            <Text style={styles.step}>2. Fit the whole page in the frame, about 20cm away</Text>
            <Text style={styles.step}>3. Line the code rows up with the strip</Text>
            <Text style={styles.step}>4. Hold still — it scans on its own</Text>
          </View>

          <View style={styles.messageBox}>
            <Text style={styles.message}>{message}</Text>
            <Text style={styles.hint}>
              {ready
                ? `Scanning — ${attempts} frame(s)${lastFrameMs ? `, ${lastFrameMs}ms` : ''}${captureInfo ? ` @ ${captureInfo}` : ''}`
                : 'Starting camera…'}
            </Text>
          </View>
          </View>
        </View>
      </View>

      <View style={styles.controls}>
        {/*
          What OCR actually received, plus what it made of it. This is the
          quickest way to tell a framing problem (wrong strip cropped) from a
          recognition problem (right strip, wrong characters).
        */}
        {preview ? (
          <View style={styles.debug}>
            <Image source={{ uri: preview }} style={styles.previewImage} resizeMode="contain" />
            <Text style={styles.recognised} numberOfLines={4}>
              {recognisedText || '(nothing recognised)'}
            </Text>
          </View>
        ) : null}

        <Text style={styles.tip}>
          Keep the passport flat on a surface in even light. Tilting causes glare across the MRZ,
          which is the usual reason it will not read.
        </Text>
        <Pressable style={styles.cancel} onPress={onCancel}>
          <Text style={styles.cancelText}>Enter values manually</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: '#000' },
  cameraWrap: { flex: 1, justifyContent: 'center', backgroundColor: '#000' },
  cameraArea: {
    // Aspect ratio is set at runtime from the first capture, so the preview shows
    // the whole captured frame and screen coordinates map onto image coordinates.
    // 3:4 is the starting guess for a portrait 4:3 sensor.
    width: '100%',
    aspectRatio: 3 / 4,
    position: 'relative',
    overflow: 'hidden',
    alignSelf: 'center',
  },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  centeredText: { textAlign: 'center' },
  overlay: { alignItems: 'center', justifyContent: 'center', padding: 16, gap: 14 },
  pageGuide: {
    width: GUIDE_WIDTH_PERCENT,
    aspectRatio: GUIDE_ASPECT,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.85)',
    borderRadius: 8,
    justifyContent: 'flex-end',
  },
  mrzBand: {
    // The MRZ occupies roughly the bottom fifth of a TD3 data page.
    height: GUIDE_MRZ_PERCENT,
    margin: 6,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: '#ffd60a',
    borderRadius: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bandLabel: { color: '#ffd60a', fontSize: 11, fontWeight: '600' },
  instructions: {
    backgroundColor: 'rgba(0,0,0,0.6)',
    padding: 10,
    borderRadius: 6,
    gap: 3,
    alignSelf: 'stretch',
  },
  step: { color: '#fff', fontSize: 12 },
  messageBox: {
    backgroundColor: 'rgba(0,0,0,0.6)',
    padding: 10,
    borderRadius: 6,
    gap: 2,
  },
  message: { color: '#fff', textAlign: 'center' },
  hint: { color: '#bbb', fontSize: 11, textAlign: 'center' },
  controls: { padding: 20, gap: 12, backgroundColor: '#fff' },
  tip: { fontSize: 12, color: '#555' },
  debug: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  previewImage: {
    width: 150,
    height: 46,
    backgroundColor: '#eee',
    borderRadius: 3,
  },
  recognised: {
    flex: 1,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 8,
    color: '#333',
  },
  cancel: { paddingVertical: 12, alignItems: 'center' },
  cancelText: { color: '#0a84ff', fontSize: 16 },
});
