import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('rebuild.sh image pinning', () => {
  it('pins every image to an immutable timestamped tag, not a moving one', () => {
    // RUNTIME ASSUMPTION: each e2e image tag contains a .YYYYMMDD-HHMMSS build stamp so
    // re-runs on any machine (and CI) provision the same server build; a moving tag such
    // as "12.4" would silently change the audited target.
    const rebuildScript = readFileSync(join(__dirname, '../docker/rebuild.sh'), 'utf-8');

    const images = [...rebuildScript.matchAll(/JELLYFIN_IMAGE="(jellyfin\/jellyfin:[^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(images.length).toBe(2);
    for (const image of images) {
      expect(image).toMatch(/:\d+\.\d+(\.\d+)?\.\d{8}-\d{6}$/);
    }
    expect(images.some((i) => i.startsWith('jellyfin/jellyfin:12.4.'))).toBe(true);
    expect(images.some((i) => i.startsWith('jellyfin/jellyfin:10.11.11.'))).toBe(true);
  });

  it('edits system.xml with the sed form that works on both GNU and BSD', () => {
    const rebuildScript = readFileSync(join(__dirname, '../docker/rebuild.sh'), 'utf-8');
    // `sed -i ''` (BSD only) fails on Linux; `sed -i.bak` works on both.
    expect(rebuildScript).not.toMatch(/sed -i ''/);
    expect(rebuildScript).toMatch(/sed -i\.bak /);
  });
});

describe('rebuild.sh harness correctness', () => {
  it('stops the throwaway container before copying config/cache (Bug A fix)', () => {
    const rebuildScript = readFileSync(join(__dirname, '../docker/rebuild.sh'), 'utf-8');

    // Find the line where docker cp "$BUILD_NAME:/config" appears
    const dockerCpConfigIndex = rebuildScript.indexOf('docker cp "$BUILD_NAME:/config"');
    expect(dockerCpConfigIndex).toBeGreaterThan(-1, 'rebuild.sh should contain docker cp command');

    // Find the line where docker stop "$BUILD_NAME" appears
    const dockerStopIndex = rebuildScript.indexOf('docker stop "$BUILD_NAME"');

    // Verify docker stop comes BEFORE docker cp, and it's not commented out
    expect(dockerStopIndex).toBeGreaterThan(
      -1,
      'rebuild.sh must issue `docker stop "$BUILD_NAME"` before copying the config; ' +
        "a live-container snapshot bakes an inconsistent DB that crashes Jellyfin 12's migration service on boot",
    );
    expect(dockerStopIndex).toBeLessThan(
      dockerCpConfigIndex,
      'docker stop must come BEFORE docker cp so SQLite checkpoints its WAL',
    );
  });
});

describe('docker-compose files have unique project names', () => {
  it('docker-compose.10.11.11.yml declares a unique top-level name:', () => {
    const composeV11 = readFileSync(join(__dirname, '../docker-compose.10.11.11.yml'), 'utf-8');

    // Look for a top-level "name:" field in YAML (should be at the start of a line, not indented under services)
    const nameMatch = composeV11.match(/^name:\s*(.+)$/m);
    expect(nameMatch).toBeTruthy(
      'docker-compose.10.11.11.yml must declare a top-level `name:` field; ' +
        'distinct compose project names so `pnpm test:e2e` can hold both Jellyfin containers up at once',
    );
    expect(nameMatch?.[1]?.trim()).toBe('jellytunes-e2e-10-11-11');
  });

  it('docker-compose.12.4.yml declares a unique top-level name:', () => {
    const composeV12 = readFileSync(join(__dirname, '../docker-compose.12.4.yml'), 'utf-8');

    // Look for a top-level "name:" field in YAML
    const nameMatch = composeV12.match(/^name:\s*(.+)$/m);
    expect(nameMatch).toBeTruthy(
      'docker-compose.12.4.yml must declare a top-level `name:` field; ' +
        'distinct compose project names prevent the second `docker compose up` from evicting the first',
    );
    expect(nameMatch?.[1]?.trim()).toBe('jellytunes-e2e-12-4');
  });

  it('the two compose files have different project names (Bug B fix)', () => {
    const composeV11 = readFileSync(join(__dirname, '../docker-compose.10.11.11.yml'), 'utf-8');
    const composeV12 = readFileSync(join(__dirname, '../docker-compose.12.4.yml'), 'utf-8');

    const nameV11 = composeV11.match(/^name:\s*(.+)$/m)?.[1]?.trim();
    const nameV12 = composeV12.match(/^name:\s*(.+)$/m)?.[1]?.trim();

    expect(nameV11).toBeDefined();
    expect(nameV12).toBeDefined();
    expect(nameV11).not.toBe(nameV12);
  });
});
