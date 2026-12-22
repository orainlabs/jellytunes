/**
 * The identity file a destination carries, so two devices that mount on the
 * same path keep separate state (#22). Name and settings stay in the database.
 */
import { randomUUID } from 'crypto';
import { readFile, rename, unlink, writeFile } from 'fs/promises';
import path from 'path';

export const DEVICE_MARKER_NAME = '.jellytunes-device.json';

export type DeviceMarker =
  { status: 'ok'; id: string } | { status: 'absent' } | { status: 'unreadable'; reason: string };

export interface MarkerIo {
  readFile: (file: string) => Promise<string>;
  writeFile: (file: string, data: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  unlink: (file: string) => Promise<void>;
}

const nodeIo: MarkerIo = {
  readFile: (file) => readFile(file, 'utf-8'),
  writeFile: (file, data) => writeFile(file, data),
  rename,
  unlink,
};

export async function readDeviceMarker(dir: string, io: MarkerIo = nodeIo): Promise<DeviceMarker> {
  let content: string;
  try {
    content = await io.readFile(path.join(dir, DEVICE_MARKER_NAME));
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' ? { status: 'absent' } : { status: 'unreadable', reason: message };
  }
  try {
    const { version, id } = JSON.parse(content) as { version?: unknown; id?: unknown };
    if (version === 1 && typeof id === 'string' && id) return { status: 'ok', id };
    return { status: 'unreadable', reason: 'unknown format' };
  } catch {
    return { status: 'unreadable', reason: 'not valid JSON' };
  }
}

/**
 * The id of the destination, writing the marker if it has none. Returns null
 * for a marker that cannot be used: it is never overwritten. Throws when the
 * destination cannot be written to.
 */
export async function createDeviceMarker(
  dir: string,
  io: MarkerIo = nodeIo,
): Promise<string | null> {
  const existing = await readDeviceMarker(dir, io);
  if (existing.status === 'ok') return existing.id;
  if (existing.status === 'unreadable') return null;

  const id = randomUUID();
  const temp = path.join(dir, `.jtp-${id}`);
  try {
    await io.writeFile(temp, JSON.stringify({ version: 1, id }));
    await io.rename(temp, path.join(dir, DEVICE_MARKER_NAME));
  } catch (error) {
    await io.unlink(temp).catch(() => {});
    throw error;
  }
  return id;
}
