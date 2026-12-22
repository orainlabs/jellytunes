// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSync } from './useSync';
import type { Album } from '../appTypes';

const albums: Album[] = [
  { Id: 'album-1', Name: 'Abbey Road', AlbumArtist: 'A', ImageTags: {}, ChildCount: 3 },
];

const props = {
  jellyfinConfig: { url: 'https://jellyfin.test', apiKey: 'test-key' },
  userId: 'user-1',
  selectedTracks: new Set(['album-1']),
  selectedArtists: new Set<string>(),
  selectedAlbumArtists: new Set<string>(),
  previouslySyncedItems: new Set(['album-1']),
  syncedItemsInfo: [{ id: 'album-1', name: 'Abbey Road', type: 'album' as const }],
  outOfSyncItems: new Set<string>(),
  artists: [],
  albums,
  playlists: [],
  albumArtists: [],
  genres: [],
  isTickEstimate: false,
  setPreviouslySyncedItems: vi.fn(),
  revalidateDevice: vi.fn().mockResolvedValue(undefined),
};

const found = {
  success: true,
  gone: [{ trackId: 't1', name: 'One.flac' }],
  held: [{ folder: '/music/C/D', tracks: [{ trackId: 't2', name: 'Two.flac' }] }],
};

let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  api = {
    selectFolder: vi.fn().mockResolvedValue('/Volumes/USB'),
    getSyncedItems: vi.fn().mockResolvedValue([]),
    findRemoved: vi.fn().mockResolvedValue(found),
    startSync2: vi.fn().mockResolvedValue({
      success: true,
      tracksCopied: 0,
      tracksFailed: [],
      errors: [],
      tracksSkipped: 3,
      tracksRemoved: 1,
    }),
    removeItems: vi.fn().mockResolvedValue({ removed: 0, errors: [] }),
    onSyncProgress: vi.fn().mockReturnValue(() => {}),
    logError: vi.fn(),
  };
  Object.defineProperty(window, 'api', { value: api, writable: true });
});

async function openPreview(overrides: Partial<typeof props> = {}) {
  const hook = renderHook(() => useSync({ ...props, ...overrides }));
  await act(async () => {
    await hook.result.current.handleSelectSyncFolder('/Volumes/USB');
  });
  await act(async () => {
    hook.result.current.handleStartSync();
  });
  return hook;
}

const confirm = async (hook: Awaited<ReturnType<typeof openPreview>>) => {
  await act(async () => {
    await hook.result.current.executeSyncNow();
  });
  return api.startSync2.mock.calls[0][0];
};

describe('useSync, tracks removed on the server', () => {
  it('looks for them when the preview has items already on the device', async () => {
    const hook = await openPreview();

    expect(api.findRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ itemIds: ['album-1'], destinationPath: '/Volumes/USB' }),
    );
    expect(hook.result.current.removalCheck).toEqual({
      status: 'done',
      found: { gone: found.gone, held: found.held },
    });
  });

  it('does not look when nothing selected is on the device yet', async () => {
    await openPreview({ syncedItemsInfo: [], previouslySyncedItems: new Set() });
    expect(api.findRemoved).not.toHaveBeenCalled();
  });

  it('confirms the listed tracks, not those of a folder left unticked', async () => {
    const hook = await openPreview();
    const sent = await confirm(hook);

    expect(sent.confirmedRemovals).toEqual(['t1']);
    expect(hook.result.current.syncSuccessData?.removed).toBe(1);
  });

  it('confirms the tracks of a ticked folder too', async () => {
    const hook = await openPreview();
    act(() => hook.result.current.toggleRemovalFolder('/music/C/D'));
    const sent = await confirm(hook);

    expect(sent.confirmedRemovals).toEqual(['t1', 't2']);
  });

  it('confirms nothing that was not shown yet', async () => {
    api.findRemoved.mockReturnValue(new Promise(() => {}));
    const hook = await openPreview();
    const sent = await confirm(hook);

    expect(sent.confirmedRemovals).toEqual([]);
  });

  it('confirms nothing when the check fails', async () => {
    api.findRemoved.mockRejectedValue(new Error('offline'));
    const hook = await openPreview();

    expect(hook.result.current.removalCheck).toBeNull();
    expect((await confirm(hook)).confirmedRemovals).toEqual([]);
  });
});
