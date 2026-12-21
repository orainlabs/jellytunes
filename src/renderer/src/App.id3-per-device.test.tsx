// @vitest-environment jsdom
// Legacy ID3 tags belong to one destination. A destination that never chose them
// must not take them from the one that was open before: its files would be
// re-tagged without anyone asking.
import { render, screen, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import App from './App';

const stored = new Map<string, object>();

const mockApi = {
  checkForUpdates: vi.fn().mockResolvedValue(null),
  logWarn: vi.fn(),
  logError: vi.fn(),
  getSyncedTracks: vi.fn().mockResolvedValue([]),
  listUsbDevices: vi.fn().mockResolvedValue([]),
  onUsbAttach: vi.fn().mockReturnValue(() => {}),
  onUsbDetach: vi.fn().mockReturnValue(() => {}),
  getDeviceInfo: vi.fn().mockResolvedValue({ total: 32e9, free: 16e9, used: 16e9 }),
  getFilesystem: vi.fn().mockResolvedValue('exfat'),
  getSyncedItems: vi.fn().mockResolvedValue([{ id: 'alb', name: 'Album', type: 'album' }]),
  analyzeDiff: vi.fn().mockResolvedValue({ success: true, items: [] }),
  estimateSize: vi.fn().mockResolvedValue({ trackCount: 0, totalBytes: 0, formatBreakdown: {} }),
  onSyncProgress: vi.fn().mockReturnValue(() => {}),
  getDeviceSyncInfo: vi.fn().mockResolvedValue(null),
  // Answers like the database: defaults plus what was saved for that path
  getDeviceSettings: vi.fn(async (path: string) => ({
    convertToMp3: false,
    bitrate: '192k',
    coverArtMode: 'embed',
    id3TagVersion: 'v2.4',
    ...stored.get(path),
  })),
  saveDeviceSettings: vi.fn(async (path: string, patch: object) => {
    stored.set(path, { ...stored.get(path), ...patch });
    return true;
  }),
  isFfmpegAvailable: vi.fn().mockResolvedValue(true),
  getVersion: vi.fn().mockResolvedValue('0.0.0'),
  getDeviceId: vi.fn().mockResolvedValue('device-id'),
  saveSession: vi.fn().mockResolvedValue({ success: true }),
  loadSession: vi.fn().mockResolvedValue(
    JSON.stringify({
      authKind: 'apikey',
      url: 'https://jellyfin.local',
      apiKey: 'key',
      userId: '0123456789abcdef0123456789abcdef',
    }),
  ),
  clearSession: vi.fn().mockResolvedValue(undefined),
  isSessionStorageAvailable: vi.fn().mockResolvedValue(true),
  isSnap: vi.fn().mockResolvedValue(false),
  checkSnapPermissions: vi.fn().mockResolvedValue({ isSnap: false, interfaces: [] }),
};

beforeAll(() => {
  Object.defineProperty(window, 'api', { value: mockApi, writable: true });
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      Id: '0123456789abcdef0123456789abcdef',
      Name: 'user',
      Items: [],
      TotalRecordCount: 0,
    }),
  }) as unknown as typeof fetch;
});
afterEach(() => {
  localStorage.clear();
  stored.clear();
});

const destination = (path: string) =>
  screen
    .getAllByTestId('device-item')
    .find((el) => el.getAttribute('data-device-path') === path) as HTMLElement;

const analyzedVersions = (path: string) =>
  mockApi.analyzeDiff.mock.calls
    .filter((c) => c[0].destinationPath === path)
    .map((c) => c[0].options.id3TagVersion);

describe('App: the legacy ID3 setting stays with its destination', () => {
  it('opens a USB drive that was never saved with modern tags', async () => {
    mockApi.listUsbDevices.mockResolvedValue([
      {
        device: '/dev/disk9',
        displayName: 'stick',
        size: 32e9,
        mountpoints: [{ path: '/mnt/usb' }],
        isRemovable: true,
      },
    ]);
    localStorage.setItem(
      'jellytunes_destinations',
      JSON.stringify([{ id: '1', name: 'a', path: '/mnt/a', id3TagVersion: 'v2.3' }]),
    );
    render(<App />);
    await waitFor(() => expect(destination('/mnt/usb')).toBeDefined());

    await act(async () => destination('/mnt/a').click());
    await waitFor(() =>
      expect(screen.getByTestId('id3-legacy-toggle')).toHaveAttribute('aria-checked', 'true'),
    );
    await act(async () => destination('/mnt/usb').click());

    await waitFor(() =>
      expect(screen.getByTestId('id3-legacy-toggle')).toHaveAttribute('aria-checked', 'false'),
    );
    expect(analyzedVersions('/mnt/usb')).toEqual(['v2.4']);
  });

  it('opens a destination with no saved setting with modern tags', async () => {
    localStorage.setItem(
      'jellytunes_destinations',
      JSON.stringify([
        { id: '1', name: 'a', path: '/mnt/a', id3TagVersion: 'v2.3' },
        { id: '2', name: 'b', path: '/mnt/b' },
      ]),
    );
    render(<App />);
    await waitFor(() => expect(destination('/mnt/a')).toBeDefined());

    await act(async () => destination('/mnt/a').click());
    await waitFor(() =>
      expect(screen.getByTestId('id3-legacy-toggle')).toHaveAttribute('aria-checked', 'true'),
    );
    await act(async () => destination('/mnt/b').click());

    await waitFor(() =>
      expect(screen.getByTestId('id3-legacy-toggle')).toHaveAttribute('aria-checked', 'false'),
    );
    expect(analyzedVersions('/mnt/b')).toEqual(['v2.4']);
  });
});
