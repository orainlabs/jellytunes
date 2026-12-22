import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { KnownDevice } from '../appTypes';

interface KnownDevicesModalProps {
  devices: KnownDevice[];
  onRename: (id: number, name: string) => void;
  onForget: (id: number) => void;
  onClose: () => void;
  /** Why the last change was not made */
  error?: string | null;
}

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
const SECONDARY = `px-3 py-1.5 text-body-md bg-surface_container_highest hover:bg-surface_container_high text-on_surface rounded-lg transition-colors ${FOCUS}`;

/** The database stores UTC as "YYYY-MM-DD HH:MM:SS" */
function lastSynced(value: string | null): string {
  if (!value) return 'Never synced';
  const date = new Date(`${value.replace(' ', 'T')}Z`);
  return `Last synced ${date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })}`;
}

export function KnownDevicesModal({
  devices,
  onRename,
  onForget,
  onClose,
  error,
}: KnownDevicesModalProps): JSX.Element {
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null);
  const [forgetting, setForgetting] = useState<number | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => dialog.current?.focus(), []);

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
      onClick={onClose}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Known devices"
        tabIndex={-1}
        data-testid="known-devices-modal"
        className="bg-surface_container_low border border-outline_variant rounded-xl p-6 max-w-lg w-full mx-4 max-h-[80vh] flex flex-col shadow-2xl focus:outline-none"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        <div className="flex items-start justify-between mb-4">
          <h2 className="text-headline-md">Known devices</h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className={`p-1 text-on_surface_variant hover:text-on_surface transition-colors rounded ${FOCUS}`}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {error && (
          <p role="alert" className="text-body-md text-error mb-3">
            {error}
          </p>
        )}

        {devices.length === 0 && (
          <p className="text-body-md text-on_surface_variant">
            No devices yet. A device is listed after its first sync.
          </p>
        )}

        <ul className="overflow-y-auto min-h-0 space-y-2">
          {devices.map((device) => (
            <li
              key={device.id}
              data-testid="known-device"
              className="bg-surface_container_highest rounded-lg p-3"
            >
              {editing?.id === device.id ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    onRename(device.id, editing.name);
                    setEditing(null);
                  }}
                >
                  <div className="flex gap-2">
                    <input
                      autoFocus
                      aria-label="Device name"
                      value={editing.name}
                      onChange={(e) => setEditing({ id: device.id, name: e.target.value })}
                      className={`flex-1 min-w-0 bg-surface_container_low rounded-lg px-3 py-1.5 text-body-md text-on_surface ${FOCUS}`}
                    />
                    <button
                      type="submit"
                      className={`px-3 py-1.5 text-body-md rounded-lg bg-primary_container text-on_primary_container font-medium ${FOCUS}`}
                    >
                      Save
                    </button>
                    <button type="button" onClick={() => setEditing(null)} className={SECONDARY}>
                      Cancel
                    </button>
                  </div>
                  <p className="text-caption text-on_surface_variant/70 mt-1">
                    Leave it empty to use the drive name. The device is not written to.
                  </p>
                </form>
              ) : (
                <>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-body-md text-on_surface truncate">{device.name}</p>
                      <p className="text-caption text-on_surface_variant">
                        {device.connected ? 'Connected' : 'Not connected'} ·{' '}
                        {lastSynced(device.lastSyncAt)}
                      </p>
                      <p className="text-mono-sm text-on_surface_variant/70 truncate">
                        {device.path}
                      </p>
                    </div>
                    {forgetting !== device.id && (
                      <div className="flex gap-2 flex-shrink-0">
                        <button
                          aria-label={`Rename ${device.name}`}
                          onClick={() => {
                            setForgetting(null);
                            setEditing({ id: device.id, name: device.customName ?? device.name });
                          }}
                          className={SECONDARY}
                        >
                          Rename
                        </button>
                        <button
                          aria-label={`Forget ${device.name}`}
                          onClick={() => {
                            setEditing(null);
                            setForgetting(device.id);
                          }}
                          className={SECONDARY}
                        >
                          Forget
                        </button>
                      </div>
                    )}
                  </div>
                  {forgetting === device.id && (
                    <div className="mt-3">
                      <p className="text-body-md text-on_surface_variant leading-relaxed">
                        JellyTunes deletes what it remembers about this device. No file on the
                        device is changed. If you connect it again, the music already on it is
                        treated as yours: JellyTunes will not update or remove it.
                      </p>
                      <div className="flex gap-2 justify-end mt-2">
                        <button onClick={() => setForgetting(null)} className={SECONDARY}>
                          Cancel
                        </button>
                        <button
                          onClick={() => {
                            onForget(device.id);
                            setForgetting(null);
                          }}
                          className={`px-3 py-1.5 text-body-md rounded-lg bg-error hover:bg-error/80 text-on_primary_container font-medium ${FOCUS}`}
                        >
                          Forget device
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
