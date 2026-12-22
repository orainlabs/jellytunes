import { useState } from 'react';
import {
  User,
  Disc,
  ListMusic,
  Tag,
  HardDrive,
  Folder,
  Plus,
  RotateCcw,
  History,
  Trash2,
  Users,
} from 'lucide-react';
import type {
  ActiveSection,
  LibraryTab,
  LibraryStats,
  PaginationState,
  Artist,
  AlbumArtist,
  Album,
  Playlist,
  Genre,
  UsbDevice,
  SavedDestination,
} from '../appTypes';
import { RemoveFolderModal } from './RemoveFolderModal';

interface SidebarProps {
  activeSection: ActiveSection;
  activeLibrary: LibraryTab;
  activeDestinationPath: string | null;
  stats: LibraryStats | null;
  pagination: PaginationState;
  artists: Artist[];
  albumArtists: AlbumArtist[];
  albums: Album[];
  playlists: Playlist[];
  genres: Genre[];
  onLibraryTab: (tab: LibraryTab) => void;
  onDestinationClick: (path: string) => void;
  onAddFolder: () => void;
  onRefreshDevices: () => void;
  onRefreshLibrary?: () => void;
  onRemoveDestination: (path: string, deleteFiles: boolean, onDone: () => void) => void;
  isRemovingDestination?: boolean;
  isSyncing?: boolean;
  usbDevices: UsbDevice[];
  savedDestinations: SavedDestination[];
  /** Names the user gave to connected devices, by path */
  customNames?: Map<string, string>;
  onShowKnownDevices?: () => void;
}

export function Sidebar({
  activeSection,
  activeLibrary,
  activeDestinationPath,
  stats,
  pagination,
  artists,
  albumArtists,
  albums,
  playlists,
  genres,
  onLibraryTab,
  onDestinationClick,
  onAddFolder,
  onRefreshDevices,
  onRefreshLibrary,
  onRemoveDestination,
  isRemovingDestination,
  isSyncing,
  usbDevices,
  savedDestinations,
  customNames,
  onShowKnownDevices,
}: SidebarProps): JSX.Element {
  const [modalDest, setModalDest] = useState<SavedDestination | null>(null);

  const tabClass = (active: boolean) =>
    `w-full flex items-center gap-2 px-3 py-2 rounded-lg text-body-md transition-colors ${active ? 'bg-primary_container/20 text-primary border border-primary_container/40' : 'hover:bg-surface_container_high text-on_surface border border-transparent'}`;

  const destClass = (path: string) =>
    `w-full flex items-center gap-2 px-3 py-2 rounded-lg text-body-md transition-colors ${activeDestinationPath === path ? 'bg-primary_container/20 text-primary border border-primary_container/40' : 'hover:bg-surface_container_high text-on_surface border border-transparent'}`;

  // USB devices that have at least one mountpoint
  const mountedUsb = usbDevices.flatMap((d) =>
    d.mountpoints.map((mp) => ({
      name: d.productName ?? d.displayName ?? 'USB Device',
      path: mp.path,
    })),
  );

  // A detected drive that was also added with "Add folder" is listed once, as a
  // device. Its saved settings stay, and the sync panel can still remove it.
  const folders = savedDestinations.filter((d) => !mountedUsb.some((m) => m.path === d.path));

  const hasDevices = mountedUsb.length > 0;
  const hasFolders = folders.length > 0;

  return (
    <aside
      className={`w-64 border-r border-outline_variant p-4 flex flex-col min-h-0${isSyncing ? ' pointer-events-none select-none' : ''}`}
    >
      {/* Library */}
      <div className="mb-6">
        <h3 className="text-label-md uppercase text-on_surface_variant/60 px-3 mb-1 flex items-center justify-between">
          Library
          {onRefreshLibrary && (
            <button
              data-testid="refresh-library-button"
              onClick={onRefreshLibrary}
              aria-label="Refresh library"
              className="p-0.5 text-on_surface_variant hover:text-on_surface transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          )}
        </h3>
        <nav className="space-y-1">
          <button
            data-testid="tab-artists"
            onClick={() => onLibraryTab('artists')}
            className={tabClass(activeSection === 'library' && activeLibrary === 'artists')}
          >
            <User className="w-4 h-4 flex-shrink-0" />
            Artists
            <span className="ml-auto text-label-sm opacity-60">
              {stats
                ? stats.ArtistCount.toLocaleString()
                : pagination.artists.total > 0
                  ? pagination.artists.total
                  : artists.length}
            </span>
          </button>
          <button
            data-testid="tab-albumArtists"
            onClick={() => onLibraryTab('albumArtists')}
            className={tabClass(activeSection === 'library' && activeLibrary === 'albumArtists')}
          >
            <Users className="w-4 h-4 flex-shrink-0" />
            Album Artists
            <span className="ml-auto text-label-sm opacity-60">
              {pagination.albumArtists.total > 0
                ? pagination.albumArtists.total
                : albumArtists.length}
            </span>
          </button>
          <button
            data-testid="tab-albums"
            onClick={() => onLibraryTab('albums')}
            className={tabClass(activeSection === 'library' && activeLibrary === 'albums')}
          >
            <Disc className="w-4 h-4 flex-shrink-0" />
            Albums
            <span className="ml-auto text-label-sm opacity-60">
              {stats
                ? stats.AlbumCount.toLocaleString()
                : pagination.albums.total > 0
                  ? pagination.albums.total
                  : albums.length}
            </span>
          </button>
          <button
            data-testid="tab-playlists"
            onClick={() => onLibraryTab('playlists')}
            className={tabClass(activeSection === 'library' && activeLibrary === 'playlists')}
          >
            <ListMusic className="w-4 h-4 flex-shrink-0" />
            Playlists
            <span className="ml-auto text-label-sm opacity-60">
              {stats
                ? stats.PlaylistCount.toLocaleString()
                : pagination.playlists.total > 0
                  ? pagination.playlists.total
                  : playlists.length}
            </span>
          </button>
          <button
            data-testid="tab-genres"
            onClick={() => onLibraryTab('genres')}
            className={tabClass(activeSection === 'library' && activeLibrary === 'genres')}
          >
            <Tag className="w-4 h-4 flex-shrink-0" />
            Genres
            <span className="ml-auto text-label-sm opacity-60">
              {pagination.genres?.total > 0 ? pagination.genres.total : genres.length}
            </span>
          </button>
        </nav>
      </div>

      {/* Devices + Folders */}
      {/* ORAIN-0574: overflow-y-auto + min-h-0 lets this region scroll inside
          the <aside> flex column when the window height is small. The parent
          <aside> also needs min-h-0 for the flex child to shrink below its
          content size. */}
      <div data-testid="devices-folders-scroll" className="flex-1 overflow-y-auto min-h-0">
        {/* Devices section */}
        <h3 className="text-label-md uppercase text-on_surface_variant/60 px-3 mt-3 mb-1 flex items-center justify-between">
          Devices
          <button
            data-testid="refresh-devices-button"
            onClick={onRefreshDevices}
            aria-label="Refresh devices"
            className="p-0.5 text-on_surface_variant hover:text-on_surface transition-colors"
          >
            <RotateCcw className="w-3 h-3" />
          </button>
        </h3>
        <nav className="space-y-1">
          {mountedUsb.length === 0 && (
            <p className="text-caption text-on_surface_variant/50 px-3 py-1">
              No devices connected
            </p>
          )}
          {mountedUsb.map(({ name, path }) => (
            <button
              key={path}
              data-testid="device-item"
              data-device-path={path}
              onClick={() => onDestinationClick(path)}
              className={destClass(path)}
            >
              <HardDrive className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{customNames?.get(path) ?? name}</span>
            </button>
          ))}
        </nav>
        <button
          data-testid="known-devices-button"
          onClick={onShowKnownDevices}
          // The mouse is blocked while syncing; this keeps the keyboard out too
          disabled={isSyncing}
          className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-body-md text-on_surface_variant hover:text-on_surface hover:bg-surface_container_high transition-colors mt-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <History className="w-4 h-4 flex-shrink-0" />
          Known devices
        </button>

        {/* Divider + Folders section */}
        {(hasDevices || hasFolders) && <div className="border-t border-outline_variant my-2" />}
        {hasFolders && (
          <>
            <h3 className="text-label-md uppercase text-on_surface_variant/60 px-3 mt-3 mb-1">
              Folders
            </h3>
            <nav className="space-y-1">
              {folders.map((dest) => (
                <div key={dest.id} className="rounded-lg overflow-hidden">
                  <div className="relative group/dest">
                    <button
                      data-testid="device-item"
                      data-device-path={dest.path}
                      onClick={() => onDestinationClick(dest.path)}
                      className={`${destClass(dest.path)} pr-7`}
                    >
                      <Folder className="w-4 h-4 flex-shrink-0" />
                      <span className="truncate">{customNames?.get(dest.path) ?? dest.name}</span>
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setModalDest(dest);
                      }}
                      className="absolute right-1 top-1/2 -translate-y-1/2 p-1 rounded opacity-0 group-hover/dest:opacity-100 text-on_surface_variant hover:text-error hover:bg-error_container transition-all"
                      title="Remove folder"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </nav>
          </>
        )}

        {/* Add folder */}
        <button
          data-testid="add-folder-button"
          onClick={onAddFolder}
          className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-body-md text-on_surface_variant hover:text-on_surface hover:bg-surface_container_high transition-colors mt-1"
        >
          <Plus className="w-4 h-4 flex-shrink-0" />
          Add folder...
        </button>
      </div>

      {/* Shared remove modal */}
      {modalDest && (
        <RemoveFolderModal
          name={customNames?.get(modalDest.path) ?? modalDest.name}
          path={modalDest.path}
          onCancel={() => setModalDest(null)}
          onConfirm={(deleteFiles) => {
            onRemoveDestination(modalDest.path, deleteFiles, () => setModalDest(null));
          }}
          isRemoving={isRemovingDestination}
        />
      )}
    </aside>
  );
}
