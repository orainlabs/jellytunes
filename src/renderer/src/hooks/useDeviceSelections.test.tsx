// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// Mock the track registry before importing useDeviceSelections
const mockRegistry = {
  loadDeviceSyncedTracks: vi.fn().mockResolvedValue(undefined),
  ensureItemTracks: vi.fn().mockResolvedValue(undefined),
  setItemTicks: vi.fn(),
  setItemTypes: vi.fn(),
  fetchTracksForItems: vi.fn().mockResolvedValue(true),
  calculateSize: vi.fn().mockReturnValue({ total: null, isTickEstimate: false }),
  getSyncedMusicBytes: vi.fn().mockReturnValue(0),
  invalidateAll: vi.fn(),
  invalidateItem: vi.fn(),
  invalidateDevice: vi.fn(),
  isDeviceLoading: vi.fn().mockReturnValue(false),
  getItemTrackIds: vi.fn().mockReturnValue([]),
  getItemType: vi.fn().mockReturnValue('artist'),
  hasItemTracks: vi.fn().mockReturnValue(false),
  countRemoveTracks: vi.fn().mockReturnValue(0),
  countRemoveBytes: vi.fn().mockReturnValue(0),
};

vi.mock('./useTrackRegistry', () => ({
  getTrackRegistry: () => mockRegistry,
  createTrackRegistry: () => mockRegistry,
}));

const defaultOptions = {
  serverUrl: 'https://jellyfin.test',
  apiKey: 'test-key',
  userId: 'user-1',
  itemIds: ['artist-1', 'album-1', 'playlist-1'],
  itemTypes: {
    'artist-1': 'artist' as const,
    'album-1': 'album' as const,
    'playlist-1': 'playlist' as const,
  },
  convertToMp3: false,
  bitrate: '192k' as const,
  coverArtMode: 'embed' as const,
};

const mockApi = {
  getSyncedItems: vi.fn().mockResolvedValue([]),
  getSyncedTracks: vi.fn().mockResolvedValue([]),
  getTracksForItem: vi.fn().mockResolvedValue({ tracks: [], errors: [] }),
  getTracksForItems: vi.fn().mockResolvedValue({ tracks: [], errors: [] }),
  analyzeDiff: vi.fn().mockResolvedValue({
    success: true,
    items: [],
    totals: { newTracks: 0, metadataChanged: 0, removed: 0, pathChanged: 0, unchanged: 0 },
  }),
  logWarn: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'api', { value: mockApi, writable: true });
  // Reset mock registry state
  mockRegistry.loadDeviceSyncedTracks.mockResolvedValue(undefined);
  mockRegistry.ensureItemTracks.mockResolvedValue(undefined);
  mockRegistry.setItemTicks.mockClear();
  mockRegistry.setItemTypes.mockClear();
  mockRegistry.fetchTracksForItems.mockResolvedValue(true);
  mockRegistry.calculateSize.mockReturnValue({ total: null, isTickEstimate: false });
  mockRegistry.getSyncedMusicBytes.mockReturnValue(0);
  mockRegistry.getItemTrackIds.mockReturnValue([]);
  mockRegistry.getItemType.mockReturnValue('artist');
  mockRegistry.countRemoveBytes.mockReturnValue(0);
});

afterEach(() => {
  vi.clearAllMocks();
});

// Dynamic import to ensure mocks are set up before module loads
import { useDeviceSelections } from './useDeviceSelections';

describe('useDeviceSelections', () => {
  describe('activateDevice', () => {
    it('fresh install: getSyncedItems called, analyzeDiff NOT called (idsToAnalyze is empty)', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(mockApi.getSyncedItems).toHaveBeenCalledWith('/Volumes/USB');
      expect(mockApi.analyzeDiff).not.toHaveBeenCalled();
    });

    it('with items synced: analyzeDiff called only with idsToAnalyze (not all IDs)', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      mockApi.analyzeDiff.mockResolvedValue({
        success: true,
        items: [],
        totals: { newTracks: 0, metadataChanged: 0, removed: 0, pathChanged: 0, unchanged: 0 },
      });

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(1);
      const analyzeDiffCall = mockApi.analyzeDiff.mock.calls[0][0];
      expect(analyzeDiffCall.itemIds).toEqual(['artist-1']);
      expect(analyzeDiffCall.itemIds).not.toEqual(defaultOptions.itemIds);
    });

    it('calls loadDeviceSyncedTracks for device size calculation', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);
      mockRegistry.loadDeviceSyncedTracks.mockResolvedValue(undefined);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(mockRegistry.loadDeviceSyncedTracks).toHaveBeenCalledWith('/Volumes/USB');
    });
  });

  describe('removeDevice', () => {
    it('reads the device again when the same path is activated after removing it', async () => {
      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      act(() => {
        result.current.removeDevice('/Volumes/USB');
      });
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(mockApi.getSyncedItems).toHaveBeenCalledTimes(2);
    });
  });

  describe('another device on the same path', () => {
    it('reads it again instead of showing what the previous one had', async () => {
      const hasDeviceChanged = vi.fn().mockResolvedValue(false);
      Object.defineProperty(window, 'api', {
        value: { ...mockApi, hasDeviceChanged },
        writable: true,
      });
      mockApi.getSyncedItems.mockResolvedValueOnce([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      expect(result.current.selectedTracks.has('artist-1')).toBe(true);

      hasDeviceChanged.mockResolvedValue(true);
      mockApi.getSyncedItems.mockResolvedValue([]);
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(result.current.selectedTracks.has('artist-1')).toBe(false);
      expect(mockRegistry.invalidateDevice).toHaveBeenCalledWith('/Volumes/USB');
    });

    it('drops a slow activation of the previous device that ends after the swap', async () => {
      const hasDeviceChanged = vi.fn().mockResolvedValue(false);
      Object.defineProperty(window, 'api', {
        value: { ...mockApi, hasDeviceChanged },
        writable: true,
      });
      mockApi.getSyncedItems.mockResolvedValueOnce([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      let finishFirstComparison: (value: unknown) => void = () => {};
      mockApi.analyzeDiff.mockReturnValueOnce(
        new Promise((resolve) => (finishFirstComparison = resolve)),
      );

      const { result } = renderHook(() => useDeviceSelections());
      let first: Promise<void> = Promise.resolve();
      await act(async () => {
        first = result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      hasDeviceChanged.mockResolvedValue(true);
      mockApi.getSyncedItems.mockResolvedValue([]);
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      await act(async () => {
        finishFirstComparison({ success: true, items: [] });
        await first;
      });

      expect(result.current.selectedTracks.has('artist-1')).toBe(false);
      expect(result.current.syncedItemsInfo).toEqual([]);
    });

    it('does not bring a removed device back when its activation ends', async () => {
      mockApi.getSyncedItems.mockResolvedValueOnce([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      let finishComparison: (value: unknown) => void = () => {};
      mockApi.analyzeDiff.mockReturnValueOnce(
        new Promise((resolve) => (finishComparison = resolve)),
      );

      const { result } = renderHook(() => useDeviceSelections());
      // Sizes from ticks only, so that the other device asks for no tracks
      const options = { ...defaultOptions, convertToMp3: true };
      let activation: Promise<void> = Promise.resolve();
      await act(async () => {
        activation = result.current.activateDevice('/Volumes/USB', options);
      });
      act(() => {
        result.current.removeDevice('/Volumes/USB');
      });
      await act(async () => {
        finishComparison({ success: true, items: [] });
        await activation;
        await result.current.activateDevice('/Volumes/OTHER', options);
      });

      expect(result.current.activeDevicePath).toBe('/Volumes/OTHER');
      expect(result.current.syncedItemsInfo).toEqual([]);
      expect(mockRegistry.fetchTracksForItems).not.toHaveBeenCalled();
    });
  });

  describe('toggleItem', () => {
    it('selects an item correctly', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.toggleItem('album-1');
      });

      expect(result.current.selectedTracks.has('album-1')).toBe(true);
    });

    it('deselects an already-selected item correctly', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.toggleItem('album-1');
      });
      expect(result.current.selectedTracks.has('album-1')).toBe(true);

      await act(async () => {
        result.current.toggleItem('album-1');
      });
      expect(result.current.selectedTracks.has('album-1')).toBe(false);
    });

    it('fetches real track data for a newly selected uncached item (convertToMp3=false)', async () => {
      vi.useFakeTimers();
      mockApi.getSyncedItems.mockResolvedValue([]);
      mockRegistry.getItemTrackIds.mockReturnValue([]); // uncached

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      mockRegistry.fetchTracksForItems.mockClear();

      await act(async () => {
        result.current.toggleItem('album-1');
        vi.advanceTimersByTime(500);
      });

      vi.useRealTimers();
      expect(mockRegistry.fetchTracksForItems).toHaveBeenCalledWith(
        ['album-1'],
        '/Volumes/USB',
        expect.objectContaining({
          serverUrl: defaultOptions.serverUrl,
          apiKey: defaultOptions.apiKey,
          userId: defaultOptions.userId,
        }),
      );
    });

    it('does NOT fetch when deselecting an item', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.toggleItem('album-1'); // select
      });
      mockRegistry.fetchTracksForItems.mockClear();

      await act(async () => {
        result.current.toggleItem('album-1'); // deselect
      });

      expect(mockRegistry.fetchTracksForItems).not.toHaveBeenCalled();
    });

    it('does NOT fetch when convertToMp3=true (tick estimation only)', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', {
          ...defaultOptions,
          convertToMp3: true,
        });
      });
      mockRegistry.fetchTracksForItems.mockClear();

      await act(async () => {
        result.current.toggleItem('album-1');
      });

      expect(mockRegistry.fetchTracksForItems).not.toHaveBeenCalled();
    });

    it('does NOT fetch for an already-cached item', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);
      mockRegistry.getItemTrackIds.mockReturnValue(['track-1']); // already cached

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      mockRegistry.fetchTracksForItems.mockClear();

      await act(async () => {
        result.current.toggleItem('album-1');
      });

      expect(mockRegistry.fetchTracksForItems).not.toHaveBeenCalled();
    });
  });

  describe('ORAIN-0551: viewType overrides registry last-write-wins routing', () => {
    it('routes a shared id to selectedArtists when viewType="artist" even if registry says albumArtist', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);
      // Simulate the bug condition: the registry says the id is an albumArtist
      // (because the album-artist list was registered after the artist list).
      mockRegistry.getItemType.mockImplementation((id: string) =>
        id === 'shared-id' ? 'albumArtist' : 'artist',
      );

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      // User clicks the id from the Artists view — caller passes viewType='artist'.
      await act(async () => {
        result.current.toggleItem('shared-id', 'artist');
      });

      // Must land in selectedArtists, not selectedAlbumArtists.
      expect(result.current.selectedArtists.has('shared-id')).toBe(true);
      expect(result.current.selectedAlbumArtists.has('shared-id')).toBe(false);
      expect(result.current.selectedTracks.has('shared-id')).toBe(true);
    });

    it('routes a shared id to selectedAlbumArtists when viewType="albumArtist" even if registry says artist', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);
      mockRegistry.getItemType.mockImplementation((id: string) =>
        id === 'shared-id' ? 'artist' : 'albumArtist',
      );

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.toggleItem('shared-id', 'albumArtist');
      });

      expect(result.current.selectedAlbumArtists.has('shared-id')).toBe(true);
      expect(result.current.selectedArtists.has('shared-id')).toBe(false);
    });

    it('falls back to the registry type when viewType is omitted (back-compat)', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);
      mockRegistry.getItemType.mockReturnValue('albumArtist');

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.toggleItem('artist-1');
      });

      expect(result.current.selectedAlbumArtists.has('artist-1')).toBe(true);
      expect(result.current.selectedArtists.has('artist-1')).toBe(false);
    });

    it('upgrade: selecting the same id as artist when it is already an albumArtist migrates it', async () => {
      // Mutual exclusion is enforced at toggleItem: the same Jellyfin id cannot
      // coexist in both typed sets. Clicking artist for an id already in
      // albumArtists is an "upgrade" — the id migrates to artists, removing it
      // from albumArtists. This signals that the next sync should pick up the
      // additional tracks covered by the broader artist query.
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      // Select as albumArtist first.
      await act(async () => {
        result.current.toggleItem('shared-id', 'albumArtist');
      });
      expect(result.current.selectedAlbumArtists.has('shared-id')).toBe(true);
      expect(result.current.selectedArtists.has('shared-id')).toBe(false);

      // Upgrade: click as artist → migrates from albumArtists to artists.
      await act(async () => {
        result.current.toggleItem('shared-id', 'artist');
      });
      expect(result.current.selectedArtists.has('shared-id')).toBe(true);
      expect(result.current.selectedAlbumArtists.has('shared-id')).toBe(false);
      expect(result.current.selectedTracks.has('shared-id')).toBe(true);
    });

    it('upgrade: invalidates cached tracks and refetches the broader artist set', async () => {
      // The id was fetched as albumArtist (AlbumArtistIds= → solo albums only), so its
      // tracks are already cached. Upgrading to artist (ArtistIds= → superset incl.
      // collaborations) must drop the stale narrower cache and refetch — otherwise the
      // size/track-count preview stays frozen at the album-artist values.
      vi.useFakeTimers();
      mockApi.getSyncedItems.mockResolvedValue([]);
      // Simulate the cache being present for the upgraded id, and cleared by invalidateItem.
      const cached = new Set(['shared-id']);
      mockRegistry.hasItemTracks.mockImplementation((id: string) => cached.has(id));
      mockRegistry.invalidateItem.mockImplementation((id: string) => cached.delete(id));

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.toggleItem('shared-id', 'albumArtist');
      });
      mockRegistry.invalidateItem.mockClear();
      mockRegistry.fetchTracksForItems.mockClear();

      await act(async () => {
        result.current.toggleItem('shared-id', 'artist'); // upgrade
        vi.advanceTimersByTime(500);
      });
      vi.useRealTimers();

      expect(mockRegistry.invalidateItem).toHaveBeenCalledWith('shared-id');
      expect(mockRegistry.fetchTracksForItems).toHaveBeenCalledWith(
        expect.arrayContaining(['shared-id']),
        '/Volumes/USB',
        expect.objectContaining({ serverUrl: defaultOptions.serverUrl }),
      );

      mockRegistry.hasItemTracks.mockReturnValue(false);
      mockRegistry.invalidateItem.mockReset();
    });

    it('no-op: clicking albumArtist for an id already in selectedArtists does nothing', async () => {
      // Artist query is the superset — once an id is selected as artist,
      // adding it as albumArtist would be a downgrade. The click is silently
      // ignored so the user cannot accidentally narrow their selection.
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      // Select as artist first.
      await act(async () => {
        result.current.toggleItem('shared-id', 'artist');
      });
      expect(result.current.selectedArtists.has('shared-id')).toBe(true);

      // No-op: click albumArtist for the same id → nothing changes.
      await act(async () => {
        result.current.toggleItem('shared-id', 'albumArtist');
      });
      expect(result.current.selectedArtists.has('shared-id')).toBe(true);
      expect(result.current.selectedAlbumArtists.has('shared-id')).toBe(false);
    });
  });

  describe('selectItems', () => {
    it('adds multiple items to selectedItems', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.selectItems([{ Id: 'artist-1' }, { Id: 'album-2' }, { Id: 'playlist-1' }]);
      });

      expect(result.current.selectedTracks.has('artist-1')).toBe(true);
      expect(result.current.selectedTracks.has('album-2')).toBe(true);
      expect(result.current.selectedTracks.has('playlist-1')).toBe(true);
    });

    it('fetches real track data for newly added uncached items', async () => {
      vi.useFakeTimers();
      mockApi.getSyncedItems.mockResolvedValue([]);
      mockRegistry.getItemTrackIds.mockReturnValue([]); // uncached

      const { result } = renderHook(() => useDeviceSelections());
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      mockRegistry.fetchTracksForItems.mockClear();

      await act(async () => {
        result.current.selectItems([{ Id: 'artist-1' }, { Id: 'album-1' }]);
        vi.advanceTimersByTime(500);
      });

      vi.useRealTimers();
      expect(mockRegistry.fetchTracksForItems).toHaveBeenCalledTimes(1);
      const [ids, path] = mockRegistry.fetchTracksForItems.mock.calls[0];
      expect(new Set(ids)).toEqual(new Set(['artist-1', 'album-1']));
      expect(path).toBe('/Volumes/USB');
    });
  });

  describe('clearSelection', () => {
    it('empties selectedItems', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.selectItems([{ Id: 'artist-1' }, { Id: 'album-1' }]);
      });
      expect(result.current.selectedTracks.size).toBeGreaterThan(0);

      await act(async () => {
        result.current.clearSelection();
      });

      expect(result.current.selectedTracks.size).toBe(0);
    });
  });

  describe('removeDevice', () => {
    it('clears state and activeDevicePath', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(result.current.activeDevicePath).toBe('/Volumes/USB');

      act(() => {
        result.current.removeDevice('/Volumes/USB');
      });

      expect(result.current.activeDevicePath).toBe(null);
      expect(result.current.selectedTracks.size).toBe(0);
    });
  });

  describe('rapid device switching', () => {
    it('maintains correct state for the last activated device', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB1', defaultOptions);
      });

      await act(async () => {
        result.current.selectItems([{ Id: 'artist-1' }]);
      });

      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'album-1', name: 'Album One', type: 'album' as const },
      ]);

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB2', {
          ...defaultOptions,
          itemIds: ['album-1'],
          itemTypes: { 'album-1': 'album' as const },
        });
      });

      expect(result.current.activeDevicePath).toBe('/Volumes/USB2');
      expect(result.current.selectedTracks.has('artist-1')).toBe(false);
    });
  });

  describe('outOfSyncItems', () => {
    it('populated when analyzeDiff returns items with changes', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      mockApi.analyzeDiff.mockResolvedValue({
        success: true,
        items: [
          {
            itemId: 'artist-1',
            itemName: 'The Beatles',
            itemType: 'artist',
            changes: [],
            summary: { new: 0, metadataChanged: 1, removed: 0, pathChanged: 0, unchanged: 0 },
          },
        ],
        totals: { newTracks: 0, metadataChanged: 1, removed: 0, pathChanged: 0, unchanged: 0 },
      });

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(result.current.outOfSyncItems.has('artist-1')).toBe(true);
    });

    it('second activateDevice with SAME path+options skips analyzeDiff (no unnecessary recalculation)', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      mockApi.analyzeDiff.mockResolvedValue({
        success: true,
        items: [],
        totals: { newTracks: 0, metadataChanged: 0, removed: 0, pathChanged: 0, unchanged: 0 },
      });

      const { result } = renderHook(() => useDeviceSelections());

      // First activation
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      // Second activation — same path AND same options → must NOT trigger analyzeDiff
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      // analyzeDiff should be called exactly once (first activation), not twice
      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(1);
      // getSyncedItems also skipped when cache key unchanged and path already active
      expect(mockApi.getSyncedItems).toHaveBeenCalledTimes(1);
    });

    it('second activateDevice with DIFFERENT itemIds retriggers analyzeDiff', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);

      const { result } = renderHook(() => useDeviceSelections());

      // First activation
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      // Second activation with different selection
      const differentOptions = {
        ...defaultOptions,
        itemIds: ['artist-1', 'album-1'],
        itemTypes: { 'artist-1': 'artist' as const, 'album-1': 'album' as const },
      };
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', differentOptions);
      });

      // analyzeDiff should be called again for the new itemIds
      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(2);
    });
  });

  describe('invalidateCache', () => {
    it('after invalidation, activateDevice re-runs analyzeDiff even with same params', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);

      const { result } = renderHook(() => useDeviceSelections());

      // First activation
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(1);

      // Invalidate cache (simulates library refresh detecting server changes)
      await act(async () => {
        result.current.invalidateCache();
      });

      // Second activation with SAME params → should re-run because cache was invalidated
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(2);
    });
  });

  describe('revalidateDevice', () => {
    it('re-runs analyzeDiff with the same params as last activation', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);

      const { result } = renderHook(() => useDeviceSelections());

      // First activation with specific options
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(1);

      // revalidateDevice should call activateDevice again with same params
      await act(async () => {
        await result.current.revalidateDevice();
      });

      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(2);
    });
  });

  describe('updateConvertOptions', () => {
    it('smoke test: calls without throwing', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      await act(async () => {
        result.current.updateConvertOptions(true, '320k', 'companion');
      });
    });

    it('skips fetch when uncached items exceed MAX_UNCACHED_FETCH_COUNT', async () => {
      vi.useFakeTimers();
      mockApi.getSyncedItems.mockResolvedValue([]);
      // Create 60 items (exceeds threshold of 50)
      const largeItemIds = Array.from({ length: 60 }, (_, i) => `album-${i}`);
      const largeItemTypes = Object.fromEntries(largeItemIds.map((id) => [id, 'album' as const]));
      // Mock registry.getItemTrackIds to return empty (uncached)
      mockRegistry.getItemTrackIds.mockReturnValue([]);
      mockRegistry.fetchTracksForItems.mockClear();

      const { result } = renderHook(() => useDeviceSelections());

      // Activate with convertToMp3=true first
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', {
          ...defaultOptions,
          itemIds: largeItemIds,
          itemTypes: largeItemTypes,
          convertToMp3: true,
        });
      });
      mockRegistry.fetchTracksForItems.mockClear();

      // Switch to convertToMp3=false - should skip fetch due to threshold
      await act(async () => {
        result.current.updateConvertOptions(false, '320k');
        vi.advanceTimersByTime(0); // flush microtasks
      });

      vi.useRealTimers();

      // Verify fetch was NOT called (skipped due to threshold)
      expect(mockRegistry.fetchTracksForItems).not.toHaveBeenCalled();
    });

    it('persists coverArtMode change across revalidation', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      mockApi.analyzeDiff.mockResolvedValue({
        success: true,
        items: [],
        totals: { newTracks: 0, metadataChanged: 0, removed: 0, pathChanged: 0, unchanged: 0 },
      });

      const { result } = renderHook(() => useDeviceSelections());

      // First activation with embed mode
      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(1);
      expect(mockApi.analyzeDiff.mock.calls[0][0].options.coverArtMode).toBe('embed');

      // Change coverArtMode to companion
      await act(async () => {
        result.current.updateConvertOptions(false, '192k', 'companion');
      });

      // Revalidate should use companion mode in the next analyzeDiff call
      await act(async () => {
        await result.current.revalidateDevice();
      });

      expect(mockApi.analyzeDiff).toHaveBeenCalledTimes(2);
      expect(mockApi.analyzeDiff.mock.calls[1][0].options.coverArtMode).toBe('companion');
    });
  });

  describe('projectedAudioBytes (ORAIN-0528)', () => {
    it('returns 0 when all synced items are deselected (WILL REMOVE) and no new selected', async () => {
      // Set up: device has 200 MB synced across two items.
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
        { id: 'album-1', name: 'Abbey Road', type: 'album' as const },
      ]);
      mockApi.analyzeDiff.mockResolvedValue({
        success: true,
        items: [],
        totals: { newTracks: 0, metadataChanged: 0, removed: 0, pathChanged: 0, unchanged: 0 },
      });
      // After activation, scheduleSyncedMusicRecalc calls getSyncedMusicBytes → 200 MB
      mockRegistry.getSyncedMusicBytes.mockReturnValue(200 * 1024 * 1024);
      // Removing BOTH items accounts for the full 200 MB
      mockRegistry.countRemoveBytes.mockReturnValue(200 * 1024 * 1024);
      // calculateSize returns null when nothing is selected
      mockRegistry.calculateSize.mockReturnValue({ total: null, isTickEstimate: false });

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });

      // Wait for scheduleSyncedMusicRecalc's setTimeout(0) to fire
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // Default selection is all synced items — deselect all of them.
      await act(async () => {
        result.current.toggleItem('artist-1');
        result.current.toggleItem('album-1');
      });

      // With nothing selected, projectedAudioBytes should be 0 (synced 200 MB - 200 MB removed).
      expect(result.current.projectedAudioBytes).toBe(0);
    });

    it('returns calculateSize total when at least one item is selected', async () => {
      mockApi.getSyncedItems.mockResolvedValue([
        { id: 'artist-1', name: 'The Beatles', type: 'artist' as const },
      ]);
      mockApi.analyzeDiff.mockResolvedValue({
        success: true,
        items: [],
        totals: { newTracks: 0, metadataChanged: 0, removed: 0, pathChanged: 0, unchanged: 0 },
      });
      mockRegistry.getSyncedMusicBytes.mockReturnValue(100 * 1024 * 1024);
      // calculateSize returns 80 MB (e.g., one item selected with partial size)
      mockRegistry.calculateSize.mockReturnValue({
        total: 80 * 1024 * 1024,
        isTickEstimate: false,
      });

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', defaultOptions);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // When calculateSize returns a total, projectedAudioBytes == that total.
      expect(result.current.projectedAudioBytes).toBe(80 * 1024 * 1024);
      // countRemoveBytes should NOT have been called — short-circuit on calculateSize.
      expect(mockRegistry.countRemoveBytes).not.toHaveBeenCalled();
    });

    it('returns null when device is not yet activated', () => {
      const { result } = renderHook(() => useDeviceSelections());
      expect(result.current.projectedAudioBytes).toBeNull();
    });
  });

  describe('ORAIN-0534: Artist vs AlbumArtist selection separation', () => {
    it('selectedArtists and selectedAlbumArtists are exposed as independent sets', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', {
          ...defaultOptions,
          itemIds: ['shared-id', 'artist-only', 'albumArtist-only'],
          itemTypes: {
            'shared-id': 'artist' as const,
            'artist-only': 'artist' as const,
            'albumArtist-only': 'albumArtist' as const,
          },
        });
      });

      // API surface must expose both sets independently
      expect(result.current.selectedArtists).toBeDefined();
      expect(result.current.selectedAlbumArtists).toBeDefined();
      expect(result.current.selectedArtists).not.toBe(result.current.selectedAlbumArtists);
    });

    it('toggling an artist id does NOT add it to selectedAlbumArtists', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', {
          ...defaultOptions,
          itemIds: ['shared-id'],
          itemTypes: { 'shared-id': 'artist' as const },
        });
      });

      await act(async () => {
        result.current.toggleItem('shared-id');
      });

      expect(result.current.selectedArtists.has('shared-id')).toBe(true);
      // The cross-leak bug: same Set<string> used for both — must be independent
      expect(result.current.selectedAlbumArtists.has('shared-id')).toBe(false);
    });

    it('toggling an albumArtist id does NOT add it to selectedArtists', async () => {
      mockApi.getSyncedItems.mockResolvedValue([]);
      // Mock registry.getItemType to return albumArtist for this test
      mockRegistry.getItemType.mockReturnValue('albumArtist');

      const { result } = renderHook(() => useDeviceSelections());

      await act(async () => {
        await result.current.activateDevice('/Volumes/USB', {
          ...defaultOptions,
          itemIds: ['shared-id'],
          itemTypes: { 'shared-id': 'albumArtist' as const },
        });
      });

      await act(async () => {
        result.current.toggleItem('shared-id');
      });

      expect(result.current.selectedAlbumArtists.has('shared-id')).toBe(true);
      expect(result.current.selectedArtists.has('shared-id')).toBe(false);
    });
  });
});
