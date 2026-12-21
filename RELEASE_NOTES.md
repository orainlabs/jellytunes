## JellyTunes 0.7.3: your own files on the device stay untouched

This release is about not losing files. If you keep your own music, playlists or other files on the same drive you sync to, update.

### Read this before you update

**JellyTunes now changes only the files it wrote.** A file it has no record of is left as it is, even if it sits where a track should go. So is a file it wrote whose size has changed since. The sync summary says how many were left. If you want JellyTunes to write them, delete or move them and sync again.

**A new drive letter or mount path counts as unknown.** The same applies if the app's database is lost. Files from earlier syncs are then kept, not updated and not removed.

### What's fixed

**Your files are safe**. 0.7.2 could overwrite or delete files you had put on the device yourself: a file at the same path, the same song in another format, a playlist with the same name, or the other files in a folder that had no music left. It no longer does.

**A failed sync no longer leaves cut files.** Each file is written under a temporary name, checked, then renamed. A full disk, a cancel or a crashed conversion leaves the old file in place. An unplugged drive can still lose data that the system had not written out yet.

**Lyrics on FLAC converted to MP3** ([#49](https://github.com/orainlabs/jellytunes/issues/49)). With lyrics set to "Embed", they were missing. They are embedded now.

**Cover art "None" stays set.** After a restart, every file looked changed and the next sync rewrote its tags. The setting is now kept. If you use "None", the first sync after this update may rewrite the tags one more time.

**macOS blank window after the keychain prompt.** If the prompt stayed open for about 15 seconds or more, the window stayed blank until you restarted. JellyTunes now asks after the window has loaded. The app is not signed, so macOS still asks again after each update.

**Windows long paths** ([#27](https://github.com/orainlabs/jellytunes/issues/27)). Tracks whose path reached 260 characters failed to convert. Their file names are now shortened to fit, and the sync tells you how many. A shortened name keeps the track number.

**A sync with a few failed tracks is not a failed sync** ([#27](https://github.com/orainlabs/jellytunes/issues/27)). It now says "Sync completed with errors", shows what was copied and what failed, and each error says what to do.

**And smaller ones:**

- Playlists point at the file that was actually written, including converted and shortened names.
- A failed update check says so instead of "Up to date".
- Report a Bug includes your Jellyfin version and library totals. Counts and a version, no names or paths.
- Electron 44.13.3, with the security fixes released since 44.3.

---

### Installing

Full, current instructions for every platform live in the [installation guide](https://github.com/orainlabs/jellytunes#installation). Two things there are worth reading before you download:

- **macOS.** JellyTunes isn't signed with an Apple Developer certificate. On Apple silicon macOS reports that as the app being _damaged_, which it is not. The guide names both dialogs, says which chip produces which, and gives the one-line fix.
- **Linux.** Install from the Snap Store rather than from the assets below. The `.snap` is deliberately not attached here, because a file downloaded from GitHub carries no store signature and `snap install` rejects it. The `.deb` is in the assets, and so is the AppImage (legacy), which still runs but is deprecated. The [migration guide](https://github.com/orainlabs/jellytunes/blob/main/docs/INSTALLATION.md) walks you through moving to Snap or `.deb`.

Full technical detail is in the [CHANGELOG.md](https://github.com/orainlabs/jellytunes/blob/main/CHANGELOG.md).
