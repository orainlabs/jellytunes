/**
 * @vitest-environment jsdom
 */
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { KnownDevicesModal } from './KnownDevicesModal';
import type { KnownDevice } from '../appTypes';

afterEach(cleanup);

const devices: KnownDevice[] = [
  {
    id: 1,
    name: 'Car',
    customName: 'Car',
    path: '/Volumes/SANDISK',
    connected: true,
    lastSyncAt: '2026-12-21 10:00:00',
  },
  {
    id: 2,
    name: 'GYM',
    customName: null,
    path: '/Volumes/GYM',
    connected: false,
    lastSyncAt: null,
  },
];

const setup = (list = devices) => {
  const props = { devices: list, onRename: vi.fn(), onForget: vi.fn(), onClose: vi.fn() };
  render(<KnownDevicesModal {...props} />);
  return props;
};

describe('KnownDevicesModal', () => {
  it('lists every device with its connection and last sync', () => {
    setup();

    const [car, gym] = screen.getAllByTestId('known-device');
    expect(car.textContent).toContain('Car');
    expect(car.textContent).toContain('Connected');
    expect(car.textContent).toContain('Last synced Dec 21, 2026');
    expect(gym.textContent).toContain('Not connected');
    expect(gym.textContent).toContain('Never synced');
  });

  it('says why the list is empty', () => {
    setup([]);
    expect(screen.getByText(/A device is listed after its first sync/)).toBeTruthy();
  });

  it('renames a device', () => {
    const props = setup();

    fireEvent.click(screen.getByRole('button', { name: 'Rename GYM' }));
    fireEvent.change(screen.getByLabelText('Device name'), { target: { value: 'Gym stick' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(props.onRename).toHaveBeenCalledWith(2, 'Gym stick');
    expect(screen.queryByLabelText('Device name')).toBeNull();
  });

  it('forgets a device only after confirming, and says the files stay', () => {
    const props = setup();

    fireEvent.click(screen.getByRole('button', { name: 'Forget Car' }));
    expect(props.onForget).not.toHaveBeenCalled();
    expect(screen.getByText(/No file on the device is changed/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Forget device' }));
    expect(props.onForget).toHaveBeenCalledWith(1);
  });

  it('cancels without forgetting', () => {
    const props = setup();

    fireEvent.click(screen.getByRole('button', { name: 'Forget Car' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(props.onForget).not.toHaveBeenCalled();
  });

  it('closes with Escape', () => {
    const props = setup();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalled();
  });
});
