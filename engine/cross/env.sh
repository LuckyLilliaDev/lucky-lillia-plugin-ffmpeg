#!/usr/bin/env bash
# Shared environment for the tested Zig 0.14.1 Linux-host cross recipes.
set -euo pipefail
cross_here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$cross_here/.." && pwd)
base=${FFMPEG_CROSS_WORK:-$repo/output/ffmpeg-cross-build}
downloads=${FFMPEG_DOWNLOADS:-$repo/output/ffmpeg-downloads}
export ZIG=${ZIG:-zig}
export JOBS=${JOBS:-6}
export ANDROID_API=${ANDROID_API:-28}
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || { echo 'Run these cross recipes on Linux x64 (WSL is supported)' >&2; exit 1; }
if [[ "${target:-}" == android-arm64 ]]; then
  ANDROID_NDK_HOME=${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-${ANDROID_NDK_LATEST_HOME:-}}}
  if [[ -z "$ANDROID_NDK_HOME" && -d /mnt/d/ProEnv/Android/SDK/ndk/28.2.13676358 ]]; then
    ANDROID_NDK_HOME=/mnt/d/ProEnv/Android/SDK/ndk/28.2.13676358
  fi
  [[ -n "$ANDROID_NDK_HOME" && -d "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" ]] || { echo 'ANDROID_NDK_HOME (Android NDK r28+) is required for android-arm64' >&2; exit 1; }
  ANDROID_NDK_VERSION=$(awk -F' = ' '$1 == "Pkg.Revision" { print $2 }' "$ANDROID_NDK_HOME/source.properties" 2>/dev/null | tr -d '\r' || basename "$ANDROID_NDK_HOME")
  export ANDROID_NDK_HOME ANDROID_NDK_VERSION
  if [[ -x "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-nm" ]]; then
    LLVM_NM=${LLVM_NM:-"$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-nm"}
    LLVM_OBJDUMP=${LLVM_OBJDUMP:-"$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-objdump"}
  else
    LLVM_NM=${LLVM_NM:-$(command -v llvm-nm || command -v llvm-nm-18)}
    LLVM_OBJDUMP=${LLVM_OBJDUMP:-$(command -v llvm-objdump || command -v llvm-objdump-18)}
  fi
else
  if [[ -n "${target:-}" ]]; then
    ZIG=$(command -v "$ZIG")
    [[ "$("$ZIG" version)" == 0.14.1 ]] || { echo 'Zig 0.14.1 is required' >&2; exit 1; }
    export ZIG
  fi
  LLVM_NM=${LLVM_NM:-$(command -v llvm-nm || command -v llvm-nm-18)}
  LLVM_OBJDUMP=${LLVM_OBJDUMP:-$(command -v llvm-objdump || command -v llvm-objdump-18)}
fi
export LLVM_NM LLVM_OBJDUMP
mkdir -p "$base" "$downloads"
base=$(cd "$base" && pwd); downloads=$(cd "$downloads" && pwd)
custom_sha=$(node -p 'require(process.argv[1]).sourceTreeSha256' "$repo/ffmpeg-source.json")
source_tree=$base/ffmpeg-${custom_sha:0:16}
[[ "$base$downloads" != *' '* ]] || { echo 'Build paths cannot contain spaces' >&2; exit 1; }
download_source() {
  local name=$1 expected url archive
  expected=$(awk -v name="$name" '$1 == name {print $3}' "$repo/sources.tsv")
  url=$(awk -v name="$name" '$1 == name {print $4}' "$repo/sources.tsv")
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo "Missing source pin: $name" >&2; exit 1; }
  archive="$downloads/${url##*/}"
  if [[ ! -f "$archive" ]] || [[ "$(sha256sum "$archive" | cut -d' ' -f1)" != "$expected" ]]; then
    curl --fail --location --retry 3 "$url" -o "$archive.$$.part"
    [[ "$(sha256sum "$archive.$$.part" | cut -d' ' -f1)" == "$expected" ]] || { echo "Source hash mismatch: $name" >&2; exit 1; }
    mv "$archive.$$.part" "$archive"
  fi
}
