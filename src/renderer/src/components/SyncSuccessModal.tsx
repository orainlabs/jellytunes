import { useEffect, useState } from 'react';

interface SyncError {
  trackName: string;
  message: string;
  phase?: string;
}

interface SyncSuccessModalProps {
  tracksCopied: number;
  tracksSkipped: number;
  keptExisting?: number;
  shortenedNames?: number;
  tracksRetagged: number;
  lyricsAdded?: number;
  removed: number;
  errors: SyncError[];
  lyricsMode?: string;
  onClose: () => void;
}

const CTAS = [
  {
    label: 'Star us on GitHub',
    url: 'https://github.com/orainlabs/jellytunes',
  },
  {
    label: 'Report issues or suggest features',
    url: 'https://github.com/orainlabs/jellytunes/issues',
  },
  {
    label: 'Support development on Ko-fi ☕',
    url: 'https://ko-fi.com/orainlabs',
  },
];

export function SyncSuccessModal({
  tracksCopied,
  tracksSkipped,
  keptExisting = 0,
  shortenedNames = 0,
  tracksRetagged,
  lyricsAdded,
  removed,
  errors,
  lyricsMode,
  onClose,
}: SyncSuccessModalProps): JSX.Element {
  const [cta] = useState(() => CTAS[Math.floor(Date.now() / (24 * 60 * 60 * 1000)) % CTAS.length]);
  // ORAIN-0766 AC2: a third state — "completed with errors" — sits
  // between the existing two. Without it, a sync that ended with a few
  // failures but mostly succeeded (GitHub #27: 535 copied, 22.647
  // up-to-date, 13 failed) was shown as "Sync failed", so the user
  // assumed nothing synced.
  //
  //   - success         = no errors AND no failures → "Sync complete"
  //   - partialSuccess  = at least one error AND (some copied OR up-to-date) → "Sync completed with errors"
  //   - failed          = at least one error AND nothing copied nor up-to-date → "Sync failed"
  const hasProgress = tracksCopied > 0 || tracksSkipped > 0 || keptExisting > 0;
  const success = errors.length === 0;
  const partialSuccess = errors.length > 0 && hasProgress;

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  const handleOpenLogFolder = async () => {
    try {
      await window.api.openLogFolder();
    } catch {
      // best-effort: support the user wanted the button, log folder may not exist
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
      onClick={onClose}
    >
      <div
        className="bg-surface_container_low border border-outline_variant rounded-xl p-6 max-w-sm w-full mx-4 shadow-2xl max-h-[90vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 mb-4">
          {success ? (
            <span className="text-2xl">✓</span>
          ) : (
            // ORAIN-0752 AC1: ⚠ instead of ✗ so the icon next to the title
            // does not look like a window-close control. The data-testid
            // pins the assertion against future glyph changes.
            <span data-testid="sync-failed-icon" className="text-2xl text-error">
              ⚠
            </span>
          )}
          <h2
            className={
              success
                ? 'text-headline-md'
                : // ORAIN-0752 AC1: red title so the failure state is
                  // unambiguous at a glance (contrast ≈ 4.8:1 on
                  // surface_container_low #1a1a27). Shared by both
                  // "completed with errors" and "failed" — both have
                  // errors to acknowledge.
                  'text-headline-md text-error'
            }
          >
            {success
              ? 'Sync complete'
              : partialSuccess
                ? // ORAIN-0766 AC1: third title for the partial-success state.
                  'Sync completed with errors'
                : 'Sync failed'}
          </h2>
        </div>

        {success || partialSuccess ? (
          // ORAIN-0766 AC1: counters block is shared between "Sync
          // complete" (success) and "Sync completed with errors"
          // (partialSuccess). The Failed count is always shown when
          // errors is non-empty, so the user can read at a glance how
          // many tracks failed alongside how many synced.
          <div className="text-body-md text-on_surface_variant space-y-1 mb-5">
            {tracksCopied > 0 && (
              <p>
                Copied: <span className="text-on_surface">{tracksCopied} tracks</span>
              </p>
            )}
            {tracksRetagged > 0 && (
              <p>
                Re-tagged (metadata updated):{' '}
                <span className="text-on_surface">{tracksRetagged} tracks</span>
              </p>
            )}
            {lyricsMode !== 'off' && (
              <>
                {lyricsAdded !== undefined && lyricsAdded > 0 ? (
                  <p>
                    Lyrics added: <span className="text-on_surface">{lyricsAdded} tracks</span>
                  </p>
                ) : lyricsAdded === 0 ? (
                  <p>
                    Lyrics added: <span className="text-on_surface">No lyrics synced</span>
                  </p>
                ) : null}
              </>
            )}
            {tracksSkipped > 0 && (
              <p>
                Skipped (up-to-date): <span className="text-on_surface">{tracksSkipped}</span>
              </p>
            )}
            {keptExisting > 0 && (
              <p>
                Left as they were:{' '}
                <span className="text-on_surface">
                  {keptExisting} {keptExisting === 1 ? 'file' : 'files'} already on the device that
                  JellyTunes did not create
                </span>
              </p>
            )}
            {shortenedNames > 0 && (
              <p>
                Shortened:{' '}
                <span className="text-on_surface">
                  {shortenedNames} file {shortenedNames === 1 ? 'name was' : 'names were'} shortened
                  because the destination folder path is very long. Choose a shorter folder to keep
                  the full names.
                </span>
              </p>
            )}
            {removed > 0 && (
              <p>
                Removed: <span className="text-on_surface">{removed} items</span>
              </p>
            )}
            {errors.length > 0 && (
              <p>
                Errors: <span className="text-error">{errors.length}</span>
              </p>
            )}
          </div>
        ) : null}

        {(partialSuccess || (!success && errors.length > 0)) && (
          // ORAIN-0766 AC1: in partial-success the error list is shown
          // BELOW the counters. In the pure-failed state, it is the only
          // content (no counters). The container is constrained to
          // max-h-80 + overflow-y-auto so the modal never grows past
          // the viewport's 90% cap (ORAIN-0734).
          <div
            data-testid="sync-errors-list"
            className="text-body-md text-error max-h-80 overflow-y-auto mb-5 pr-1"
          >
            {errors.map((err, i) => (
              <div
                key={`${err.trackName}-${i}`}
                className="border-b border-outline_variant/40 last:border-b-0 py-2"
              >
                {err.trackName && (
                  // ORAIN-0752 AC2: failed-state track names use
                  // text-error + font-medium for contrast against
                  // surface_container_low (#cf6679 on #1a1a27 ≈ 4.8:1).
                  // The message below stays on_surface_variant by design
                  // (user decision: avoid "too much red" across the list).
                  <div
                    data-testid="sync-error-header"
                    className="text-error font-medium break-words"
                  >
                    {err.trackName}
                  </div>
                )}
                <div
                  data-testid="sync-error-message"
                  className="text-on_surface_variant text-xs break-words [overflow-wrap:anywhere]"
                >
                  {err.message}
                </div>
              </div>
            ))}
          </div>
        )}

        {success && (
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              window.open(cta.url);
            }}
            className="block w-full text-center px-4 py-2 text-body-md text-on_surface_variant hover:text-on_surface hover:bg-surface_container_high rounded-lg transition-colors mb-2"
          >
            {cta.label}
          </a>
        )}

        {errors.length > 0 && (
          <button
            onClick={handleOpenLogFolder}
            className="w-full px-4 py-2 text-body-md text-on_surface_variant hover:text-on_surface hover:bg-surface_container_high rounded-lg transition-colors mb-2"
          >
            Open log folder
          </button>
        )}

        <button
          onClick={onClose}
          className="w-full px-4 py-2 text-body-md bg-surface_container_high hover:bg-surface_container_highest rounded-lg transition-colors"
        >
          Close
        </button>
      </div>
    </div>
  );
}
