import { contextBridge, ipcRenderer } from 'electron';
import type { RemovedOnServerSummary } from '../sync/removal-summary';
import { electronAPI } from '@electron-toolkit/preload';

interface UsbDevice {
  device: string;
  displayName: string;
  size: number;
  mountpoints: Array<{ path: string }>;
  isRemovable: boolean;
  vendorName?: string;
  serialNumber?: string;
}

interface DeviceInfo {
  total: number;
  free: number;
  used: number;
}

interface TrackInfo {
  id: string;
  name: string;
  path: string;
  size: number;
  format: string;
}

interface SyncOptions {
  tracks: TrackInfo[];
  targetPath: string;
  convertToMp3: boolean;
  mp3Bitrate: string;
}

interface SyncResult {
  success: boolean;
  errors: string[];
  syncedFiles: number;
}

interface SyncProgress {
  current: number;
  total: number;
  currentFile: string;
  status: 'syncing' | 'completed' | 'cancelled';
  phase?: string;
  bytesProcessed?: number;
  totalBytes?: number;
  warning?: string;
}

const api = {
  listUsbDevices: (): Promise<UsbDevice[]> => ipcRenderer.invoke('usb:list'),

  getDeviceInfo: (devicePath: string): Promise<DeviceInfo> =>
    ipcRenderer.invoke('usb:getDeviceInfo', devicePath),

  getFilesystem: (devicePath: string): Promise<string> =>
    ipcRenderer.invoke('device:getFilesystem', devicePath),

  getTrackSize: (trackPath: string): Promise<number> =>
    ipcRenderer.invoke('usb:getTrackSize', trackPath),

  getTrackFormat: (trackPath: string): Promise<string> =>
    ipcRenderer.invoke('usb:getTrackFormat', trackPath),

  onUsbAttach: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('usb:attach', handler);
    return () => ipcRenderer.removeListener('usb:attach', handler);
  },

  onUsbDetach: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('usb:detach', handler);
    return () => ipcRenderer.removeListener('usb:detach', handler);
  },

  startSync: (options: SyncOptions): Promise<SyncResult> =>
    ipcRenderer.invoke('sync:start', options),

  // New sync with itemIds + itemTypes (uses new sync module)
  startSync2: (options: {
    serverUrl: string;
    apiKey: string;
    userId: string;
    itemIds: string[];
    itemTypes: Record<string, 'artist' | 'albumArtist' | 'album' | 'playlist' | 'genre'>;
    itemNames?: Record<string, string>;
    destinationPath: string;
    options?: {
      convertToMp3?: boolean;
      bitrate?: '128k' | '192k' | '320k';
      coverArtMode?: 'off' | 'embed' | 'companion';
      lyricsMode?: 'off' | 'embed' | 'lrc';
      id3TagVersion?: 'v2.4' | 'v2.3';
    };
    confirmedRemovals?: string[];
  }): Promise<{
    success: boolean;
    tracksRemoved?: number;
    tracksCopied: number;
    tracksSkipped: number;
    tracksKeptExisting?: number;
    tracksShortened?: number;
    playlistsKeptExisting?: number;
    tracksRetagged?: number;
    lyricsAdded?: number;
    tracksFailed: string[];
    errors: Array<{ trackName: string; message: string; phase?: string }>;
    totalSizeBytes?: number;
  }> => ipcRenderer.invoke('sync:start2', options),

  findRemoved: (options: {
    serverUrl: string;
    apiKey: string;
    userId: string;
    itemIds: string[];
    itemTypes: Record<string, 'artist' | 'albumArtist' | 'album' | 'playlist' | 'genre'>;
    destinationPath: string;
  }): Promise<{ success: boolean } & RemovedOnServerSummary> =>
    ipcRenderer.invoke('sync:findRemoved', options),

  cancelSync: (): Promise<{ cancelled: boolean }> => ipcRenderer.invoke('sync:cancel'),

  onSyncProgress: (callback: (progress: SyncProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: SyncProgress) =>
      callback(progress);
    ipcRenderer.on('sync:progress', handler);
    return () => ipcRenderer.removeListener('sync:progress', handler);
  },

  isFfmpegAvailable: (): Promise<boolean> => ipcRenderer.invoke('ffmpeg:isAvailable'),

  getVersion: (): Promise<string> => ipcRenderer.invoke('app:version'),

  // ORAIN-0562: stable per-installation DeviceId for the Jellyfin Authorization
  // header. Cached in main process; safe to call repeatedly.
  getDeviceId: (): Promise<string> => ipcRenderer.invoke('app:getDeviceId'),

  selectFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:selectFolder'),

  getFolderStats: (
    folderPath: string,
  ): Promise<{
    exists: boolean;
    isDirectory?: boolean;
    size?: number;
    modified?: string;
    error?: string;
  }> => ipcRenderer.invoke('fs:getFolderStats', folderPath),

  // Get synced tracks for a device from DB (for useTrackRegistry)
  getSyncedTracks: (
    mountPoint: string,
  ): Promise<
    Array<{
      trackId: string;
      itemId: string;
      fileSize: number;
      destinationPath: string;
    }>
  > => ipcRenderer.invoke('sync:getSyncedTracks', mountPoint),

  // Fetch tracks for an item from Jellyfin (lazy loading for useTrackRegistry)
  getTracksForItem: (options: {
    serverUrl: string;
    apiKey: string;
    userId: string;
    itemId: string;
    itemType: 'artist' | 'album' | 'playlist' | 'albumArtist' | 'genre';
  }): Promise<{
    tracks: Array<{
      id: string;
      name: string;
      path: string;
      size?: number;
      format: string;
      bitrate?: number;
      album?: string;
      artists?: string[];
      albumArtist?: string;
      parentItemId?: string;
      durationSeconds?: number;
    }>;
    errors: string[];
  }> => ipcRenderer.invoke('sync:getTracksForItem', options),

  getTracksForItems: (options: {
    serverUrl: string;
    apiKey: string;
    userId: string;
    itemIds: string[];
    itemTypes: Record<string, 'artist' | 'album' | 'playlist' | 'albumArtist' | 'genre'>;
  }): Promise<{
    tracks: Array<{
      id: string;
      name: string;
      path: string;
      size?: number;
      format: string;
      bitrate?: number;
      album?: string;
      artists?: string[];
      albumArtist?: string;
      parentItemId?: string;
      durationSeconds?: number;
    }>;
    errors: string[];
  }> => ipcRenderer.invoke('sync:getTracksForItems', options),

  getDeviceSyncInfo: (
    mountPoint: string,
  ): Promise<{
    lastSync: string | null;
    totalTracks: number;
    totalBytes: number;
    syncCount: number;
  } | null> => ipcRenderer.invoke('sync:getDeviceInfo', mountPoint),

  getDeviceSettings: (
    mountPoint: string,
  ): Promise<{
    convertToMp3: boolean;
    bitrate: '128k' | '192k' | '320k';
    coverArtMode: 'off' | 'embed' | 'companion';
    id3TagVersion: 'v2.4' | 'v2.3';
  } | null> => ipcRenderer.invoke('device:getSettings', mountPoint),

  saveDeviceSettings: (
    mountPoint: string,
    patch: {
      convertToMp3?: boolean;
      bitrate?: '128k' | '192k' | '320k';
      coverArtMode?: 'off' | 'embed' | 'companion';
      id3TagVersion?: 'v2.4' | 'v2.3';
    },
  ): Promise<boolean> => ipcRenderer.invoke('device:saveSettings', mountPoint, patch),

  getSyncHistory: (): Promise<
    Array<{
      id: number;
      deviceMountPoint: string;
      startedAt: string;
      completedAt: string | null;
      tracksSynced: number;
      bytesTransferred: number;
      status: string;
    }>
  > => ipcRenderer.invoke('sync:getHistory'),

  listKnownDevices: (mounted: { path: string; label: string }[]) =>
    ipcRenderer.invoke('device:list', mounted),
  renameDevice: (id: number, name: string): Promise<boolean> =>
    ipcRenderer.invoke('device:rename', id, name),
  forgetDevice: (id: number): Promise<boolean> => ipcRenderer.invoke('device:forget', id),
  isDeviceWritable: (destinationPath: string): Promise<boolean> =>
    ipcRenderer.invoke('device:isWritable', destinationPath),
  hasDeviceChanged: (destinationPath: string): Promise<boolean> =>
    ipcRenderer.invoke('device:hasChanged', destinationPath),
  getSyncedItems: (
    mountPoint: string,
  ): Promise<
    Array<{
      id: string;
      name: string;
      type: 'artist' | 'albumArtist' | 'album' | 'playlist' | 'genre';
    }>
  > => ipcRenderer.invoke('sync:getSyncedItems', mountPoint),

  analyzeDiff: (options: {
    serverUrl: string;
    apiKey: string;
    userId: string;
    itemIds: string[];
    itemTypes: Record<string, 'artist' | 'albumArtist' | 'album' | 'playlist' | 'genre'>;
    destinationPath: string;
    options: {
      convertToMp3: boolean;
      bitrate: '128k' | '192k' | '320k';
      coverArtMode: 'off' | 'embed' | 'companion';
      id3TagVersion?: 'v2.4' | 'v2.3';
    };
  }): Promise<{
    success: boolean;
    items: Array<{
      itemId: string;
      itemName: string;
      itemType: string;
      changes: Array<{ trackId: string; trackName: string; changeType: string }>;
      summary: {
        new: number;
        metadataChanged: number;
        removed: number;
        pathChanged: number;
        unchanged: number;
      };
    }>;
    totals: {
      newTracks: number;
      metadataChanged: number;
      removed: number;
      pathChanged: number;
      unchanged: number;
    };
    errors?: string[];
  }> => ipcRenderer.invoke('sync:analyzeDiff', options),

  removeItems: (options: {
    serverUrl: string;
    apiKey: string;
    userId: string;
    itemIds: string[];
    itemTypes: Record<string, 'artist' | 'albumArtist' | 'album' | 'playlist' | 'genre'>;
    destinationPath: string;
  }): Promise<{ removed: number; errors: string[] }> =>
    ipcRenderer.invoke('sync:removeItems', options),

  clearDestination: (options: {
    serverUrl: string;
    apiKey: string;
    userId: string;
    destinationPath: string;
  }): Promise<{ deleted: number; errors: string[] }> =>
    ipcRenderer.invoke('sync:clearDestination', options),

  saveSession: (data: string): Promise<{ success: boolean; reason?: string }> =>
    ipcRenderer.invoke('session:save', data),

  loadSession: (): Promise<string | null> => ipcRenderer.invoke('session:load'),

  clearSession: (): Promise<void> => ipcRenderer.invoke('session:clear'),

  // Logging — write renderer errors/warnings to the main process log file
  logError: (message: string): void => ipcRenderer.send('log:write', 'error', message),
  logWarn: (message: string): void => ipcRenderer.send('log:write', 'warn', message),
  logInfo: (message: string): void => ipcRenderer.send('log:write', 'info', message),

  // Return the local log file path (shown to the user for transparency)
  getLogPath: (): Promise<string> => ipcRenderer.invoke('log:getPath'),

  // Open the system file manager on the current log file. The renderer
  // cannot pass a path — main resolves it from electron-log itself
  // (ORAIN-0727, security: no arbitrary shell.showItemInFolder target).
  openLogFolder: (): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('log:openFolder'),

  // Open a pre-filled GitHub issue in the browser with recent log lines
  reportBug: (): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('bug:report'),

  // ORAIN-0770 AC2: renderer forwards the latest server totals + version
  // to main so a [server-info] line lands in main.log after the first
  // library load and after each refresh. The main side de-duplicates
  // (createServerInfoDedupe) so an unchanged payload does not re-emit.
  reportServerInfo: (payload: {
    artists: number | null;
    albumArtists: number | null;
    albums: number | null;
    audioTracks: number | null;
    jellyfinVersion: string | null;
  }): Promise<void> => ipcRenderer.invoke('server-info:report', payload),

  // Check for updates via GitHub Releases API (max once per 24h, no telemetry)
  // Pass force=true to bypass the cache (e.g. manual check button).
  // ORAIN-0573: result now includes `managedBySnap` — true when running under
  // snap, in which case `updateAvailable` is forced to false (snapd refreshes).
  checkForUpdates: (
    force?: boolean,
  ): Promise<{
    updateAvailable: boolean;
    latestVersion: string;
    releaseUrl: string;
    managedBySnap: boolean;
    /** True when the check itself failed: not the same as "no update". */
    failed?: boolean;
  }> => ipcRenderer.invoke('app:checkForUpdates', force ?? false),

  // ORAIN-0573: true when running inside a snap (SNAP + SNAP_NAME env vars).
  // Used by the renderer to swap UI surfaces (e.g. hide the manual update
  // banner, show "Managed via Snap Store" in About).
  isSnap: (): Promise<boolean> => ipcRenderer.invoke('app:isSnap'),

  // ORAIN-0590: true when an OS-backed encryption provider is available
  // (secret-tool on Linux, safeStorage elsewhere). When false, the
  // renderer shows a banner on the login screen explaining the session
  // will not be saved.
  isSessionStorageAvailable: (): Promise<boolean> =>
    ipcRenderer.invoke('app:sessionStorageAvailable'),

  // ORAIN-0578 (reduced in ORAIN-0590, ORAIN-0591 and ORAIN-0592): list
  // missing snap interfaces with their `snap connect` commands. Empty
  // report outside snap — caller can safely ignore it (the check is purely
  // a "what's wrong under strict confinement" aid). `password-manager-service`
  // is intentionally absent: session storage switched to `secret-tool`,
  // which doesn't need the plug. `hardware-observe` is also absent: USB
  // detection under snap uses polling only. `mount-observe` is also absent:
  // nested mount detection uses `st_dev`/`statfs` instead of `/proc/mounts`.
  checkSnapPermissions: (): Promise<{
    isSnap: boolean;
    snapName: string | null;
    interfaces: Array<{
      interface: 'removable-media';
      status: 'missing';
      command: string;
    }>;
  }> => ipcRenderer.invoke('snap:checkPermissions'),

  // Preferences
  getPreferences: (): Promise<{ analyticsEnabled: boolean }> => ipcRenderer.invoke('prefs:get'),
  setPreferences: (prefs: { analyticsEnabled?: boolean }): Promise<void> =>
    ipcRenderer.invoke('prefs:set', prefs),
};

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI);
    contextBridge.exposeInMainWorld('api', api);
  } catch (_error) {
    // contextBridge setup failed — nothing we can do here, app will not function
  }
} else {
  // Electron renderer context (non-browser) — window types are not available

  window.electron = electronAPI;

  window.api = api;
}
