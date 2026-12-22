/**
 * @vitest-environment jsdom
 */
import { renderHook, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useKnownDevices } from './useKnownDevices';
import type { KnownDevice } from '../appTypes';

const device = (over: Partial<KnownDevice> = {}): KnownDevice => ({
  id: 1,
  name: 'SANDISK',
  customName: null,
  path: '/Volumes/SANDISK',
  connected: true,
  lastSyncAt: null,
  ...over,
});

const api = {
  listKnownDevices: vi.fn(),
  renameDevice: vi.fn().mockResolvedValue(undefined),
  forgetDevice: vi.fn().mockResolvedValue(undefined),
};

beforeEach(() => {
  vi.clearAllMocks();
  api.listKnownDevices.mockResolvedValue([device()]);
  Object.defineProperty(window, 'api', { value: api, configurable: true, writable: true });
});

const mounted = [{ path: '/Volumes/SANDISK', label: 'SANDISK' }];

describe('useKnownDevices', () => {
  it('lists the known devices against what is mounted', async () => {
    const { result } = renderHook(() => useKnownDevices(mounted, false));

    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    expect(api.listKnownDevices).toHaveBeenCalledWith(mounted);
    expect(result.current.customNames.size).toBe(0);
  });

  it('gives the custom name of a connected device by its path, not of an unplugged one', async () => {
    api.listKnownDevices.mockResolvedValue([
      device({ customName: 'Car', name: 'Car' }),
      device({ id: 2, customName: 'Gym', path: '/Volumes/GYM', connected: false }),
    ]);
    const { result } = renderHook(() => useKnownDevices(mounted, false));

    await waitFor(() => expect(result.current.customNames.get('/Volumes/SANDISK')).toBe('Car'));
    expect(result.current.customNames.has('/Volumes/GYM')).toBe(false);
  });

  it('does not read again while the same drives are mounted', async () => {
    const { rerender } = renderHook(({ list }) => useKnownDevices(list, false), {
      initialProps: { list: mounted },
    });
    rerender({ list: [...mounted] });

    await waitFor(() => expect(api.listKnownDevices).toHaveBeenCalledTimes(1));
  });

  it('reads again when a sync ends, which may have added a device', async () => {
    const { rerender } = renderHook(({ syncing }) => useKnownDevices(mounted, syncing), {
      initialProps: { syncing: false },
    });
    rerender({ syncing: true });
    rerender({ syncing: false });

    await waitFor(() => expect(api.listKnownDevices).toHaveBeenCalledTimes(2));
  });

  it('reads again after a rename and after forgetting', async () => {
    const { result } = renderHook(() => useKnownDevices(mounted, false));
    await waitFor(() => expect(result.current.devices).toHaveLength(1));

    await act(() => result.current.rename(1, 'Car'));
    await act(() => result.current.forget(1));

    expect(api.renameDevice).toHaveBeenCalledWith(1, 'Car');
    expect(api.forgetDevice).toHaveBeenCalledWith(1);
    expect(api.listKnownDevices).toHaveBeenCalledTimes(3);
  });
});
