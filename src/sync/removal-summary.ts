/** What the sync preview shows of the tracks that the server no longer has. */

export interface RemovedTrack {
  trackId: string;
  name: string;
}

export interface RemovedOnServerSummary {
  gone: RemovedTrack[];
  held: { folder: string; tracks: RemovedTrack[] }[];
}

interface StoredTrack {
  trackId: string;
  serverPath?: string | null;
  destinationPath: string;
}

const toTrack = (rec: StoredTrack): RemovedTrack => ({
  trackId: rec.trackId,
  name: (rec.serverPath ?? rec.destinationPath).split(/[\\/]/).pop() ?? rec.trackId,
});

export function summarizeRemoved(found: {
  gone: StoredTrack[];
  held: { folder: string; records: StoredTrack[] }[];
}): RemovedOnServerSummary {
  return {
    gone: found.gone.map(toTrack),
    held: found.held.map(({ folder, records }) => ({ folder, tracks: records.map(toTrack) })),
  };
}
