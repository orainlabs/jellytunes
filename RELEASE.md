# Release Process

How to ship a new JellyTunes version, end to end.

## 1. Release PR

The version, the CHANGELOG and the release notes go through a pull request like any other change. Nothing is committed to `main` by hand.

On a branch from `main`:

- [ ] `npm version <patch|minor|major> --no-git-tag-version` (changes `package.json` only)
- [ ] `CHANGELOG.md`: move the `[Unreleased]` entries under a heading for the new version
- [ ] `RELEASE_NOTES.md` is rewritten for the new version. It is used **as-is** as the GitHub Release body (`body_path: RELEASE_NOTES.md` in the release workflow), so it must describe the version you are about to tag, not the previous one. State only what is on `main` and checked
- [ ] `RELEASE_NOTES.md` links to the installation instructions instead of restating them. The file is rewritten every release, so any steps copied into it are a fresh chance to drift from the README, and a published release body can only be corrected by hand
- [ ] Links in `RELEASE_NOTES.md` that point at repo files are absolute URLs to `main`. GitHub resolves relative links in a release body against the tag (`/blob/v0.6.0/docs/...`), which freezes them at that version, so later fixes to the docs never reach the release page

Open the PR with the label `needs-owner`. The owner reads the notes and removes the label. It merges when `pr-gate` is green.

## 2. Tag

On `main`, equal to `origin/main`, after the release PR has merged and the Checks of that commit are green:

```bash
pnpm release
```

This runs `scripts/release.sh`, which only checks and tags. It takes no argument. It:

1. Aborts if the working tree isn't clean, you're not on `main`, or `main` differs from `origin/main`
2. Reads the version from `package.json` and aborts if that tag already exists
3. Aborts if `CHANGELOG.md` has no entry for that version, or if the title of `RELEASE_NOTES.md` names another version
4. Aborts unless the `pr-gate` check of Checks is green on `HEAD`
5. Creates the annotated tag `vX.Y.Z` and pushes **the tag only**. It never commits and never pushes to `main`

## 3. CI builds, then waits for approval

Pushing a `v*` tag triggers `.github/workflows/release.yml`:

- `verify-tag` refuses the run unless the tag's commit is on `main`, `pr-gate` is green on it, and the tag equals `v` plus the `package.json` version
- `build-installers` builds in parallel: macOS (arm64 + x64), Windows x64, Linux x64, via `electron-builder`. It has no access to any secret. The packages are kept for 30 days as run artifacts
- `verify-artifacts` checks that every package exists (a `.dmg` for arm64 and for x64, the `.exe`, the `.AppImage`, the `.deb`, exactly one `.snap`) before anything waits for approval
- `publish-release` and `publish-snap` run in the GitHub environment `release`, which accepts `v*` tags only and needs the owner's approval. While they wait, the owner can download the exact packages from the run and try them. **One approval covers both**
  - `publish-release` attaches the `.dmg`, `.exe`, `.AppImage` and `.deb` to the GitHub Release with `RELEASE_NOTES.md` as the body
  - `publish-snap` runs `snapcraft upload --release=beta`: the **beta** channel only, never straight to stable. The store credential is a secret of the `release` environment, so no other job can read it

The run stops before publishing. Its artifacts stay for 30 days, so before approving you can download the packages and test the packaged app, with a real USB drive if needed. An approval can wait that long.

There is no manual trigger. If one publish job fails, use "Re-run failed jobs", never "Re-run all jobs": the other publish job is already out, and the re-run may ask for approval again. A fault in the tagged workflow itself cannot be fixed on the same tag: it needs a new version.

The `.snap` is intentionally **not** attached to the GitHub Release — a `.snap` grabbed off GitHub has no store assertion, so `snap install` rejects it without `--dangerous`. Snap distribution goes through the Snap Store only.

## 4. Manual steps after CI

These are not automated on purpose:

- **Promote the snap from `beta` to `stable`**:

  ```bash
  snapcraft release jellytunes <revision> stable
  ```

  This is a deliberate human gate — a snap can build green and still fail at launch or hit AppArmor denials at runtime, and there's no CI runtime smoke test yet (tracked in ORAIN-0582).

- **Update the Snap Store listing by hand** if user-facing copy (title, summary, description) changed. Editing the listing via the web dashboard set `update_metadata_on_release` to `false`, so uploading a new revision no longer updates the store listing from `package.json`. See the "Snap Store Listing" section in `CLAUDE.md` for the full explanation of what lives where.

- **Watch `SNAPCRAFT_STORE_CREDENTIALS`** (a secret of the `release` environment): it's channel-scoped and expires (1 year by default, generated via `snapcraft export-login --channels=beta,candidate,stable -`). If a release goes green but nothing shows up in the Snap Store, this is the first thing to check.

## What CI cannot check

The packaged checks (`packaged-windows.yml`, `packaged-macos.yml`) install the app and sync to a
virtual FAT32 and exFAT disk. A virtual disk is not a USB drive, so they do not cover these. Try
them by hand when that part of the code changes:

- A real USB drive appears in the device list.
- Pulling the drive out during a sync.
- The SmartScreen prompt on the Windows installer and the Gatekeeper prompt on the Mac app.

## Reference

| File                            | Role                                                          |
| ------------------------------- | ------------------------------------------------------------- |
| `scripts/release.sh`            | Checks, then creates and pushes the tag (nothing else)        |
| `.github/workflows/release.yml` | Tag checks, build, then approved GitHub Release and snap beta |
| `CHANGELOG.md`                  | Full technical changelog, hand-maintained                     |
| `RELEASE_NOTES.md`              | User-facing release notes, becomes the GitHub Release body    |
| `CLAUDE.md`                     | Snap Store listing drift explanation                          |
