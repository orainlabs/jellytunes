import { useRef, useState } from 'react';
import type { RemovedOnServerSummary } from '../../../sync/removal-summary';
import { logger } from '../utils/logger';

export type RemovalCheck =
  | { status: 'checking' }
  | { status: 'done'; found: RemovedOnServerSummary }
  | null;

type FindRemovedOptions = Parameters<typeof window.api.findRemoved>[0];

/** The tracks on the device that the server no longer has, for the sync preview. */
export function useRemovalCheck() {
  const [removalCheck, setRemovalCheck] = useState<RemovalCheck>(null);
  const [tickedFolders, setTickedFolders] = useState<Set<string>>(new Set());
  // An answer for an earlier preview must not show in a later one.
  const latest = useRef(0);

  const resetRemovalCheck = (): void => {
    latest.current += 1;
    setRemovalCheck(null);
    setTickedFolders(new Set());
  };

  const checkRemoved = async (options: FindRemovedOptions): Promise<void> => {
    resetRemovalCheck();
    const run = latest.current;
    setRemovalCheck({ status: 'checking' });
    try {
      const { success, gone, held } = await window.api.findRemoved(options);
      if (run !== latest.current) return;
      setRemovalCheck(success ? { status: 'done', found: { gone, held } } : null);
    } catch (error) {
      logger.error(
        'Check for removed tracks failed: ' +
          (error instanceof Error ? error.message : String(error)),
      );
      if (run === latest.current) setRemovalCheck(null);
    }
  };

  const toggleRemovalFolder = (folder: string): void => {
    setTickedFolders((prev) => {
      const next = new Set(prev);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
  };

  /** Only what the preview listed at this moment, plus the ticked folders. */
  const confirmedRemovals = (): string[] => {
    if (removalCheck?.status !== 'done') return [];
    const { gone, held } = removalCheck.found;
    return [
      ...gone,
      ...held.filter((f) => tickedFolders.has(f.folder)).flatMap((f) => f.tracks),
    ].map((t) => t.trackId);
  };

  return {
    removalCheck,
    tickedFolders,
    checkRemoved,
    resetRemovalCheck,
    toggleRemovalFolder,
    confirmedRemovals,
  };
}
