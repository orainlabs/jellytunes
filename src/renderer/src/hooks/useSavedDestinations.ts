import { useEffect, useState } from 'react';
import type { DeviceSettings, SavedDestination } from '../appTypes';

const STORAGE_KEY = 'jellytunes_destinations';

function load(): SavedDestination[] {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
  } catch {
    return [];
  }
}

function save(destinations: SavedDestination[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(destinations));
}

/** Up to 0.7.3 the sync settings of a saved destination were kept in this list. */
type StoredDestination = SavedDestination & Partial<DeviceSettings>;

function withoutSettings({ id, name, path }: StoredDestination): SavedDestination {
  return { id, name, path };
}

/** Moves those settings to the database. Returns the paths that are now there. */
async function moveSettingsToDatabase(destinations: StoredDestination[]): Promise<Set<string>> {
  const moved = new Set<string>();
  await Promise.all(
    destinations.map(async ({ id: _id, name: _name, path, ...settings }) => {
      if (Object.keys(settings).length === 0) return;
      if (await window.api.saveDeviceSettings(path, settings)) moved.add(path);
    }),
  );
  return moved;
}

function nameFromPath(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

export function useSavedDestinations() {
  const [destinations, setDestinations] = useState<SavedDestination[]>(load);

  // Every call is sent before any later read, so no destination is opened early
  useEffect(() => {
    void moveSettingsToDatabase(load()).then((moved) => {
      if (moved.size === 0) return;
      setDestinations((prev) => {
        const updated = prev.map((d) => (moved.has(d.path) ? withoutSettings(d) : d));
        save(updated);
        return updated;
      });
    });
  }, []);

  const addDestination = (path: string, name?: string): SavedDestination => {
    const existing = destinations.find((d) => d.path === path);
    if (existing) return existing;

    const dest: SavedDestination = {
      id: String(Date.now()),
      name: name ?? nameFromPath(path),
      path,
    };
    setDestinations((prev) => {
      const updated = [...prev, dest];
      save(updated);
      return updated;
    });
    return dest;
  };

  const removeDestination = (id: string): void => {
    setDestinations((prev) => {
      const updated = prev.filter((d) => d.id !== id);
      save(updated);
      return updated;
    });
  };

  const renameDestination = (id: string, name: string): void => {
    setDestinations((prev) => {
      const updated = prev.map((d) => (d.id === id ? { ...d, name } : d));
      save(updated);
      return updated;
    });
  };

  return { destinations, addDestination, removeDestination, renameDestination };
}
