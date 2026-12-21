#!/bin/bash
# Builds the AirSpin firmware image with rpi-image-gen.
#
# Usage: image/build.sh [version]
#
# Needs a Debian trixie or Ubuntu 24.04 arm64 host with sudo (rpi-image-gen
# installs its own host dependencies). Writes image/work/airspin-<version>.img.xz.
set -euo pipefail

# Pinned so builds are repeatable. Bump deliberately.
rpi_image_gen_commit=42aff1e6fc044f80e07d2666e162bbf9170bf5b2

image_directory=$(cd "$(dirname "$0")" && pwd)
repository_root=$(dirname "$image_directory")
work_directory=${AIRSPIN_WORK_DIRECTORY:-$image_directory/work}

version=${1:-$(git -C "$repository_root" describe --tags --always --dirty 2>/dev/null || echo dev)}
version=${version#v}

if [ "$(uname -m)" != aarch64 ]; then
  echo "This build runs the image's own arm64 binaries natively; use an arm64 host." >&2
  exit 1
fi

mkdir -p "$work_directory" "$work_directory/build"
tool_directory=$work_directory/rpi-image-gen
if [ ! -d "$tool_directory/.git" ]; then
  git clone https://github.com/raspberrypi/rpi-image-gen.git "$tool_directory"
fi
git -C "$tool_directory" fetch --quiet origin "$rpi_image_gen_commit" || true
git -C "$tool_directory" checkout --quiet "$rpi_image_gen_commit"

if [ -z "${AIRSPIN_SKIP_DEPENDENCIES:-}" ]; then
  sudo "$tool_directory/install_deps.sh"
fi

"$tool_directory/rpi-image-gen" build \
  -S "$image_directory" \
  -c airspin.yaml \
  -B "$work_directory/build" \
  -- \
  "IGconf_image_name=airspin-$version" \
  "IGconf_airspin_version=$version" \
  "IGconf_airspin_source=$repository_root"

raw_image=$(find "$work_directory"/build/image-* -maxdepth 1 -name "airspin-$version.img" -print -quit 2>/dev/null || true)
if [ -z "$raw_image" ]; then
  echo "rpi-image-gen finished but airspin-$version.img was not found under $work_directory/build" >&2
  exit 1
fi

xz --threads=0 --force --keep --stdout "$raw_image" > "$work_directory/airspin-$version.img.xz"
ls -lh "$raw_image" "$work_directory/airspin-$version.img.xz"
echo "$work_directory/airspin-$version.img.xz"
