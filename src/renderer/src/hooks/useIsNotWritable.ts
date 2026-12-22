import { useEffect, useState } from 'react';

/** Asked when a device is opened, so it is said up front rather than track by track. */
export function useIsNotWritable(path: string | null, opened: number): boolean {
  const [notWritable, setNotWritable] = useState<string | null>(null);

  useEffect(() => {
    if (!path) return;
    let current = true;
    void window.api?.isDeviceWritable?.(path).then((writable) => {
      if (current) setNotWritable(writable ? null : path);
    });
    return () => {
      current = false;
    };
  }, [path, opened]);

  return path !== null && notWritable === path;
}
