// @vitest-environment jsdom
// Conversion, bitrate, cover art and ID3 version belong to one destination,
// saved or not. None of them follows the user to the next drive.
import { render, screen, act, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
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
  analyzeDiff: vi.fn().mockResolvedValue({ success: true, items: [] }),
  estimateSize: vi.fn().mockResolvedValue({ trackCount: 0, totalBytes: 0, formatBreakdown: {} }),
  onSyncProgress: vi.fn().mockReturnValue(() => {}),
  getDeviceSyncInfo: vi.fn().mockResolvedValue(null),
  getDeviceSettings: vi.fn(),
  saveDeviceSettings: vi.fn(),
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

const DEFAULTS = {
  convertToMp3: false,
  bitrate: '192k',
  coverArtMode: 'embed',
  id3TagVersion: 'v2.4',
};
// Stands in for the database: it outlives the window, like the real one
const stored = new Map<string, object>();
const read = async (path: string) => ({ ...DEFAULTS, ...stored.get(path) });

beforeEach(() => {
  stored.clear();
  mockApi.analyzeDiff.mockClear();
  mockApi.getDeviceSettings.mockReset().mockImplementation(read);
  mockApi.saveDeviceSettings.mockReset().mockImplementation(async (path: string, patch: object) => {
    stored.set(path, { ...stored.get(path), ...patch });
    return true;
  });
  mockApi.listUsbDevices.mockResolvedValue(
    ['/mnt/usb', '/mnt/other'].map((path, i) => ({
      device: `/dev/disk${i}`,
      displayName: `stick ${i}`,
      size: 32e9,
      mountpoints: [{ path }],
      isRemovable: true,
    })),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const destination = (path: string) =>
  screen
    .getAllByTestId('device-item')
    .find((el) => el.getAttribute('data-device-path') === path) as HTMLElement;

const open = async (path: string) => {
  // The first render of the whole app is slow on a loaded machine
  await waitFor(() => expect(destination(path)).toBeDefined(), { timeout: 5000 });
  await act(async () => destination(path).click());
};

const lastAnalyzed = (path: string) =>
  mockApi.analyzeDiff.mock.calls.filter((c) => c[0].destinationPath === path).at(-1)?.[0].options;

const click = async (element: HTMLElement) => act(async () => element.click());

describe('App: sync settings stay with their device', () => {
  it('keeps the choices of a drive that was never saved, and no other drive takes them', async () => {
    render(<App />);
    await open('/mnt/usb');
    await click(await screen.findByTestId('mp3-toggle'));
    await click(screen.getByRole('button', { name: '320k' }));
    await click(screen.getByTestId('id3-legacy-toggle'));

    await open('/mnt/other');
    await waitFor(() => expect(screen.getByText('Copy files as-is')).toBeInTheDocument());
    expect(screen.getByTestId('id3-legacy-toggle')).toHaveAttribute('aria-checked', 'false');
    expect(lastAnalyzed('/mnt/other')).toMatchObject({
      convertToMp3: false,
      id3TagVersion: 'v2.4',
    });

    await open('/mnt/usb');
    await waitFor(() => expect(screen.getByText(/MP3 above 320k/)).toBeInTheDocument());
    expect(screen.getByTestId('id3-legacy-toggle')).toHaveAttribute('aria-checked', 'true');
  });

  it('shows them again after a restart', async () => {
    stored.set('/mnt/usb', { convertToMp3: true, bitrate: '128k' });
    render(<App />);
    await open('/mnt/usb');

    await waitFor(() => expect(screen.getByText(/MP3 above 128k/)).toBeInTheDocument());
    expect(lastAnalyzed('/mnt/usb')).toMatchObject({ convertToMp3: true, bitrate: '128k' });
  });

  it('shows the drive clicked last when an earlier read is slower', async () => {
    let release = () => {};
    stored.set('/mnt/usb', { convertToMp3: true, bitrate: '320k' });
    mockApi.getDeviceSettings.mockImplementation(async (path: string) => {
      if (path === '/mnt/usb') await new Promise<void>((resolve) => (release = resolve));
      return read(path);
    });
    render(<App />);
    await open('/mnt/usb');
    await open('/mnt/other');
    await act(async () => release());

    await waitFor(() => expect(screen.getByText('Copy files as-is')).toBeInTheDocument());
    expect(lastAnalyzed('/mnt/usb')).toBeUndefined();
  });

  const saved = () => JSON.parse(localStorage.getItem('jellytunes_destinations') ?? '[]');
  const oldList = [
    { id: '1', name: 'a', path: '/mnt/a', convertToMp3: true, bitrate: '320k' },
    { id: '2', name: 'b', path: '/mnt/b' },
  ];

  it('moves the settings an older version kept in the window into the database, once', async () => {
    localStorage.setItem('jellytunes_destinations', JSON.stringify(oldList));
    render(<App />);

    await waitFor(() =>
      expect(saved()).toEqual([
        { id: '1', name: 'a', path: '/mnt/a' },
        { id: '2', name: 'b', path: '/mnt/b' },
      ]),
    );
    expect(mockApi.saveDeviceSettings.mock.calls).toEqual([
      ['/mnt/a', { convertToMp3: true, bitrate: '320k' }],
    ]);
  });

  it('keeps them in the window when the database cannot take them', async () => {
    mockApi.saveDeviceSettings.mockResolvedValue(false);
    localStorage.setItem('jellytunes_destinations', JSON.stringify(oldList));
    render(<App />);
    await waitFor(() => expect(mockApi.saveDeviceSettings).toHaveBeenCalled());
    await act(async () => {});

    expect(saved()).toEqual(oldList);
  });
});
