# E2E Testing

JellyTunes uses Playwright to drive the real Electron app against a containerised Jellyfin server. The suite runs on the developer's machine and in CI on Linux (see Where It Runs).

## Quick Start

**First time only in a fresh checkout / worktree** — build the native addons for
the Electron ABI, then bake the two provisioned Jellyfin images (this also
generates ~46 MB of fixtures per version):

```bash
pnpm install                           # runs electron-builder install-app-deps
                                       # (better-sqlite3 etc. against the Electron ABI)
bash tests/e2e/docker/rebuild.sh 10.11.11   # jellytunes-e2e:1-10.11.11 from jellyfin/jellyfin:10.11.11.20260606-153911
bash tests/e2e/docker/rebuild.sh 12.4        # jellytunes-e2e:1-12.4 from jellyfin/jellyfin:12.4.20261026-211555
```

If a run fails at `firstWindow()` / "Target page … has been closed", the native
addons were not rebuilt for this working copy — run `pnpm run postinstall`.

**Every day:**

```bash
# Run the full matrix — both jellyfin-10.11.11 and jellyfin-12.4 in one invocation
pnpm test:e2e

# Run only one version (note: no `--` — pnpm 11 does not forward args past it)
pnpm test:e2e --project=jellyfin-10.11.11
pnpm test:e2e --project=jellyfin-12.4

# After you're done, stop the containers. Keep `-v`: the images declare anonymous
# /config and /cache volumes, and a plain `down` leaves them behind. After the next
# rebuild.sh they shadow the freshly baked config, so the API key in .server.*.json
# no longer exists in the container and every check fails with HTTP 401.
docker compose -f tests/e2e/docker-compose.10.11.11.yml down -v
docker compose -f tests/e2e/docker-compose.12.4.yml down -v
```

> **Versions**: the projects are named after the exact Jellyfin versions they run. 12.4 is the main target (latest stable at the time of writing); 10.11.11 is the last of the old line. 10.10 and older are no longer tested. Images are pinned to immutable timestamped tags in `tests/e2e/docker/rebuild.sh`; raise a version in a PR of its own.

Jellyfin needs roughly 22 seconds from a cold up -d to answer HTTP requests. The test suite's global setup polls for up to 60 seconds before giving up with an actionable error message.

## Compatibility matrix

JellyTunes must work against Jellyfin **10.11** (legacy auth still accepted) **and**
against **12.x** with hardened auth (`EnableLegacyAuthorization=false`). The two
Playwright projects are the standing gate for both ends of that range:

| Project             | Image                                        | Auth posture                                                                 |
| ------------------- | -------------------------------------------- | ---------------------------------------------------------------------------- |
| `jellyfin-10.11.11` | `jellyfin/jellyfin:10.11.11.20260606-153911` | legacy `X-Emby-Token` still accepted                                         |
| `jellyfin-12.4`     | `jellyfin/jellyfin:12.4.20261026-211555`     | `EnableLegacyAuthorization=false`, modern `Authorization: MediaBrowser` only |

`rebuild.sh 12.4` injects the hardening flag into `system.xml` before baking the
image. Both projects run the same 11 scenarios (18 Playwright tests each, 36 in total) and are
expected to end with everything passing and nothing skipped. See `docs/JELLYFIN_API.md` →
"Authentication header" for the auth details (that audit was run on 10.10.3 and 12.0).

## Test Status

The suite runs 11 scenarios (18 Playwright tests per project):

| Scenario                   | Status     | Notes                                                                                                                                                                                                                                                                |
| -------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **E1** Connection          | ✅ Passing | Verifies the Electron app connects to Jellyfin via the apikey form (default mode)                                                                                                                                                                                    |
| **E2** Sync & disk tree    | ✅ Passing | Downloads tracks and validates folder structure on disk                                                                                                                                                                                                              |
| **E3** Re-sync no-op       | ✅ Passing | Historically flaked ~1 in 8. It was traced to the post-sync "Sync complete" modal painting after `listTree` sees the files; `dismissSyncSuccessModal()` now waits the modal out.                                                                                     |
| **E4** FLAC→MP3 conversion | ✅ Passing | Converts FLAC to MP3 and validates output                                                                                                                                                                                                                            |
| **E5** Cancellation        | ✅ Passing | Cancels mid-sync once the progress label reads Copying/Converting, asserts the `CANCELLING` state, that no track is written after the cancel and that no temp files are left. Cancellation checkpoints in `copyTrackFile` and `convertAndCopy` are also unit tested. |
| **E6** Playlist sync       | ✅ Passing | Asserts the tracks and the generated .m3u8 index, including that its entries resolve on disk                                                                                                                                                                         |
| **E7** Deselect & remove   | ✅ Passing | Exercises the delete-only preview branch and asserts the destination ends empty                                                                                                                                                                                      |
| **E8** Metadata layout     | ✅ Passing | Untagged album (AlbumId→MusicAlbum) and compilation folder placement — 2 tests                                                                                                                                                                                       |
| **E9** Navigation          | ✅ Passing | Tabs, server-side search and select-all — 4 tests, no sync, fastest in the suite                                                                                                                                                                                     |
| **E10** Password auth      | ✅ Passing | Same library assertion as E1 but drives `login()` in `'password'` mode. Both projects run it.                                                                                                                                                                        |
| **E11** About modal        | ✅ Passing | The update-check line fits on one line in each of its four variants — 4 tests                                                                                                                                                                                        |
| **E12** DB migration       | ✅ Passing | A database written by v0.2.1, v0.3.0, v0.7.2 or v0.7.3 (schemas in `support/old-schemas`) opens with every row intact and ends with the schema of a new install. Needs no Jellyfin data — 5 tests                                                                    |
| **E14** Legacy ID3 tags    | ✅ Passing | Converts FLAC with ID3v2.3 tags (no v1) and checks copied MP3s stay in sync on a second preview — 2 tests                                                                                                                                                            |

The dual-project matrix exercises **both** auth flows against both Jellyfin
majors:

| Auth flow → / Jellyfin project | `jellyfin-10.11.11` | `jellyfin-12.4` |
| ------------------------------ | ------------------- | --------------- |
| API key (default mode)         | E1                  | E1              |
| Username + password            | E10                 | E10             |

`provision.mjs` writes `username: 'e2e'` and `password: 'e2e-password'` into
`.server.<version>.json`; the E10 spec pulls them through `login()`'s
`serverConfig` to switch the LoginScreen into password mode.

Password auth normally refuses a plain-`http://` server URL (credentials must
not cross the wire in the clear). The containers are served at
`http://127.0.0.1:809{6,7}`, so `isSecureAuthUrl()` exempts loopback hosts
(`localhost`, `127.0.0.0/8`, `[::1]`) — the browser "potentially trustworthy
origin" rule. E10 therefore exercises the real password flow without a TLS
terminator; the non-loopback `http://` block stays covered by
`useJellyfinConnection.test.tsx`.

The select-all confirmation dialog (select-all-confirm-dialog) is not covered: it only opens above 500 items and the fixture library has four. Covering it would require a fixture library two orders of magnitude larger, which is not worth the runtime.

## Known Issues

### Jellyfin 12 provisioning — resolved

`bash tests/e2e/docker/rebuild.sh 12.4` and `pnpm test:e2e --project=jellyfin-12.4`
both work. History, for the record:

- `provision.mjs` was migrated to the `Authorization: MediaBrowser`
  header. The `{ Username, Pw }` body to `/Users/AuthenticateByName` is fine on
  Jellyfin 12.0 — that part was never the problem.
- What actually remained was fixed afterwards:
  1. `rebuild.sh` hardcoded the moving `jellyfin/jellyfin:12.0-rc7` rc tag →
     now pinned to an immutable timestamped tag (the current pins are in the table above).
  2. `rebuild.sh` ran `docker cp` against the _live_ throwaway container, baking
     an inconsistent SQLite snapshot (uncheckpointed WAL) that crashed Jellyfin
     12's migration service on boot (exit 139). It now `docker stop`s the
     container first.
  3. Both compose files derived the same Compose project name (`e2e`), so
     `pnpm test:e2e` (both projects) evicted one container while starting the
     other. Each file now declares a unique `name:`.

## Test Library

The suite tests against a Jellyfin library with:

- 3 artists
- 4 albums (including one compilation and one with untagged tracks)
- 10 tracks total
- 1 playlist
- FLAC, MP3, and untagged audio formats

The music library and test fixtures are generated in tests/e2e/fixtures/music/ by running bash tests/e2e/docker/rebuild.sh. They are byte-reproducible via shasum and are gitignored (never committed).

## Selector Naming Convention

Test selectors use the data-testid attribute for locating UI elements. These conventions ensure consistent, maintainable test code.

### Authentication Screen

The auth screen renders one of two forms. The default (apikey) form is what
E1 drives; the password form is what E10 drives .

```tsx
// apikey mode (default — E1)
<div data-testid="auth-screen">
  <input data-testid="server-url-input" type="url" />
  <input data-testid="api-key-input" type="password" />
  <button data-testid="connect-button">Conectar</button>
  <button data-testid="mode-toggle-password">Use username + password</button>
  {error && <div data-testid="error-message">{error}</div>}
</div>

// password mode (E10)
<div data-testid="auth-screen">
  <input data-testid="server-url-input" type="url" />
  <input data-testid="username-input" type="text" />
  <input data-testid="password-input" type="password" />
  <button data-testid="connect-button">Sign in</button>
  <button data-testid="mode-toggle-apikey">Use an API key instead</button>
  {error && <div data-testid="error-message">{error}</div>}
</div>
```

### Library Screen

```tsx
<div data-testid="library-screen">
  <div data-testid="library-content">
    <button data-testid="tab-artists">Artistas</button>
    <button data-testid="tab-albums">Albums</button>
    <button data-testid="tab-playlists">Playlists</button>

    <div data-testid="artists-list">
      {artists.map((artist) => (
        <div key={artist.id} data-testid="artist-item">
          <span data-testid="artist-name">{artist.name}</span>
          <span data-testid="album-count">{artist.albumCount}</span>
        </div>
      ))}
    </div>

    <div data-testid="albums-list">
      {albums.map((album) => (
        <div key={album.id} data-testid="album-item">
          <img data-testid="album-cover" src={album.coverUrl} />
        </div>
      ))}
    </div>
  </div>
</div>
```

### Tracks List

```tsx
<div data-testid="tracks-list">
  {tracks.map((track) => (
    <div key={track.id} data-testid="track-item">
      <input data-testid="track-checkbox" type="checkbox" />
      <span data-testid="track-number">{track.number}</span>
      <span data-testid="track-title">{track.title}</span>
      <span data-testid="track-duration">{track.duration}</span>
    </div>
  ))}
</div>
```

### USB Device & Synchronization

```tsx
{deviceConnected && (
  <div data-testid="usb-device-connected">
    <span data-testid="device-name">{device.name}</span>
    <span data-testid="available-space">{formatBytes(device.space)}</span>
  </div>
)}

<button data-testid="sync-button" disabled={!deviceConnected}>
  Sincronizar
</button>

<span data-testid="selected-count">{selectedCount}</span>
<span data-testid="required-space">{formatBytes(requiredSpace)}</span>

{syncing && (
  <div data-testid="sync-progress">
    <progress data-testid="sync-progress-bar" value={progress} max={100} />
  </div>
)}

{syncComplete && <div data-testid="sync-complete">Sync complete</div>}
{syncCancelled && <div data-testid="sync-cancelled">Sync cancelled</div>}
```

### Search & Filters

```tsx
<input data-testid="search-input" type="search" />

<button data-testid="filter-button">Filtros</button>

{activeFilters.map(filter => (
  <span key={filter.id} data-testid="active-filter">{filter.label}</span>
))}

<div data-testid="search-results">
  {results.map(result => (
    <div key={result.id} data-testid="search-item">
      <span data-testid="result-type">{result.type}</span>
    </div>
  ))}
</div>

<button data-testid="clear-filters-button">Limpiar filtros</button>
```

### Breadcrumbs & Navigation

```tsx
<nav data-testid="breadcrumb">
  {breadcrumbs.map((crumb, index) => (
    <span key={index}>{crumb.label}</span>
  ))}
</nav>
```

### Offline & Error States

```tsx
{
  isOffline && <div data-testid="offline-status">Modo offline</div>;
}

<div data-testid="cached-content">{/* Cached content */}</div>;

{
  error && (
    <div data-testid="generic-error-message">
      {userFriendlyMessage}
      <button onClick={showTechnicalDetails}>Show technical details</button>
    </div>
  );
}

{
  technicalDetails && <pre data-testid="technical-details">{JSON.stringify(details, null, 2)}</pre>;
}
```

### Selector Guidelines

1. All data-testid values must be unique within their context
2. Dynamic lists (artists, albums, tracks) should use consistent data-testid values across iterations
3. Conditional elements should have data-testid for both true and false states when relevant
4. Prefer data-testid over CSS classes for test selectors
5. Do not remove data-testid from production builds — they have minimal impact and enable real-user debugging

## Server Configuration

The test suite reads server connection details from tests/e2e/.server.10.11.11.json or .server.12.4.json (one per version), gitignored files generated by rebuild.sh:

```json
{
  "url": "http://localhost:8096",
  "apiKey": "YOUR_JELLYFIN_API_KEY",
  "userId": "...",
  "username": "e2e",
  "password": "e2e-password"
}
```

The `username` / `password` fields are used by **E10 only** (password-mode
login). They are written by `provision.mjs` so every scenario matrix entry
above can run without extra setup. This file is generated (never committed)
to avoid leaking credentials in a public repository.

## Fixtures & Generated Data

Music fixtures are generated in tests/e2e/fixtures/music/ by the rebuild script and are byte-reproducible. They are gitignored and regenerated on each rebuild.sh run.

## Why the Suite Never Skips

The test suite's globalSetup hook explicitly fails (with an actionable error message) if the Jellyfin server is unavailable. There is no silent skip. This ensures that developers catch connectivity issues immediately instead of getting a false green.

## Where It Runs

An installed app checks for updates at start, and that request is counted in the
usage statistics. Anything automated that starts one (a test, a script, a manual
check in a virtual machine) sets `JELLYTUNES_NO_UPDATE_CHECK=1`. The harness does
it for every launch.

- **Locally**: needs Docker; see Quick Start above.
- **CI** (`.github/workflows/e2e.yml`, Linux, under xvfb): Jellyfin 12.4 on every pull request that touches `src/` or `tests/e2e/`; 12.4 and 10.11.11 on a `v*` tag or a manual run. It is advisory (not part of the required `pr-gate` check) until it has run about ten times without a false failure.

CI also gates every pull request with typecheck, lint, format, build and the unit tests on Ubuntu and Windows.
