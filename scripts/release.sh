#!/usr/bin/env bash
set -euo pipefail

# Usage: ./scripts/release.sh
#
# Creates and pushes the tag of the version that is already on main. It never
# commits and never pushes to main: the version bump, CHANGELOG and
# RELEASE_NOTES.md go in a release PR first (see RELEASE.md).
#
# Pushing the tag starts .github/workflows/release.yml, which builds the
# installers and then waits for the owner's approval before it publishes.

if [[ $# -ne 0 ]]; then
  echo "Usage: pnpm release   (no arguments: the version comes from package.json on main)"
  exit 1
fi

# Ensure working tree is clean
if [[ -n "$(git status --porcelain)" ]]; then
  echo "Error: working tree is not clean. Commit or stash changes first."
  exit 1
fi

# Ensure we're on main, equal to origin/main
BRANCH="$(git branch --show-current)"
if [[ "$BRANCH" != "main" ]]; then
  echo "Error: releases are tagged from the main branch (currently on '$BRANCH')."
  exit 1
fi
git fetch --quiet origin main
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
  echo "Error: local main is not equal to origin/main. Update it first (git pull --ff-only)."
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
TAG="v$VERSION"
echo "Version on main: $VERSION (tag $TAG)"

if git rev-parse --quiet --verify "refs/tags/$TAG" > /dev/null \
  || [[ -n "$(git ls-remote --tags origin "refs/tags/$TAG")" ]]; then
  echo "Error: tag $TAG already exists. Merge a release PR that raises the version first."
  exit 1
fi

if ! grep -q "^## \[\?v\?${VERSION//./\\.}\]\?" CHANGELOG.md; then
  echo "Error: CHANGELOG.md has no entry for $VERSION."
  exit 1
fi

# RELEASE_NOTES.md is the public release body. If its title names a version, it
# must be this one.
NOTES_VERSION="$(sed -n '1s/^## JellyTunes \([0-9][0-9.]*\).*/\1/p' RELEASE_NOTES.md)"
if [[ -n "$NOTES_VERSION" && "$NOTES_VERSION" != "$VERSION" ]]; then
  echo "Error: RELEASE_NOTES.md is for $NOTES_VERSION, not $VERSION."
  exit 1
fi

# The Checks of this exact commit must be green.
CONCLUSION="$(gh api "repos/orainlabs/jellytunes/commits/$(git rev-parse HEAD)/check-runs?per_page=100" \
  --jq '[.check_runs[] | select(.name == "pr-gate" and .app.slug == "github-actions")] | sort_by(.started_at) | last | .conclusion // "none"')"
if [[ "$CONCLUSION" != "success" ]]; then
  echo "Error: the pr-gate check is not green on this commit ($CONCLUSION). Wait for it."
  exit 1
fi

git tag -a "$TAG" -m "Release $TAG"
git push origin "$TAG"

echo ""
echo "Tag $TAG pushed. GitHub Actions builds the installers, then waits for approval in the 'release' environment."
echo "https://github.com/orainlabs/jellytunes/actions"
