// @vitest-environment jsdom
// A new bitrate or conversion setting changes what the next sync will do, so
// the device is compared again and the preview does not show stale results.
import { render, screen, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import App from './App';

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
  getDeviceSettings: vi.fn().mockResolvedValue(null),
  saveDeviceSettings: vi.fn().mockResolvedValue(undefined),
  analyzeDiff: vi.fn().mockResolvedValue({ success: true, items: [] }),
  estimateSize: vi.fn().mockResolvedValue({ trackCount: 0, totalBytes: 0, formatBreakdown: {} }),
  onSyncProgress: vi.fn().mockReturnValue(() => {}),
  getDeviceSyncInfo: vi.fn().mockResolvedValue(null),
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
afterEach(() => localStorage.clear());

const lastOptions = () => mockApi.analyzeDiff.mock.calls.at(-1)?.[0].options;

describe('App: the preview follows the conversion settings', () => {
  it('compares the device again after a conversion or bitrate change', async () => {
    localStorage.setItem(
      'jellytunes_destinations',
      JSON.stringify([{ id: '1', name: 'a', path: '/mnt/a' }]),
    );
    render(<App />);
    const destination = () =>
      screen
        .getAllByTestId('device-item')
        .find((el) => el.getAttribute('data-device-path') === '/mnt/a') as HTMLElement;
    await waitFor(() => expect(destination()).toBeDefined());
    await act(async () => destination().click());
    await waitFor(() => expect(mockApi.analyzeDiff).toHaveBeenCalled());

    await act(async () => screen.getByTestId('mp3-toggle').click());
    await waitFor(() => expect(lastOptions()).toMatchObject({ convertToMp3: true }));

    await act(async () => screen.getByRole('button', { name: '128k' }).click());
    await waitFor(() =>
      expect(lastOptions()).toMatchObject({ convertToMp3: true, bitrate: '128k' }),
    );

    await act(async () => screen.getByTestId('mp3-toggle').click());
    await waitFor(() => expect(lastOptions()).toMatchObject({ convertToMp3: false }));
  });

  it('compares the device again after a cover art change', async () => {
    localStorage.setItem(
      'jellytunes_destinations',
      JSON.stringify([{ id: '1', name: 'a', path: '/mnt/a' }]),
    );
    render(<App />);
    const destination = () =>
      screen
        .getAllByTestId('device-item')
        .find((el) => el.getAttribute('data-device-path') === '/mnt/a') as HTMLElement;
    await waitFor(() => expect(destination()).toBeDefined());
    await act(async () => destination().click());
    await waitFor(() => expect(mockApi.analyzeDiff).toHaveBeenCalled());

    await act(async () => screen.getByRole('button', { name: 'Folder image' }).click());

    await waitFor(() => expect(lastOptions()).toMatchObject({ coverArtMode: 'companion' }));
  });
});
