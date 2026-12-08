#!/usr/bin/env bash
set -euo pipefail
target=$1
source "$(dirname -- "$0")/env.sh"
zig=${ZIG:-}
jobs=$JOBS
case "$target" in
  linux-glibc-x64) triple=x86_64-linux-gnu.2.28; host=x86_64-linux-gnu; arch=x86_64; os=linux;;
  linux-glibc-arm64) triple=aarch64-linux-gnu.2.28; host=aarch64-linux-gnu; arch=aarch64; os=linux;;
  linux-musl-x64) triple=x86_64-linux-musl; host=x86_64-linux-musl; arch=x86_64; os=linux;;
  linux-musl-arm64) triple=aarch64-linux-musl; host=aarch64-linux-musl; arch=aarch64; os=linux;;
  macos-arm64) triple=aarch64-macos.11.0; host=aarch64-apple-darwin; arch=aarch64; os=darwin;;
  android-arm64) triple=aarch64-linux-android${ANDROID_API}; host=aarch64-linux-android; arch=aarch64; os=android;;
  *) exit 2;;
esac
work="$base/$target"
prefix="$work/install"
mkdir -p "$work/bin" "$prefix" "$work/logs" "$work/src"
if [ "$target" = android-arm64 ]; then
  if [ -x "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android${ANDROID_API}-clang" ]; then
    ndk_bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
    printf '#!/bin/sh\nexec "%s/aarch64-linux-android%s-clang" "$@"\n' "$ndk_bin" "$ANDROID_API" > "$work/bin/cc"
    printf '#!/bin/sh\nexec "%s/aarch64-linux-android%s-clang++" "$@"\n' "$ndk_bin" "$ANDROID_API" > "$work/bin/cxx"
    printf '#!/bin/sh\nexec "%s/llvm-ar" "$@"\n' "$ndk_bin" > "$work/bin/ar"
    printf '#!/bin/sh\nexec "%s/llvm-ranlib" "$@"\n' "$ndk_bin" > "$work/bin/ranlib"
    clang_ver=$("$ndk_bin/aarch64-linux-android${ANDROID_API}-clang" --version | head -n 1)
    printf 'Android NDK %s (API %s), %s\n' "$ANDROID_NDK_VERSION" "$ANDROID_API" "$clang_ver" > "$work/compiler-info.txt"
  elif [ -d "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/windows-x86_64/sysroot" ]; then
    ndk_pre="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/windows-x86_64"
    ndk_res=$(echo "$ndk_pre"/lib/clang/* | awk '{print $1}')
    host_clang=$(command -v clang-18 || command -v clang)
    host_clangxx=$(command -v clang++-18 || command -v clang++)
    host_ar=$(command -v llvm-ar-18 || command -v llvm-ar || command -v ar)
    host_ranlib=$(command -v llvm-ranlib-18 || command -v llvm-ranlib || command -v ranlib)
    printf '#!/bin/sh\nexec "%s" --target=aarch64-linux-android%s --sysroot="%s/sysroot" -resource-dir="%s" -rtlib=compiler-rt -unwindlib=libunwind -fuse-ld=lld -Qunused-arguments "$@"\n' \
      "$host_clang" "$ANDROID_API" "$ndk_pre" "$ndk_res" > "$work/bin/cc"
    printf '#!/bin/sh\nexec "%s" --target=aarch64-linux-android%s --sysroot="%s/sysroot" -resource-dir="%s" -stdlib=libc++ -rtlib=compiler-rt -unwindlib=libunwind -fuse-ld=lld -Qunused-arguments "$@"\n' \
      "$host_clangxx" "$ANDROID_API" "$ndk_pre" "$ndk_res" > "$work/bin/cxx"
    printf '#!/bin/sh\nexec "%s" "$@"\n' "$host_ar" > "$work/bin/ar"
    printf '#!/bin/sh\nexec "%s" "$@"\n' "$host_ranlib" > "$work/bin/ranlib"
    clang_ver=$("$host_clang" --version | head -n 1)
    printf 'Android NDK %s (API %s), %s, WSL cross build\n' "$ANDROID_NDK_VERSION" "$ANDROID_API" "$clang_ver" > "$work/compiler-info.txt"
  else
    echo "Unsupported Android NDK layout under $ANDROID_NDK_HOME" >&2
    exit 1
  fi
else
  printf '#!/bin/sh
exec "%s" cc -target %s "$@"
' "$zig" "$triple" > "$work/bin/cc"
  printf '#!/bin/sh
exec "%s" c++ -target %s "$@"
' "$zig" "$triple" > "$work/bin/cxx"
  printf '#!/bin/sh
exec "%s" ar "$@"
' "$zig" > "$work/bin/ar"
  printf '#!/bin/sh
exec "%s" ranlib "$@"
' "$zig" > "$work/bin/ranlib"
  if [ "$target" = macos-arm64 ]; then cp "$cross_here/macos-cc.py" "$work/bin/cc"; fi
fi
chmod +x "$work/bin/"*
export CC="$work/bin/cc" CXX="$work/bin/cxx" AR="$work/bin/ar" RANLIB="$work/bin/ranlib"
export CFLAGS="-O2 -fPIC" CXXFLAGS="-O2 -fPIC" CPPFLAGS="-I$prefix/include" LDFLAGS="-L$prefix/lib"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig" PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
export MACOSX_DEPLOYMENT_TARGET=11.0
export ZERO_AR_DATE=1
extract() {
  local name=$1 archive=$2
  if [ ! -d "$work/src/$name" ]; then
    tar -xf "$downloads/$archive" -C "$work/src"
  fi
}
stage() { printf '%s %s %s\n' "$(date -Is)" "$target" "$1" | tee "$work/status"; }
autolib() {
  local name=$1 archive=$2 marker=$3
  shift 3
  if [ -f "$prefix/lib/$marker" ]; then return; fi
  extract "$name" "$archive"
  stage "$name"
  (cd "$work/src/$name"
   ./configure --host="$host" --build=x86_64-pc-linux-gnu --prefix="$prefix" --disable-shared --enable-static "$@"
   make -j"$jobs"
   make install) > "$work/logs/$name.log" 2>&1
}
if [ ! -f "$prefix/lib/libz.a" ]; then
  extract zlib-1.3.1 zlib-1.3.1.tar.gz
  stage zlib
  (cd "$work/src/zlib-1.3.1"; CHOST="$host" ./configure --static --prefix="$prefix"; make -j"$jobs" AR="$AR" ARFLAGS=rc; make install AR="$AR" ARFLAGS=rc) > "$work/logs/zlib.log" 2>&1
fi
autolib lame-3.100 lame-3.100.tar.gz libmp3lame.a --disable-frontend --disable-decoder --disable-asm
autolib opencore-amr-0.1.6 opencore-amr-0.1.6.tar.gz libopencore-amrwb.a --disable-examples
autolib speex-1.2.1 speex-1.2.1.tar.gz libspeex.a --disable-binaries --disable-examples --disable-oggtest
autolib libogg-1.3.5 libogg-1.3.5.tar.xz libogg.a
autolib libvorbis-1.3.7 libvorbis-1.3.7.tar.xz libvorbisenc.a --disable-examples --disable-oggtest
if [ ! -f "$prefix/lib/libdav1d.a" ]; then
  extract dav1d-1.5.5 dav1d-1.5.5.tar.xz
  stage dav1d
  cat > "$work/meson-cross.ini" <<EOF
[binaries]
c = '$work/bin/cc'
ar = '$work/bin/ar'
ranlib = '$work/bin/ranlib'
pkg-config = 'pkg-config'

[built-in options]
c_args = ['-O2', '-fPIC']

[host_machine]
system = '$os'
cpu_family = '$arch'
cpu = '$arch'
endian = 'little'
EOF
  (rm -rf "$work/dav1d-build"
   env -u CC -u CXX -u AR -u RANLIB -u CFLAGS -u CXXFLAGS -u CPPFLAGS -u LDFLAGS \
     meson setup "$work/dav1d-build" "$work/src/dav1d-1.5.5" \
       --cross-file "$work/meson-cross.ini" \
       --prefix="$prefix" --libdir=lib \
       --default-library=static --buildtype=release \
       -Denable_asm=false -Denable_tools=false -Denable_tests=false -Denable_examples=false -Denable_docs=false
   ninja -C "$work/dav1d-build" -j"$jobs"
   ninja -C "$work/dav1d-build" install) > "$work/logs/dav1d.log" 2>&1
fi
stage dependencies-ready
