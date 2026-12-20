#!/usr/bin/env bash
# Provisions a throwaway Jellyfin over HTTP and freezes the result into a
# local image, so `docker compose up -d` is a seconds-long cold start.
# Re-run this after bumping JELLYFIN_IMAGE or changing the fixtures.
#
# Usage:
#   rebuild.sh           # default: 12.4 (the main target)
#   rebuild.sh 12.4      # 12.4.20261026-211555     → jellytunes-e2e:1-12.4
#   rebuild.sh 10.11.11  # 10.11.11.20260606-153911 → jellytunes-e2e:1-10.11.11
set -euo pipefail

VERSION="${1:-12.4}"
case "$VERSION" in
  # Immutable timestamped tags: a moving tag would silently change the audited target.
  12.4)     JELLYFIN_IMAGE="jellyfin/jellyfin:12.4.20261026-211555" ;;
  10.11.11) JELLYFIN_IMAGE="jellyfin/jellyfin:10.11.11.20260606-153911" ;;
  *) echo "Unknown version '$VERSION'. Expected: 12.4 | 10.11.11" >&2; exit 2 ;;
esac

BUILD_NAME="jellytunes-e2e-build-$VERSION"
TARGET_IMAGE="jellytunes-e2e:1-$VERSION"
COMPOSE_FILE="docker-compose.${VERSION}.yml"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DOCKER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MUSIC="$ROOT/tests/e2e/fixtures/music"

export JELLYFIN_VERSION="$VERSION"
# The throwaway container always listens on 8096 internally, but the compose
# file maps a different host port for 12.4 (8097). Provision against the
# internal port (8096) so the API client inside the container is reachable,
# but rewrite the host:port written into .server.<v>.json to the one the
# compose file will expose — otherwise the test runner hits the wrong port.
# The throwaway listens on 8096 internally for every version.
export JELLYFIN_URL="http://127.0.0.1:8096"

echo "==> Building $TARGET_IMAGE from $JELLYFIN_IMAGE"
echo "==> Generating fixtures"
node "$ROOT/tests/e2e/fixtures/generate.mjs"

echo "==> Starting throwaway $JELLYFIN_IMAGE"
docker rm -f "$BUILD_NAME" >/dev/null 2>&1 || true
docker run -d --name "$BUILD_NAME" \
  -p 8096:8096 \
  -v "$MUSIC:/media/music:ro" \
  "$JELLYFIN_IMAGE" >/dev/null

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    # Show what the throwaway server saw before it is removed: without this a
    # failed provisioning (for example in CI) leaves nothing to diagnose.
    echo "==> Provisioning failed (exit $status). Throwaway container state:" >&2
    docker logs --tail 150 "$BUILD_NAME" >&2 2>&1 || true
    echo "==> /media/music as seen from inside the container:" >&2
    docker exec "$BUILD_NAME" ls -laR /media/music >&2 2>&1 | head -40 || true
  fi
  docker rm -f "$BUILD_NAME" >/dev/null 2>&1 || true
  rm -rf "$DOCKER_DIR/provisioned-config" "$DOCKER_DIR/provisioned-cache"
}
trap cleanup EXIT

echo "==> Provisioning over HTTP"
node "$ROOT/tests/e2e/docker/provision.mjs"

echo "==> Extracting provisioned state"
# RUNTIME ASSUMPTION: the throwaway must be stopped so SQLite checkpoints its WAL before
# the config/cache tree is copied; a live-container snapshot bakes an inconsistent DB that
# crashes Jellyfin 12's migration service on boot (exit 139, InvalidOperationException in
# JellyfinMigrationService). Stop unconditionally for every version.
docker stop "$BUILD_NAME" >/dev/null 2>&1
docker cp "$BUILD_NAME:/config" "$DOCKER_DIR/provisioned-config"
docker cp "$BUILD_NAME:/cache" "$DOCKER_DIR/provisioned-cache"

if [ "${VERSION%%.*}" = "12" ]; then
  echo "==> Hardening Jellyfin 12: disabling legacy auth (X-Emby-Token) so the e2e suite"
  echo "    exercises the modern Authorization: MediaBrowser ... header path."
  # Jellyfin 12 stores its config under /config/config/system.xml inside the
  # container; older lines use /config/system.xml at the top of the volume.
  # The flow copies the entire /config out, so look in both places.
  for CANDIDATE in "$DOCKER_DIR/provisioned-config/config/system.xml" "$DOCKER_DIR/provisioned-config/system.xml"; do
    if [ -f "$CANDIDATE" ]; then
      SYS_XML="$CANDIDATE"
      break
    fi
  done
  if [ -z "${SYS_XML:-}" ]; then
    echo "ERROR: system.xml not found under $DOCKER_DIR/provisioned-config/ after provisioning." >&2
    exit 3
  fi
  # Inject <EnableLegacyAuthorization>false</EnableLegacyAuthorization> at
  # the end of <ServerConfiguration>. If the file doesn't have a closing
  # </ServerConfiguration>, we append the flag without nesting — Jellyfin's
  # XML parser tolerates top-level <EnableLegacyAuthorization> and writes
  # it back into the correct section on next save.
  if grep -q "<EnableLegacyAuthorization" "$SYS_XML"; then
    # `-i.bak` is the one form both GNU sed (Linux CI) and BSD sed (macOS) accept.
    sed -i.bak 's|<EnableLegacyAuthorization>[^<]*</EnableLegacyAuthorization>|<EnableLegacyAuthorization>false</EnableLegacyAuthorization>|' "$SYS_XML" && rm -f "$SYS_XML.bak"
  else
    # Inject just before </ServerConfiguration> so the file stays well-formed.
    # If the closing tag is missing for some reason, append at end-of-file.
    if grep -q "</ServerConfiguration>" "$SYS_XML"; then
      sed -i.bak 's|</ServerConfiguration>|<EnableLegacyAuthorization>false</EnableLegacyAuthorization></ServerConfiguration>|' "$SYS_XML" && rm -f "$SYS_XML.bak"
    else
      printf '\n<EnableLegacyAuthorization>false</EnableLegacyAuthorization>\n' >> "$SYS_XML"
    fi
  fi
fi

echo "==> Building final image with provisioned state"
docker build --build-arg JELLYFIN_IMAGE="$JELLYFIN_IMAGE" -t "$TARGET_IMAGE" "$DOCKER_DIR" >/dev/null

echo "==> Done."
echo "    Start it with:"
echo "      docker compose -f tests/e2e/$COMPOSE_FILE up -d"
echo "    Or run the suite (boots both versions automatically):"
echo "      pnpm test:e2e"
