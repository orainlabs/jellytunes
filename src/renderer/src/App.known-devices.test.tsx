// @vitest-environment jsdom
// Naming, forgetting and write access of the devices JellyTunes knows.
import { render, screen, act, waitFor, cleanup, fireEvent } from '@testing-library/react';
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

let known: Array<Record<string, unknown>> = [];
const listKnownDevices = vi.fn(async () => known);
const renameDevice = vi.fn(async (_id: number, name: string) => {
  known = [{ ...known[0], name, customName: name }];
  return true;
});
const forgetDevice = vi.fn(async () => {
  known = [];
  return true;
});
const isDeviceWritable = vi.fn();

beforeEach(() => {
  known = [
    {
      id: 1,
      name: 'Car',
      customName: 'Car',
      path: '/mnt/usb',
      connected: true,
      lastSyncAt: null,
    },
  ];
  Object.assign(mockApi, { listKnownDevices, renameDevice, forgetDevice, isDeviceWritable });
  isDeviceWritable.mockReset().mockResolvedValue(true);
  mockApi.getDeviceSettings.mockResolvedValue(null);
  mockApi.listUsbDevices.mockResolvedValue([
    {
      device: '/dev/disk0',
      displayName: 'stick',
      size: 32e9,
      mountpoints: [{ path: '/mnt/usb' }],
      isRemovable: true,
    },
  ]);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const item = () => screen.getByTestId('device-item');
const click = async (element: HTMLElement) => act(async () => element.click());

const openDevice = async () => {
  // The first render of the whole app is slow on a loaded machine
  await waitFor(() => expect(item().textContent).toContain('Car'), { timeout: 5000 });
  await click(item());
};

describe('App: known devices', () => {
  it('shows the given name in the sidebar and over the panel, and takes a new one', async () => {
    render(<App />);
    await openDevice();
    expect(await screen.findByRole('heading', { name: 'Car' })).toBeInTheDocument();

    await click(screen.getByRole('button', { name: 'Known devices' }));
    await click(screen.getByRole('button', { name: 'Rename Car' }));
    fireEvent.change(screen.getByLabelText('Device name'), { target: { value: 'Van' } });
    await click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(item().textContent).toContain('Van'));
    expect(screen.getByRole('heading', { name: 'Van' })).toBeInTheDocument();
  });

  it('closes the panel of a device that is forgotten', async () => {
    render(<App />);
    await openDevice();
    await screen.findByTestId('sync-panel');

    await click(screen.getByRole('button', { name: 'Known devices' }));
    await click(screen.getByRole('button', { name: 'Forget Car' }));
    await click(screen.getByRole('button', { name: 'Forget device' }));

    await waitFor(() => expect(screen.queryByTestId('sync-panel')).not.toBeInTheDocument());
    expect(forgetDevice).toHaveBeenCalledWith(1);
    await waitFor(() => expect(item().textContent).toContain('stick'));
  });

  it('warns when the device opened cannot be written to', async () => {
    isDeviceWritable.mockResolvedValue(false);
    render(<App />);
    await openDevice();

    expect(await screen.findByText(/cannot write to this device/)).toBeInTheDocument();
    expect(isDeviceWritable).toHaveBeenCalledWith('/mnt/usb');

    // The switch on the card was moved and the device is opened again
    isDeviceWritable.mockResolvedValue(true);
    await click(item());
    await waitFor(() =>
      expect(screen.queryByText(/cannot write to this device/)).not.toBeInTheDocument(),
    );
  });

  const forgetCar = async () => {
    await click(screen.getByRole('button', { name: 'Known devices' }));
    await click(screen.getByRole('button', { name: 'Forget Car' }));
    await click(screen.getByRole('button', { name: 'Forget device' }));
    await click(screen.getByRole('button', { name: 'Close' }));
  };
  /** Renders the app with a drive that can be taken out and put back. */
  const renderWithRemovableDrive = async () => {
    let changed: () => void = () => {};
    mockApi.onUsbDetach.mockImplementation((listener: () => void) => {
      changed = listener;
      return () => {};
    });
    const drives = await mockApi.listUsbDevices();
    render(<App />);
    await openDevice();
    await screen.findByTestId('sync-panel');
    return {
      plug: async (connected: boolean) => {
        mockApi.listUsbDevices.mockResolvedValue(connected ? drives : []);
        known = known.map((d) => ({ ...d, connected }));
        await act(async () => changed());
      },
    };
  };

  it('keeps nothing of a device forgotten while unplugged', async () => {
    const drive = await renderWithRemovableDrive();
    await drive.plug(false);
    await forgetCar();
    await waitFor(() => expect(screen.queryByTestId('sync-panel')).not.toBeInTheDocument());

    mockApi.getSyncedItems.mockClear().mockResolvedValue([]);
    await drive.plug(true);
    await waitFor(() => expect(item().textContent).toContain('stick'));
    await click(item());

    await screen.findByTestId('sync-panel');
    expect(mockApi.getSyncedItems).toHaveBeenCalled();
    expect(screen.queryByText(/On device/)).not.toBeInTheDocument();
  });

  it('keeps the panel of another drive now on the path of a forgotten one', async () => {
    const drive = await renderWithRemovableDrive();
    await drive.plug(false);
    // Another drive takes the path: the known one stays absent
    await drive.plug(true);
    known = known.map((d) => ({ ...d, connected: false }));
    mockApi.getSyncedItems.mockClear().mockResolvedValue([]);
    await forgetCar();

    expect(screen.getByTestId('sync-panel')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.getSyncedItems).toHaveBeenCalledWith('/mnt/usb'));
  });

  it('reads the list again when it is opened', async () => {
    render(<App />);
    await openDevice();
    listKnownDevices.mockClear();

    await click(screen.getByRole('button', { name: 'Known devices' }));

    expect(listKnownDevices).toHaveBeenCalled();
  });

  it('says so when a name cannot be saved', async () => {
    renameDevice.mockResolvedValueOnce(false as never);
    render(<App />);
    await openDevice();

    await click(screen.getByRole('button', { name: 'Known devices' }));
    await click(screen.getByRole('button', { name: 'Rename Car' }));
    fireEvent.change(screen.getByLabelText('Device name'), { target: { value: 'Van' } });
    await click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/could not save/i)).toBeInTheDocument();
  });
});
