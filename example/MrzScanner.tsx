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
  StyleSheet,
  Text,
  View,
} from 'react-native';

/**
 * Fraction of the frame height, measured from the bottom, that is sent to OCR.
 *
 * The MRZ sits in the bottom fifth of a data page, so scanning the whole frame
 * wastes most of the work and — worse — feeds ML Kit the printed name and labels,
 * which become distractor candidates. Half the frame is a generous margin for
 * imperfect alignment while still roughly halving the pixels.
 */
const MRZ_BAND_FRACTION = 0.4;

/**
 * Where the on-screen guide places the MRZ, as fractions of the frame.
 *
 * The overlay draws a page-shaped frame at {@link GUIDE_WIDTH_FRACTION} of the
 * width, centred, with the MRZ strip across the bottom fifth of it. Cropping to
 * those coordinates rather than a blind "bottom 40%" hands OCR only the strip the
 * user has actually aligned, which both cuts pixels and removes the printed page
 * text that competes as a candidate.
 *
 * Values are generous relative to the drawn guide, since the preview and the
 * capture do not necessarily share an aspect ratio and users align imperfectly.
 */
const GUIDE_WIDTH_FRACTION = 0.94;
const GUIDE_ASPECT = 1.42;
/** Fraction of the page guide's height, from its bottom, that holds the MRZ. */
const GUIDE_MRZ_FRACTION = 0.32;

type Rect = { originX: number; originY: number; width: number; height: number };

/**
 * Maps the on-screen guide onto the captured image.
 *
 * Falls back to a plain bottom-band crop when the geometry does not make sense
 * for the captured aspect ratio, so a surprising camera cannot break scanning.
 */
function mrzCropRect(imageWidth: number, imageHeight: number): Rect {
  const guideWidth = imageWidth * GUIDE_WIDTH_FRACTION;
  const guideHeight = guideWidth / GUIDE_ASPECT;

  if (guideHeight >= imageHeight) {
    // The page guide is taller than the frame; crop the bottom band instead.
    const height = Math.round(imageHeight * MRZ_BAND_FRACTION);
    return { originX: 0, originY: imageHeight - height, width: imageWidth, height };
  }

  // The guide is centred vertically, so its bottom edge sits here.
  const guideBottom = (imageHeight + guideHeight) / 2;
  const bandHeight = guideHeight * GUIDE_MRZ_FRACTION;
  // A little padding above and below, clamped into the frame.
  const padding = bandHeight * 0.25;
  const originY = Math.max(0, Math.round(guideBottom - bandHeight - padding));
  const height = Math.min(
    Math.round(bandHeight + padding * 2),
    Math.max(1, imageHeight - originY)
  );

  return {
    originX: Math.round((imageWidth - guideWidth) / 2),
    originY,
    width: Math.round(guideWidth),
    height,
  };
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

      // Crop to exactly the strip the on-screen guide marks out, rather than a
      // blind bottom band: fewer pixels and none of the printed page text that
      // would otherwise compete as an MRZ candidate.
      const rect = mrzCropRect(photo.width, photo.height);
      const context = ImageManipulator.manipulate(photo.uri);
      context.crop(rect);
      const rendered = await context.renderAsync();
      const cropped = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.7 });
      croppedUri = cropped.uri;

      const recognised = await TextRecognition.recognize(cropped.uri);
      const mrz = findMrz(recognised.text);
      const elapsed = Date.now() - started;

      if (active.current) {
        // Keep the crop on screen so it is obvious what OCR actually saw — the
        // fastest way to tell a framing problem from a recognition problem.
        setPreview((previous) => {
          discard(previous ?? undefined);
          return cropped.uri;
        });
        setRecognisedText(recognised.text.trim());
        // Handed to the preview, so it must not be deleted in the finally block.
        croppedUri = undefined;
      }

      if (!active.current) {
        return false;
      }
      setLastFrameMs(elapsed);
      // Confirms the requested pictureSize actually took effect; a device that
      // ignores it will show its full sensor resolution here.
      setCaptureInfo(`${photo.width}x${photo.height}`);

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
    <View style={styles.fill}>
      <View style={styles.cameraArea}>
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
          <View style={styles.pageGuide}>
            <View style={styles.mrzBand}>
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
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: '#000' },
  cameraArea: { flex: 1, position: 'relative', overflow: 'hidden' },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  centeredText: { textAlign: 'center' },
  overlay: { alignItems: 'center', justifyContent: 'center', padding: 16, gap: 14 },
  pageGuide: {
    width: '94%',
    // A passport data page is roughly 125x88mm — about 1.42:1.
    aspectRatio: 1.42,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.85)',
    borderRadius: 8,
    justifyContent: 'flex-end',
  },
  mrzBand: {
    // The MRZ occupies roughly the bottom fifth of a TD3 data page.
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
