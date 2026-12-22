# Changelog

## [Unreleased]

## [0.8.0] — 2026-12-22

### Added

- **Known devices** ([#22](https://github.com/orainlabs/jellytunes/issues/22)). A list in the sidebar shows the devices JellyTunes has synced to, connected or not. A device you synced with an earlier version appears after its next sync. Give each one a name, or forget one you no longer use. Forgetting deletes only JellyTunes' record: no file on the device is changed, and the music already there is then treated as yours. Names are kept on the computer, not written to the device.
- A device that cannot be written to says so when you open it, not one failed track at a time. On Windows a write-protected card may not be detected.
- **Legacy ID3 tags**, a switch per device for older players that cannot read ID3v2.4 ([#29](https://github.com/orainlabs/jellytunes/pull/29), thanks @russelljennings). MP3 files are written with ID3v2.3. Turning it on or off rewrites the tags of the MP3 files already synced to that device.
- **Tracks deleted or renamed on the server can be removed from the device** ([#57](https://github.com/orainlabs/jellytunes/issues/57)). The sync preview lists them and Confirm removes them. Only files a sync wrote and nobody changed. If a whole folder is gone from the server, nothing in it is removed unless you tick it.

### Fixed

- **Folders are kept when the Jellyfin server runs on Windows** ([#54](https://github.com/orainlabs/jellytunes/issues/54)). Earlier versions wrote every track to the root of the device, so tracks with the same file name overwrote each other. If your Jellyfin server runs on Windows, the next sync moves your music on the device into Artist/Album folders. Tracks that shared a file name are downloaded again.
- Changing the bitrate re-encodes the MP3s already on the device; the next sync downloads them again ([#71](https://github.com/orainlabs/jellytunes/issues/71)). Turning MP3 conversion off now replaces the converted MP3s with the original files. Before, a converted file was renamed to the original extension with MP3 audio inside. The sync preview now follows a change of either setting.
- The sync preview now follows a change of the cover art setting.
- With MP3 conversion on, an MP3 that was copied as it is no longer shows as out of sync forever.
- The sync preview of a device that was synced before now counts the tracks that are missing from it and the files that are going to move. On the first visit it showed them as already on the device, or left them out.
- Quitting JellyTunes right after opening it could leave the process running in the background. It now exits. Found on Linux.
- A detected drive that you also added with "Add folder" is listed once, under Devices, not a second time under Folders.
- One album that was deleted on the server no longer makes the other selected albums fail to load. A selected item that cannot be loaded is no longer counted as removed in the preview.
- **Two drives that mount at the same place are now two devices** ([#22](https://github.com/orainlabs/jellytunes/issues/22)). Sync history, settings and the list of files JellyTunes wrote belong to the device, not to its drive letter or path. The same drive under a new letter or path keeps them. The first sync to a device writes a small file, `.jellytunes-device.json`, to the sync folder. Keep it: without it the device is seen as new. A card that was cloned carries the same file and counts as the same device. The database is rebuilt once on update and a copy is left next to it. An older JellyTunes can open the rebuilt database, but it goes by drive letter again.
- **Each device keeps its own sync settings** ([#70](https://github.com/orainlabs/jellytunes/issues/70)). A detected drive that was never added with "Add folder" forgot MP3 conversion, bitrate, cover art and legacy ID3 tags, or took them from the device you had open before. On a device that was synced but has no saved choice, the settings are read from what was synced to it.
- A sync that moves a file on the device no longer leaves the old copy behind when the track's tags or cover art setting changed too. This does not cover files renamed on the server.

### Changed

- Links open outside the app only when they are web or mail addresses, and the app window stays on its own page.

## [0.7.3] — 2026-12-21

### Data safety

- **JellyTunes only changes files it wrote**. A file already on the device that JellyTunes has no record of, or whose size changed since it was written, is no longer overwritten, retagged, re-encoded, moved or deleted. This covers audio, `.lrc`, `cover.jpg` and playlists. The sync summary shows how many files were left as they were. 0.7.2 overwrote a file of a different size at the same path, and deleted files with the same name in another audio format.
- **Removing items deletes only what a sync recorded.** 0.7.2 deleted whatever sat at the path it derived from the server, any same-name playlist, and every non-music file in a folder left without music. Now a folder is emptied only of OS files such as `.DS_Store` and `Thumbs.db`. If the sync records or a playlist on the device cannot be read, nothing is removed and the reason is shown.
- **Switching lyrics to "Embed" removes only the `.lrc` files that earlier syncs wrote**, not every `.lrc` with a matching name.
- **Files are written under a temporary name, checked, then renamed**. A full disk, a cancelled sync or a crashed conversion no longer leaves a cut file under the real name, or removes the old file with nothing to replace it. An unplugged drive can still lose data that the system had not written out yet.
- **Known limit.** If the drive letter or mount path changes, or the database is lost, files from earlier syncs are not recognised. They are kept, not updated or removed, and counted in the summary.

### Changed

- **Electron 44.13.3.** Updates the bundled Electron to the latest 44.x, which includes the Electron and Chromium security fixes released since 44.3.
- **The sync summary tells apart a sync that finished with errors from one that failed** ([#27](https://github.com/orainlabs/jellytunes/issues/27)). A sync that copied most of a library and failed on a few tracks used to end with "Sync failed". It now says "Sync completed with errors", shows how many tracks were copied, already up to date and failed, and lists the errors. The library view and the device's synced list are refreshed after such a sync instead of being left as they were.
- **Per-track errors say what to do.** A `404` from Jellyfin now reads `Download failed: 404 Not Found` once, with a hint to rescan the library in Jellyfin. An empty file reports that the server returned an empty file and the file may have been removed from the library. FFmpeg errors keep the useful part of their message (for example `Error opening output ...: No such file or directory`) with absolute paths replaced by `<path>`, instead of collapsing to a bare `<path>`.
- **`main.log` and Report a Bug carry more context for support.** `[sync-start]` now lists the kinds of items picked (for example `itemTypes=albumArtist:2489 album:1`) and the detected server root. A new `[server-info]` line, written once after the library loads and again after each refresh, records the Jellyfin version and the artist, album artist, album and track totals the server reports. Report a Bug includes the last `[server-info]` line, or `server-info: unknown` when it is no longer in the log. It contains only counts and a version, no names or paths.

### Fixed

- **A failed update check is no longer shown as "Up to date"** and is not cached for 24 hours. About now says "Could not check for updates. Try again later."
- **macOS: the window could stay blank after the keychain prompt.** The app asked for the keychain while the window was still loading, and if the prompt stayed open for about 15 seconds or more the page never appeared until you restarted. It now asks after the window has loaded. The app is not signed, so macOS still asks again after each update.
- **Cover art set to "None" made every file look changed after a restart.** At each start the app recorded those files as having embedded cover art, so the sync preview listed them all as changed and the next sync rewrote their tags. The setting is now kept. If you use "None", the first sync after this update may rewrite the tags one more time.
- **Lyrics were missing from FLAC converted to MP3** ([#49](https://github.com/orainlabs/jellytunes/issues/49)). With lyrics set to "Embed", the lyrics were written with the source format instead of the format of the file on the device, and FFmpeg failed. The ReplayGain step had the same wrong format and logged a warning; its tags were already present, copied from the source during the conversion.
- **Windows: conversions failed on tracks whose destination path reached 260 characters** ([#27](https://github.com/orainlabs/jellytunes/issues/27)). FFmpeg could not open the temporary input and exited with code 1. On Windows, and on NTFS, FAT32 and exFAT destinations, a file name that would push the path past the limit is now cut to fit. The start of the name, with the track number, is kept; when part of the name is dropped it ends with a short tag (for example `~a1b2`) made from the full name, so two tracks almost never share a file name (with 4 or fewer free characters they still can). The sync summary tells you how many names were shortened.
- **Playlist (`.m3u8`) entries now point at the file that was actually written**, including converted extensions and sanitised or shortened names. The playlist and the sync used to build the path separately.

### Internal

- E2E tests run in CI against Jellyfin 12.4 and 10.11.11, and migrate databases from v0.2.1, v0.3.0 and v0.7.2.
- A release waits for the maintainer's approval before anything is published.
- The update-check service keeps the last good answer from GitHub and serves it when GitHub fails.

## [0.7.2] — 2026-10-01

### Added

- **Only one JellyTunes runs at a time.** Launching it while it is already open brings the existing window to the front, restoring it if it was minimised, and the second launch exits. Two instances used to open the same database and interleave lines in the same log; on a slow Windows start it was easy to double-click into that.
- **Windows shows the volume label** next to the drive letter in the device list.
- **Open log folder in About.** A settings row, next to the analytics toggle, opens the folder that holds `main.log`. The issue template already asked for that file; now there is a way to find it.

### Changed

- **Downloads are checked before they reach FFmpeg or your device** ([#23](https://github.com/orainlabs/jellytunes/issues/23)). Every track, copied or converted, now downloads to a temporary file in the system temp directory and only moves to the device after its first bytes are confirmed to be audio. A server that answers `200` with an HTML page, JSON, text or an empty body fails that track with a message saying what came back, instead of an opaque `FFmpeg exited with code 1`, and nothing is written to the destination. Network and validation failures retry up to three times with backoff, a download that stalls is aborted instead of hanging the sync, and a track larger than 2 GiB is refused before streaming starts.
- **FFmpeg reads the downloaded file by path instead of from stdin**, and its temporary file lives in the system temp directory rather than on the device. Only the finished MP3 is written to the USB drive or SD card. This fixes conversions that failed on Windows in 0.7.1.
- **Embedded cover art is a baseline JPEG of at most 500 px.** FFmpeg used to re-encode the cover as PNG when converting, so a 106 KB JPEG from Jellyfin became roughly 880 KB inside every MP3. Covers are now requested at 500 px as JPEG; a baseline JPEG is embedded byte for byte, and a progressive JPEG or a PNG is re-encoded to baseline. The same applies to copied and re-tagged tracks and to the companion `cover.jpg`. Tracks already on the device are not re-downloaded just for this; the new cover arrives the next time a track is re-synced for another reason or you change the cover mode.
- **The "Sync failed" dialog shows every error**, one row per track in a scrollable list, with the track name highlighted in red. Each row gives the cause FFmpeg reported (for example `Invalid data found when processing input`) instead of only its exit code, absolute paths are removed from the messages, and long paths no longer push the layout out of shape.
- **`main.log` now tells the story of a sync.** Each sync opens with one `[sync-start]` line (app version, OS and architecture, destination filesystem, item and track counts, conversion, cover, lyrics and metadata settings), writes one `[track-failed]` line per failed track, network errors included, and closes with one `[sync-end]` line (copied, converted, re-tagged, skipped, failed and removed counts, duration, bytes written, and whether it was cancelled). When a conversion fails, the log records what FFmpeg actually received. Paths under your home folder are written as `~`, tokens and API keys never appear, and an idle app no longer grows the log every 15 seconds: volume detection only writes when the set of volumes changes.
- **Report a Bug includes your last sync.** The GitHub issue it opens used to carry the last 25 lines of the log, which were usually startup or volume-detection noise. It now carries a _Last sync_ section with that sync's start line, its failed tracks and its end line, trimmed to fit the URL GitHub accepts with an exact count of what was left out, plus up to ten other recent errors.
- **Electron 44.** Electron 33 is end-of-life and no longer receives Chromium security fixes. JellyTunes now runs on the supported 44 line with the renderer sandbox enabled. On Linux, Electron 44 talks to Wayland natively; if the compositor never reports the window as ready, JellyTunes shows it anyway after a short fallback instead of running with no window.
- The About dialog is regrouped into main links, secondary links and app settings, and stays intact at narrow widths.

### Fixed

- **Windows 11 24H2 and later.** Microsoft removed `wmic`, which JellyTunes used to list drives, read free space and detect the filesystem. Without it the destination filesystem came back as unknown, so artist, album and track names containing `< > : " | ? *` were not sanitised and those tracks failed. Drives are now read from `Win32_LogicalDisk` through a single PowerShell session that lives for the whole app session, the result does not depend on the Windows display language, and free space comes from the filesystem directly. Only removable and fixed drives are listed, as in 0.7.1, drive roots such as `E:\` are accepted as destinations, and the drive list no longer comes up empty when PowerShell is slow on a cold start. If detection does fail, the log says so once per session rather than on every poll. Even when the filesystem cannot be determined, names are sanitised for Windows.
- **macOS: syncing to a subfolder of a FAT32 or exFAT stick skipped name sanitisation.** Filesystem detection only worked for the root of a volume, so `~/Music` or `/Volumes/STICK/Music` came back as unknown, the filesystem badge disappeared, and characters such as `:` and `?` reached a filesystem that rejects them. The mount point is now resolved first.
- Sync no longer silently skips tracks when the synced DB record points at an audio file that no longer exists on the device. A formatted, swapped, or partially wiped device used to mark every missing track as "already synced" from the database alone, so the sync completed in seconds with the UI still claiming success while the device stayed empty; `.lrc` and ReplayGain sidecars were even written next to non-existent audio files. The truly-unchanged branch now verifies the file is on disk before short-circuiting, the path-changed branch now renames in place when the file is at the old path and falls back to a real re-download when neither path has the audio, and the Sync Preview now treats a synced record whose audio file is missing on disk as a new track that needs work.
- The estimated size no longer counts tracks twice when the selection overlaps, and the two storage bars use the same estimate of what the sync will write instead of disagreeing with each other. Album checkmarks now show when their artist is selected.

### Internal

- Track deduplication lives in one shared module used by the preview, the size estimate and the sync engine, instead of a local `Set` at each call site.
- CI: every job declares `timeout-minutes`, with a test that fails if one is missing; snapcraft pinned to 8.x after 9.1 broke the Linux build; native modules build on Node 24 to match Electron 44; the repo installs with pnpm 11; the flaky E2E cancel scenario synchronises on DOM state instead of timing.
- ffprobe stays a development dependency and is not shipped in the app.
- Dependency updates, including tailwind-merge 3.
- English only across the repo, with `scripts/check-spanish.sh` as the guard.
- 1721 unit tests green, plus typecheck, lint, format and build.

## [0.7.1] — 2026-09-13

### Changed

- **Connecting over plain HTTP asks for confirmation instead of refusing.** 0.7.0 blocked login to any non-loopback `http://` server outright, which left anyone running Jellyfin on a LAN without TLS unable to upgrade. JellyTunes now shows a blocking warning before any credential or validation request leaves the app: it states that the connection is not encrypted, gives a shared-network example, and requires ticking "I understand the risk" before Continue is enabled. Cancelling sends nothing, stores nothing, and returns you to the login form on the tab you were using. Confirming stores an entry keyed by `hostname:port` in the existing encrypted storage, so that server does not ask again, including on auto-reconnect after a restart and after logging out. A different hostname or port asks again, and confirmation data that cannot be read is treated as unconfirmed rather than assumed safe. The wording names the credential at stake: username and password, API key, or session data on an automatic reconnect. `localhost`, `127.0.0.1` and `::1` never see the dialog. The reasoning from 0.7.0 has not changed, an API key in the clear is still an admin-capable credential that never expires; the decision is now yours.
- **The application menu bar is hidden on Linux**, matching the Windows build. In the snap the titlebar and the menu bar were themed independently by the host GTK, so a dark system theme produced a dark titlebar above a light menu, and the CI snap and the Snap Store snap of the same commit did not agree with each other. Hiding the bar removes the element that showed the mismatch. Ctrl+C, Ctrl+V and Ctrl+X keep working in text fields, handled by the renderer. The Windows and macOS menus are unchanged.

### Fixed

- Sync Preview no longer inflates its counters when the selection overlaps. Choosing an artist together with its album artist, an album and a playlist that all resolve to the same tracks counted those tracks once per selected item, so 10 tracks on the server could report as 23 already on the device. When an item's tracks had already been claimed by an earlier item, the aggregation fell back to the raw undeduplicated count instead of treating it as zero additional tracks.
- The post-sync dialog no longer inflates "Copied", "Re-tagged" and "Moved". Same root cause in a different place: the copy phase incremented once per appearance of a track in the array returned for the selected items, not once per unique track, so the same overlapping selection reported "Copied: 32 tracks" for 10 real ones. The files written to the device were always correct, because a track already present is detected and skipped; only the counting was wrong. Tracks are now deduplicated by id across the estimate, copy and remove phases.

### Internal

- The application menu template moved to `src/main/app-menu.ts` with per-platform tests.
- Snap packaging investigated for the theming bug and closed with no net change to `package.json`. The `browser-support` plug was tried and removed again after it broke snap launch, and `gtk-3-themes`, `icon-themes` and `sound-themes` turned out to be redundant because the gnome extension already injects them. The plugs list keeps its array shape, since the `default` keyword only expands inside an array.
- Dependabot configuration with a grouped update for Electron.
- CI: the checks workflow no longer runs twice per push.
- 1227 unit tests green, plus typecheck, lint, format and build.

## [0.7.0] — 2026-09-10

### Added

- **Log in with your Jellyfin username and password** ([#9](https://github.com/orainlabs/jellytunes/issues/9)). An API key is no longer required to use JellyTunes. Password is now the default mode on the login screen, and the API key route stays one click away behind _Use an API key instead (advanced)_. The mode you used last is remembered, password sessions are stored encrypted and reconnect on launch, and the server URL field is focused when the screen opens.

### Changed

- **Jellyfin 12 support** ([#13](https://github.com/orainlabs/jellytunes/issues/13)). Every request now carries the `Authorization: MediaBrowser` header instead of the legacy `X-Emby-Token`. Jellyfin 12 rejects `X-Emby-Token` with a 401 out of the box, which is why 0.6.0 stopped resolving the library after a server upgrade. The single header covers Jellyfin 10.10 through 12, and a stable per-install device ID is now generated and sent alongside it.
- **HTTPS is required to log in**, for both password and API key. An API key sent over plaintext HTTP is an admin-capable, non-expiring credential, and a password is worse. Loopback addresses (`localhost`, `127.0.0.1`, `::1`) are exempt, since that traffic never leaves the machine. Sessions saved by an earlier version keep reconnecting as before; the gate applies when you log in.
- The library screen title now uses the tab label, so the Album Artists tab reads correctly instead of showing `albumArtists`.
- The About dialog tagline matches the one in the README and `package.json`.
- macOS builds ship unsigned again. The ad-hoc signing added after issue [#12](https://github.com/orainlabs/jellytunes/issues/12) rested on a wrong diagnosis and was reverted after testing 0.5.0 and 0.6.0 on real Apple silicon hardware. The README now explains the "damaged" dialog Apple silicon users actually see and the `xattr -cr` fix.

### Fixed

- A library tab that fails to load shows an empty or error state with a Retry button instead of an endless skeleton, on all five tabs. Retry now really refetches: it used to reset the tab to loading and then hit a guard that skipped the fetch, leaving it spinning forever.
- A login that cannot reach the server reports a readable message instead of `Failed to fetch`. The underlying error still goes to the log.
- "Could not identify user. Please select manually." is replaced by guidance about the API key, which is what that situation actually calls for.
- Genre browsing is scoped to the logged-in Jellyfin user, using the canonical userId query.
- Cancelling a sync stops mid-download instead of finishing the tracks already in flight, and no longer leaves `*.jt-tmp-*` orphans in the destination when the cancel lands during conversion.
- Password sessions refuse to auto-reconnect over plain HTTP, so a stored access token can't leak on restart.
- Login screen polish: focus rings on the mode toggles, no native browser validation bubble, and focus lands in the same place in both modes.

### Internal

- The Cucumber BDD suite is retired in favour of a Playwright E2E suite that runs against provisioned Jellyfin containers on both v11 and v12, with deterministic FFmpeg fixtures, per-version compose stacks and per-version server config. 28 scenarios green on both majors.
- Auth compatibility audit across Jellyfin 10.10 to 12 recorded in `docs/JELLYFIN_API.md`, including the `/Users/Me` 400 upstream quirk.
- Snap-aware analytics: the `linux-snap` platform value and four Snap Store sections in the dashboard.
- `main` is a rebase-only trunk; manual `git merge` is out.
- CI: explicit `permissions` blocks on the checks and worker workflows, `wrangler-action` pinned to a release commit, browserslist database refreshed.

## [0.6.0] — 2026-07-28

### Added

- **Snap package** — JellyTunes is on the Snap Store, so installing on Linux is one command and updates arrive on their own through snapd. If an interface it needs is not connected, the app says which one and gives you the command to connect it.
- **AppArmor profile in the `.deb`** — fixes the package failing to launch on Ubuntu 24.04.

### Changed

- **AppImage is deprecated.** It still runs, but Ubuntu 24.04+ can block Electron's sandbox, so it is no longer the recommended way to install. The [migration guide](docs/INSTALLATION.md) covers moving to Snap or `.deb`.
- `.deb` package metadata completed: multi-size icon set, synopsis, and homepage.

### Fixed

- The devices and folders list in the sidebar scrolls again in short viewports.
- The version update check no longer throws when the server answers with something unexpected.
- FFmpeg binaries are pinned per platform, so conversion behaves the same on every machine.
- USB and SD cards are detected reliably on Linux without shelling out to `df`.

### Internal

- Snap strict confinement work: USB and mount detection reworked to drop the `hardware-observe` and `mount-observe` interfaces, session storage moved to `secret-tool` (libsecret and the Secret portal) behind a provider selector, and interface state probed through `snapctl`.
- Snap builds and publishes from CI via LXD; release publishing is gated behind artifact verification.
- Windows CI fixed, and the logger no longer breaks under bundling.
- Test coverage added for packaging contracts, the secret store, and the Snap permissions mapper.

## [0.5.0] — 2026-06-07

### Added

- **Album Artists tab** — browse the library by album artist, distinct from track artist, with selection, sync, and track fetching fully independent from the Artists tab.
- **Genres** — browse, filter, and sync albums by genre via a dedicated Genres tab. Genre artwork is shown in the library list, the tab is toggleable for sync, and genres load on startup with a footer count.
- **ReplayGain tag embedding** — ReplayGain tags pulled from Jellyfin are embedded into synced tracks for consistent playback volume.
- **Hidden native menu bar** on Windows and macOS for a more focused window.
- **View → Toggle Developer Tools** menu item in dev builds.

### Fixed

- Resolved empty album and track tags when syncing by artist (batched `Ids=` fetch).
- Stopped the same track being repeatedly re-synced when shared across albums, by normalizing track metadata fields across all fetch endpoints.
- Device disk usage refreshes after a sync so the storage bar's "other" segment stays accurate.
- Storage bar audio segment no longer counts items marked WILL REMOVE.
- Hardened library pagination against servers that ignore the `Limit` parameter, guarding against endless loading on large libraries.
- More robust destination path handling using `path.dirname()` instead of brittle string slicing.

### Changed

- Replaced stray `console.warn` / `console.error` calls with the proper logger.
- `check` script aligned with CI and now runs the build in pre-commit.

## [0.4.0] — 2026-05-30

### Added

- **Lyrics sync** — full lyrics support: download `.lrc` sidecar files or embed lyrics directly into tracks. Handles Jellyfin 10.9+ JSON lyrics format and cleans up orphaned LRC files on mode change. Warns when embed mode is selected for FLAC/M4A tracks.
- **Cover art mode selector** — choose between embedded and companion file modes per device; setting is persisted across sessions.
- **Sync preview: three-column layout** — redesigned preview modal with fixed-width columns, total row, and per-category track/size/duration breakdown.
- **Sync preview: selection summary** — shows total tracks, combined duration, and estimated size before syncing.
- **Tick-based size estimation + batch track fetch** — track registry estimates file sizes during selection using tick-based sampling; album tracks are batch-fetched to reduce Jellyfin round-trips.
- **Shared `getTracksForItems` cache** in main process — prevents redundant fetches across concurrent requests.
- **`MAX_UNCACHED_FETCH_COUNT` threshold guard** — aborts selection when uncached track fetches would exceed the configured limit; item types are registered before selection to prevent guard bypass.
- **Select All: pagination and error handling** — dynamic page sizing, freeze on `totalCount` to prevent infinite loops, throttled concurrent fetches to avoid Jellyfin 500 errors, error notification, and tab-change cancellation.
- **Per-tab search state** — each library tab (Artists / Albums / Playlists) keeps an independent search query that persists when switching tabs.
- **Lazy image loading via `IntersectionObserver`** — library cover art loads on demand as rows enter the viewport.
- **Filter controls always visible** — filter/sort controls remain visible with a disabled state when they are not applicable, instead of being hidden.
- **`SyncSuccessModal`** replaces native `alert()` in all sync completion flows.

### Fixed

- Fixed stale `cover.jpg` and `.lrc` files not cleaned up when switching cover art mode or removing an item from selection.
- Fixed false "out of sync" detection when `coverArtMode` changes between activations.
- Fixed missing dot in LRC orphan path detection in `sync-core.ts`.
- Fixed sync v2 tech debt: disk-full hangs, ghost rows in `synced_tracks`, and concurrent temp file collisions.
- Fixed Select All race condition on large libraries; added visual feedback during bulk selection.
- Fixed Select All pagination infinite loop caused by a changing `totalCount`; now uses max page size and freezes the count.
- Fixed `EXDEV` error when moving temp files across device boundaries during sync (sync-files).
- Fixed race condition when companion cover directories were modified during sync loop — directories are now snapshotted before the loop begins.
- Fixed `willRemoveCount` in sync preview reflecting item count instead of track count.
- Fixed storage bar showing stale `~` prefix for artists with no indexed albums.
- Fixed storage bar not showing `~` while track sizes are still loading.
- Fixed library cover art disappearing on `onLoad` event.
- Fixed `dirPath` extraction in `sync-core.ts` using `lastIndexOf` instead of `path.dirname()`.
- Fixed lyrics not being processed for unchanged files when `lyricsMode` changes between syncs.
- Fixed non-404 lyrics fetch errors logged at error level on pre-10.9 servers; demoted to warn.
- Fixed sync preview per-category counts defaulting to `undefined`; now fall back to `0`. `formatDuration` now floors seconds correctly.
- Fixed UI regression: `setSyncSuccessData()` modal calls were accidentally removed.
- Fixed selection label showing cumulative count across all tabs instead of the active tab only.
- Fixed LoginScreen labels that were inadvertently translated to Spanish.
- Fixed cover art safety issues: temp file handling, error propagation, and `writeCompanionCover`.
- Fixed `syncedTracks` not being awaited before the uncached fetch threshold check.
- Fixed tick-based size estimation being too high (~500 kbps → ~280 kbps); suppressed unreliable track counts when size is tick-estimated.

### Changed

- Sync preview modal: removed per-item breakdown rows; shows aggregated totals only.
- Selection header layout: controls on the left, selection label on the right.
- Lyrics toggle order standardized to `off → embed → lrc`.
- Artist subtitles no longer show album count.
- Album subtitles no longer show `undefined` when track count is unavailable.

### Internal

- ESLint + Prettier activated across `src/` and `tests/`; security plugin rules enabled.
- Pre-commit hooks migrated from Husky to `.hooks`; includes typecheck and lint-staged.
- CI workflows unified into a single `checks` job; Windows smoke test removed.
- Vitest unit and sync tests switched to `node` environment for faster execution.
- Album track fetches in `getTracksForItems` are now batched rather than sequential.
- Stale cover path deduplication switched to `Set` for O(n) complexity.
- `formatBytes` extracted to `utils/format.ts`.

## [0.3.2] — 2026-04-27

### Changed

- Rebranded to **Orain Labs** — updated all repository links, emails, and API endpoints to `orainlabs.dev`
- Ko-fi and author references updated
- Legacy `oriaflow.dev` routes kept active for backwards compatibility

## [0.3.1] — 2026-04-17

### Fixed

- Fixed v0.2.x→v0.3.0 upgrade: synced items showed 0KB audio size and an empty "already synced" section in the sync preview. Tracks are now eagerly fetched for auto-selected synced items on device activation.
- Fixed the skip+convert heal path writing `null` file size to `synced_tracks` — the existing MP3 is now stat'd so the storage bar reflects accurate sizes after the first post-upgrade sync.
- Fixed cold-start crash (React error #311) on first launch — `createTrackRegistry` singleton no longer calls `useCallback` internally, which violated the Rules of Hooks.

## [0.3.0] — 2026-04-17

### Added

- **Sync preview modal** — before starting a sync, a modal shows a full breakdown of tracks to add, update, and remove, with color-coded rows (violet/yellow/green/red) and total size.
- **Out-of-sync detection** — the engine now detects tracks that have changed on the server since the last sync and marks them as "will update", not just new.
- **Storage bar redesign** — new visual indicator breaks down device space into synced music / selected / other files / free. Turns red when over capacity.
- **Estimated sizes with `~` prefix** — when MP3 conversion is active, sizes in the storage bar and preview modal are marked as approximate (`~120 MB (estimated)`).
- **Format-aware bitrate fallback** — size estimation picks a sensible default bitrate depending on the source format (FLAC vs existing MP3).
- **Persistent convert settings per destination** — the MP3 toggle and bitrate choice are saved per device and restored on next activation.
- **Preferences module** — durable settings storage wired into the main process.
- **Anonymous opt-in analytics** — lightweight usage metrics routed through a Cloudflare Worker proxy; can be toggled in the About modal.
- **Event-based USB watcher** — device detection rebuilt with OS events, retry logic, and a polling fallback; more reliable on all platforms.
- **Animated Selected size** — the "selected" size indicator animates during track loading so the user sees progress immediately.
- **Phase-aware sync progress** — the sticky footer progress bar now tracks individual sync phases (fetching / copying / converting / validating) with byte-level progress.

### Fixed

- Fixed FFmpeg argument order when embedding cover art into converted MP3s.
- Fixed stale closure in MP3 convert/bitrate handler — settings now captured correctly.
- Fixed negative sign on "will remove" count in sync preview modal.
- Fixed UI lockout during sync — Cancel is correctly the only blocked interaction; rest of the UI remains accessible.
- Fixed device storage size showing 0 on activation (itemTracks now populated from DB).
- Fixed skeleton flash when navigating library → sync tab and on device re-activation.
- Fixed selected size and preview track count for newly selected items on activation.
- Fixed track loading: tracks are now fetched eagerly on device activation, not lazily at sync time.
- Fixed About modal analytics toggle not matching the sync panel toggle style.
- Fixed `addDestination` returning a stale closure instead of the fresh destination object.

### Changed

- Migrated to Material Design 3 design tokens and typography scale.
- Sync preview modal and storage bar share a unified color language: violet = new, yellow = will-update, green = already-synced, red = will-remove.
- Folder removal redesigned with inline confirmation (no extra modal).
- Sync button shows a loading state while the preview is being computed.
- About modal now links to the privacy policy.
- `handleStartSync` no longer re-fetches tracks or calls `analyzeDiff` — data is pre-loaded at activation time.

### Internal

- Strict TypeScript configuration enabled across the project.
- `synced_tracks` DB schema improved; `columnExists` helper added; audio-format constants extracted.
- Vitest renderer infrastructure added; component and hook unit tests wired up.
- GitHub Actions CI/CD workflows updated.
