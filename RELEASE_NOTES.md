## JellyTunes 0.8.0: each device keeps its own history

JellyTunes now tells devices apart, even when they share a drive letter or mount path. It can also remove tracks you deleted or renamed on the server.

### Read this before you update

**Connect each device where it was before.** For the first sync after the update, use the same drive letter or mount path as last time. That is how JellyTunes finds the history it already has.

**A small file appears on your device.** The first sync writes `.jellytunes-device.json` to the sync folder. Keep it: without it the device is seen as new. A cloned card carries the same file and counts as the same device.

**The app's database is rebuilt once.** A copy is left next to it. An older JellyTunes can open the rebuilt database, but it goes by drive letter again.

**If your Jellyfin server runs on Windows, your music moves.** Earlier versions wrote every track to the root of the device, so tracks with the same file name overwrote each other. The next sync moves your music into Artist/Album folders. Tracks that shared a file name are downloaded again. Only files that a sync wrote are touched.

### What's new

- **Known devices** ([#22](https://github.com/orainlabs/jellytunes/issues/22)). A list in the sidebar shows the devices JellyTunes has synced to, connected or not. A device you synced with an earlier version appears after its next sync. Name a device, or forget it. Forgetting changes no file on the device, and the music there is then treated as yours.
- **Remove tracks that are gone from the server** ([#57](https://github.com/orainlabs/jellytunes/issues/57)). The sync preview lists deleted and renamed tracks, and Confirm removes them. Only files that a sync wrote and nobody changed. If a whole folder is gone from the server, nothing in it is removed unless you tick it.
- **Legacy ID3 tags** for older players that cannot read ID3v2.4, set per device ([#29](https://github.com/orainlabs/jellytunes/pull/29), thanks @russelljennings).
- A device that cannot be written to says so when you open it. On Windows a write-protected card may not be detected.

### What's fixed

- **Two drives at the same place no longer share their history** ([#22](https://github.com/orainlabs/jellytunes/issues/22)).
- **Folders are kept when the Jellyfin server runs on Windows** ([#54](https://github.com/orainlabs/jellytunes/issues/54)).
- **Each device keeps its own sync settings** ([#70](https://github.com/orainlabs/jellytunes/issues/70)).
- **Changing the bitrate re-encodes the MP3s on the device** ([#71](https://github.com/orainlabs/jellytunes/issues/71)). Turning MP3 conversion off replaces them with the original files. Both mean downloading those tracks again.
- **The sync preview is more accurate.** It follows changes of bitrate, conversion and cover art, and counts missing and moved files on a device synced before.
- One album deleted on the server no longer makes the other selected albums fail to load.
- Quitting right after opening no longer leaves JellyTunes running in the background.
- A detected drive that you also added as a folder is listed once.

---

### Installing

Full, current instructions for every platform live in the [installation guide](https://github.com/orainlabs/jellytunes#installation). Two things there are worth reading before you download:

- **macOS.** JellyTunes isn't signed with an Apple Developer certificate. On Apple silicon macOS reports that as the app being _damaged_, which it is not. The guide names both dialogs, says which chip produces which, and gives the one-line fix.
- **Linux.** Install from the Snap Store rather than from the assets below. The `.snap` is deliberately not attached here, because a file downloaded from GitHub carries no store signature and `snap install` rejects it. The `.deb` is in the assets, and so is the AppImage (legacy), which still runs but is deprecated. The [migration guide](https://github.com/orainlabs/jellytunes/blob/main/docs/INSTALLATION.md) walks you through moving to Snap or `.deb`.

Full technical detail is in the [CHANGELOG.md](https://github.com/orainlabs/jellytunes/blob/main/CHANGELOG.md).
