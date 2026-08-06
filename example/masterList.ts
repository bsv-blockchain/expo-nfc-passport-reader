import { File, Paths } from 'expo-file-system';
import { verifyMasterList, type MasterListInfo } from 'expo-nfc-passport-reader';

/**
 * Fetching a fresher CSCA master list at runtime.
 *
 * The list bundled at build time is the default and the fallback. This adds the other
 * half: a newer list can be downloaded and, if it verifies, used instead — so a
 * newly-published country CSCA does not require an app release. Documents issued under
 * a CSCA the app has never heard of fail with "issuer not established", and that is the
 * only way to fix it without shipping a new binary.
 *
 * **What makes this safe is verification, not the transport.** The file is CMS-signed by
 * ICAO, and the library checks that signature against an anchor compiled into it. So the
 * server hosting the file is not trusted: it can withhold an update, serve a stale one,
 * or serve garbage, but it cannot forge a list. That property is why a *signed* `.ml` is
 * required here and a PEM bundle is refused — a PEM carries no signature, so accepting
 * one from a network would hand the choice of trusted CSCAs to whoever served it.
 *
 * The list is only replaced once the replacement has verified. A failed download or a
 * failed check leaves the previous list in place.
 */

/**
 * Where to fetch the signed list from.
 *
 * **Not configured yet — the source is not live.** Left null deliberately rather than
 * pointed at a plausible-looking URL: a hardcoded dead endpoint produces a confusing
 * network error at runtime, while null produces an honest "not configured" message.
 *
 * Set this to a URL serving the raw ICAO `.ml` bytes, for example:
 *
 * ```ts
 * export const MASTER_LIST_URL = 'https://example.org/pkd/icao-masterlist.ml';
 * ```
 *
 * Before hosting one, check you are permitted to: ICAO PKD terms restrict
 * redistribution, which is also why no list is committed to this repository. That is a
 * licensing question, not a technical one, and it is unresolved.
 */
export const MASTER_LIST_URL: string | null = null;

export type AdoptedMasterList = {
  /** Absolute path, to hand to `readPassport` as `masterListPath`. */
  path: string;
  info: MasterListInfo;
};

/** Where a fetched list is kept. Named so a partial write cannot masquerade as good. */
const FILE_NAME = 'masterList-fetched.ml';

/**
 * Downloads the signed list, verifies it, and returns it for use.
 *
 * @throws if the source is not configured, the download fails, the file is not a signed
 *   list, or verification fails. Every one of those leaves the bundled list in use.
 */
export async function fetchMasterList(
  onStage: (stage: string) => void = () => {}
): Promise<AdoptedMasterList> {
  if (!MASTER_LIST_URL) {
    throw new Error(
      'No master list source is configured. Set MASTER_LIST_URL in example/masterList.ts.'
    );
  }

  onStage('Downloading the signed list');
  const response = await fetch(MASTER_LIST_URL);
  if (!response.ok) {
    throw new Error(`The server answered ${response.status} ${response.statusText}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new Error('The server returned an empty file');
  }

  // Write to a fresh file each time. Appending to or reusing a partially-written file is
  // how you end up verifying one list and reading another.
  const file = new File(Paths.cache, FILE_NAME);
  try {
    file.delete();
  } catch {
    // Not there yet, which is the normal case.
  }
  file.create({ overwrite: true });
  // The typings for the native File class are stubs, so this call is not visible to
  // TypeScript even though it exists.
  (file as unknown as { write: (data: Uint8Array) => void }).write(bytes);

  onStage('Verifying ICAO’s signature');
  const info = await verifyMasterList(file.uri.replace('file://', ''));

  if (!info.signed) {
    // A PEM bundle would have verified as "readable" without proving anything about who
    // produced it. Refusing it is the entire point of doing this over a network.
    try {
      file.delete();
    } catch {
      // Nothing more to do; it will be overwritten next time.
    }
    throw new Error(
      'That file is a plain certificate bundle, not a signed ICAO list, so nothing ' +
        'vouches for it. Refusing to trust it.'
    );
  }

  return { path: file.uri.replace('file://', ''), info };
}
