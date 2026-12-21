/**
 * Which device is at a destination path (#22). The marker on the device says
 * who it is; the database keeps its state under that identity.
 */
import { stat } from 'fs/promises';
import log from 'electron-log';
import { createDeviceMarker, readDeviceMarker } from './device-marker';

/** How much of the saved state is checked before a device takes it over. */
const SAMPLE_SIZE = 50;
const SAMPLE_MATCH = 0.9;

export interface IdentityStore {
  bindDevice: (dir: string, uid: string | null) => void;
  isKnownDevice: (uid: string) => boolean;
  getUnclaimedRecords: (
    dir: string,
  ) => { destinationPath: string; writtenSize: number | null }[] | null;
  claimDevice: (dir: string, uid: string) => void;
}

export interface IdentityIo {
  readMarker: typeof readDeviceMarker;
  createMarker: typeof createDeviceMarker;
  /** null: there is no file there. */
  fileSize: (file: string) => Promise<number | null>;
}

const nodeIo: IdentityIo = {
  readMarker: readDeviceMarker,
  createMarker: createDeviceMarker,
  fileSize: (file) =>
    stat(file).then(
      (s) => s.size,
      () => null,
    ),
};

export function createDeviceIdentity(store: IdentityStore, overrides: Partial<IdentityIo> = {}) {
  const io = { ...nodeIo, ...overrides };
  /** The device whose state the user was last shown, per path. */
  const shown = new Map<string, string | null>();
  /** Paths being written to: their identity must not change meanwhile. */
  const writing = new Set<string>();

  async function read(dir: string): Promise<string | null> {
    const marker = await io.readMarker(dir);
    if (marker.status === 'unreadable') {
      log.warn(`Device marker ignored: ${marker.reason}`);
    }
    return marker.status === 'ok' ? marker.id : null;
  }

  /**
   * State saved before the device had an identity is its own only if the files
   * are there. Records without a written size (before 0.7.3) count if the file
   * exists. False when there is saved state and it is not this device's.
   */
  async function adopt(dir: string, uid: string): Promise<boolean> {
    if (store.isKnownDevice(uid)) return true;
    const records = store.getUnclaimedRecords(dir);
    if (!records) return true;
    const sample = [...records]
      .sort((a, b) => Number(a.writtenSize === null) - Number(b.writtenSize === null))
      .slice(0, SAMPLE_SIZE);
    const sizes = await Promise.all(sample.map((r) => io.fileSize(r.destinationPath)));
    const matching = sample.filter(
      (r, i) => sizes[i] !== null && (r.writtenSize === null || r.writtenSize === sizes[i]),
    ).length;
    if (matching < sample.length * SAMPLE_MATCH) return false;
    store.claimDevice(dir, uid);
    return true;
  }

  async function use(dir: string, uid: string | null): Promise<boolean> {
    const fits = uid ? await adopt(dir, uid) : true;
    store.bindDevice(dir, uid);
    return fits;
  }

  /** Throws when the device at `dir` is not the one whose state was shown. */
  async function check(dir: string): Promise<string | null> {
    const uid = await read(dir);
    if (shown.has(dir) && shown.get(dir) !== uid) {
      throw new Error(
        'This is a different device than the one you prepared the sync for. Select it again.',
      );
    }
    return uid;
  }

  return {
    check: async (dir: string): Promise<void> => {
      await check(dir);
    },

    /** Whether the device at `dir` is not the one whose state was shown. */
    async changed(dir: string): Promise<boolean> {
      return !writing.has(dir) && shown.has(dir) && (await read(dir)) !== shown.get(dir);
    },

    /** Point the database at whatever is at `dir`. Writes nothing to the device. */
    async identify(dir: string, options: { shown?: boolean } = {}): Promise<void> {
      if (writing.has(dir)) return;
      const uid = await read(dir);
      await use(dir, uid);
      if (options.shown) shown.set(dir, uid);
    },

    /**
     * Call right before writing to or deleting from `dir`: marks an unmarked
     * device and holds its identity until the returned function is called.
     */
    async beginWrite(dir: string): Promise<() => void> {
      const before = await check(dir);
      let uid: string | null;
      try {
        uid = await io.createMarker(dir);
      } catch (error) {
        throw new Error(
          `Cannot write to this device: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const fits = await use(dir, uid);
      // What the user was shown came from the path. On the first marker that
      // state turns out to be another device's: stop, so they see the new one.
      if (!before && !fits) {
        throw new Error(
          'The files on this device do not match its saved history, so it is treated as new. Select it again.',
        );
      }
      shown.set(dir, uid);
      writing.add(dir);
      return () => writing.delete(dir);
    },
  };
}
