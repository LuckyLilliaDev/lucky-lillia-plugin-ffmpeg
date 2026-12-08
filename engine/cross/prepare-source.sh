#!/usr/bin/env bash
set -eu
target=${1:-}
source "$(dirname -- "$0")/env.sh"
node "$repo/prepare-source.mjs" "$source_tree"
chmod +x "$source_tree/configure" "$source_tree/ffbuild/"*.sh
printf 'Verified submodule source ready: %s\n' "$source_tree"
