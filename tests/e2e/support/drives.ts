import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type Disk = 'first' | 'second';
export type Place = 'home' | 'other';

export interface Drives {
  /** Plugs `disk` in at `place`, taking out whatever was there. Returns the path. */
  mount(disk: Disk, place: Place): string;
  dispose(): void;
}

/** Folders standing in for drives: plugging one in renames it to the mount path. */
function folderDrives(): Drives {
  const root = mkdtempSync(join(tmpdir(), 'jt-e2e-drives-'));
  const shelf = (disk: Disk) => join(root, `${disk}-unplugged`);
  const at = new Map<Place, Disk>();
  const unplug = (place: Place) => {
    const disk = at.get(place);
    if (!disk) return;
    renameSync(join(root, place), shelf(disk));
    at.delete(place);
  };

  return {
    mount(disk, place) {
      for (const [other, plugged] of at) if (plugged === disk) unplug(other);
      unplug(place);
      if (!existsSync(shelf(disk))) mkdirSync(shelf(disk));
      renameSync(shelf(disk), join(root, place));
      at.set(place, disk);
      return join(root, place);
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Real volumes on Windows: two virtual disks and two drive letters. */
function virtualDisks(fileSystem: string): Drives {
  const letters: Record<Place, string> = { home: 'V', other: 'W' };
  const script = join(__dirname, '..', 'windows', 'swap-disk.ps1');
  const at = new Map<Place, Disk>();
  const run = (disk: Disk, letter?: string) => {
    const args = ['-NoProfile', '-File', script, '-Name', disk, '-FileSystem', fileSystem];
    execFileSync('pwsh', letter ? [...args, '-Letter', letter] : args, { stdio: 'inherit' });
  };
  const unplug = (place: Place) => {
    const disk = at.get(place);
    if (!disk) return;
    run(disk);
    at.delete(place);
  };

  return {
    mount(disk, place) {
      for (const [other, plugged] of at) if (plugged === disk) unplug(other);
      unplug(place);
      run(disk, letters[place]);
      at.set(place, disk);
      return `${letters[place]}:\\`;
    },
    dispose() {
      unplug('home');
      unplug('other');
    },
  };
}

/** `JT_E2E_DISKS=fat32|exfat` uses virtual disks (CI, Windows); folders otherwise. */
export function createDrives(env: NodeJS.ProcessEnv = process.env): Drives {
  return env.JT_E2E_DISKS ? virtualDisks(env.JT_E2E_DISKS) : folderDrives();
}
