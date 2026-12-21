#!/usr/bin/env bash
# Creates a disk image, formats it and mounts it under /Volumes. GitHub runners only.
# `hdiutil create` formats only the new image file, never an existing disk.
set -euo pipefail

case "${1:-}" in
  fat32) filesystem='MS-DOS FAT32' ;;
  exfat) filesystem='ExFAT' ;;
  *)
    echo 'Usage: virtual-disk.sh fat32|exfat' >&2
    exit 2
    ;;
esac
if [ "${GITHUB_ACTIONS:-}" != 'true' ] || [ -z "${RUNNER_TEMP:-}" ]; then
  echo 'Refusing to create a disk outside a GitHub Actions runner.' >&2
  exit 1
fi

name="JT$(echo "$1" | tr '[:lower:]' '[:upper:]')"
mount="/Volumes/$name"
if [ -e "$mount" ]; then
  echo "Refusing to reuse $mount: it already exists." >&2
  exit 1
fi

image="$RUNNER_TEMP/jt-$1.dmg"
hdiutil create -size 512m -fs "$filesystem" -volname "$name" "$image"
hdiutil attach "$image" -nobrowse
diskutil info "$mount" | grep -E 'File System Personality|Volume Total Space|Disk Size'
