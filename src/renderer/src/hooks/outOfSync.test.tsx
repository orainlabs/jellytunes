// @vitest-environment jsdom
/**
 * The first visit to a device after the app starts: nothing is selected yet, so
 * the comparison has to be made over what the device holds. Real hooks and real
 * track registry; only the bridge to the main process is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useDeviceSelections } from './useDeviceSelections';
import { useSync } from './useSync';
import { getTrackRegistry } from './useTrackRegistry';

const DEVICE = '/Volumes/USB';
const ALBUM = { Id: 'album-1', Name: 'Album', Type: 'MusicAlbum' };
const SERVER = [1, 2, 3, 4, 5].map((n) => ({
  id: `t${n}`,
  name: `Track ${n}`,
  path: `/music/lib/Artist/Album/${n}.mp3`,
  format: 'mp3',
  size: 1000 * n,
  parentItemId: 'album-1',
}));

type Change = 'new' | 'unchanged' | 'path_changed' | 'removed';

/** The main process answers: `records` in the database, `changes` from the diff. */
function device(records: string[], changes: Record<string, Change>): void {
  const count = (type: Change) => Object.values(changes).filter((c) => c === type).length;
  Object.defineProperty(window, 'api', {
    writable: true,
    value: {
      getSyncedItems: vi.fn(async () => [{ id: 'album-1', name: 'Album', type: 'album' }]),
      getSyncedTracks: vi.fn(async () =>
        records.map((trackId) => ({
          trackId,
          itemId: 'album-1',
          fileSize: SERVER.find((t) => t.id === trackId)?.size ?? 1000,
        })),
      ),
      getTracksForItems: vi.fn(async () => ({ tracks: SERVER, errors: [] })),
      analyzeDiff: vi.fn(async () => ({
        success: true,
        items: [
          {
            itemId: 'album-1',
            changes: Object.entries(changes).map(([trackId, changeType]) => ({
              trackId,
              changeType,
            })),
            summary: {
              new: count('new'),
              metadataChanged: 0,
              pathChanged: count('path_changed'),
              removed: count('removed'),
              unchanged: count('unchanged'),
            },
          },
        ],
      })),
      logWarn: vi.fn(),
      logError: vi.fn(),
      log: vi.fn(),
    },
  });
}

/** Visit the device as the app does on start, then open the sync preview. */
async function openPreview(convertToMp3 = false) {
  const { result } = renderHook(() => {
    const selections = useDeviceSelections();
    const sync = useSync({
      jellyfinConfig: { url: 'http://jellyfin.test', apiKey: 'key' },
      userId: 'user',
      selectedTracks: selections.selectedTracks,
      selectedArtists: selections.selectedArtists,
      selectedAlbumArtists: selections.selectedAlbumArtists,
      previouslySyncedItems: selections.previouslySyncedItems,
      syncedItemsInfo: selections.syncedItemsInfo,
      outOfSyncItems: selections.outOfSyncItems,
      trackStatus: selections.trackStatus,
      artists: [],
      albumArtists: [],
      albums: [ALBUM],
      playlists: [],
      genres: [],
      isTickEstimate: false,
      setPreviouslySyncedItems: vi.fn(),
      revalidateDevice: selections.revalidateDevice,
    });
    return { selections, sync };
  });
  act(() => result.current.sync.setSyncFolder(DEVICE));
  await act(async () => {
    await result.current.selections.activateDevice(DEVICE, {
      serverUrl: 'http://jellyfin.test',
      apiKey: 'key',
      userId: 'user',
      itemIds: [], // nothing is selected yet on the first visit
      itemTypes: {},
      convertToMp3,
      bitrate: '192k',
    });
  });
  await act(async () => {
    await result.current.sync.handleStartSync();
  });
  return result;
}

beforeEach(() => {
  getTrackRegistry().invalidateAll();
  getTrackRegistry().invalidateDevice(DEVICE);
});

describe('first visit to a synced device', () => {
  const four: Record<string, Change> = {
    t1: 'unchanged',
    t2: 'unchanged',
    t3: 'unchanged',
    t4: 'unchanged',
  };

  it.each([false, true])(
    'shows a track with no record as one to copy (MP3 %s)',
    async (convertToMp3) => {
      device(['t1', 't2', 't3', 't4'], { ...four, t5: 'new' });

      const result = await openPreview(convertToMp3);

      expect(result.current.selections.outOfSyncItems).toContain('album-1');
      expect(result.current.sync.previewData).toMatchObject({
        newTracksCount: 1,
        updatedTracksCount: 0,
        alreadySyncedCount: 4,
      });
      expect(result.current.sync.previewData?.newTracksBytes).toBeGreaterThan(0);
    },
  );

  it('shows a recorded file that is gone as one to copy', async () => {
    device(['t1', 't2', 't3', 't4', 't5'], { ...four, t5: 'new' });

    const result = await openPreview();

    expect(result.current.sync.previewData).toMatchObject({
      newTracksCount: 1,
      alreadySyncedCount: 4,
      newTracksBytes: 5000,
      alreadySyncedBytes: 10000,
    });
  });

  it('shows the files that are going to move as updated', async () => {
    device(['t1', 't2', 't3', 't4', 't5'], { ...four, t5: 'path_changed' });

    const result = await openPreview();

    expect(result.current.sync.previewData).toMatchObject({
      newTracksCount: 0,
      updatedTracksCount: 1,
      alreadySyncedCount: 4,
    });
  });

  it('does not count a track the server no longer has', async () => {
    device(['t1', 't2', 't3', 't4', 'gone'], { ...four, t5: 'unchanged', gone: 'removed' });

    const result = await openPreview();

    expect(result.current.sync.previewData?.alreadySyncedCount).toBe(5);
  });
});
