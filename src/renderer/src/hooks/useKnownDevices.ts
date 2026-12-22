import { useCallback, useEffect, useMemo, useState } from 'react';
import type { KnownDevice } from '../appTypes';

interface MountedPath {
  path: string;
  label: string;
}

/**
 * The devices JellyTunes has synced to, and which of them are plugged in.
 * Reading them writes nothing to any drive.
 */
export function useKnownDevices(mounted: MountedPath[], isSyncing: boolean) {
  const [devices, setDevices] = useState<KnownDevice[]>([]);
  // The array is new on every render; only a change of drives is worth a read
  const key = JSON.stringify(mounted);

  const refresh = useCallback(async () => {
    const list = await window.api?.listKnownDevices?.(JSON.parse(key));
    if (list) setDevices(list);
  }, [key]);

  useEffect(() => {
    // A first sync marks the drive, so the list is read again when it ends
    if (!isSyncing) void refresh();
  }, [refresh, isSyncing]);

  const customNames = useMemo(
    () =>
      new Map(
        devices.flatMap((d) => (d.connected && d.customName ? [[d.path, d.customName]] : [])),
      ) as Map<string, string>,
    [devices],
  );

  const rename = useCallback(
    async (id: number, name: string) => {
      const saved = await window.api.renameDevice(id, name);
      await refresh();
      return saved;
    },
    [refresh],
  );

  const forget = useCallback(
    async (id: number) => {
      const forgotten = await window.api.forgetDevice(id);
      await refresh();
      return forgotten;
    },
    [refresh],
  );

  return { devices, customNames, refresh, rename, forget };
}
