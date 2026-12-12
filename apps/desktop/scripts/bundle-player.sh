#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
native_dir=apps/desktop/resources/native/player
player="$native_dir/lumen-player"
mkdir -p "$native_dir"
case "$(uname -s)" in
  Darwin)
    mkdir -p "$native_dir/lib"
    prefix=$(brew --prefix ffmpeg)
    cp "$prefix"/COPYING.* "$prefix/LICENSE.md" "$native_dir/"
    for tool in ffmpeg ffprobe; do
      cp "$(command -v "$tool")" "$native_dir/$tool"
    done
    dylibbundler -od -b -x "$native_dir/ffmpeg" -x "$native_dir/ffprobe" \
      -d "$native_dir/lib" -p '@loader_path/lib/'
    bun apps/desktop/scripts/prepare-macos-libraries.ts "$native_dir"
    ;;
  Linux)
    mkdir -p "$native_dir/bin" "$native_dir/lib"
    for tool in ffmpeg ffprobe; do
      cp "$(command -v "$tool")" "$native_dir/bin/$tool"
      ldd "$(command -v "$tool")" | awk '/=> \// { print $3 }' | while read -r library; do
        case "$(basename "$library")" in
          libc.so.*|libdl.so.*|libm.so.*|libpthread.so.*|librt.so.*) ;;
          *) cp -L "$library" "$native_dir/lib/" ;;
        esac
      done
      cat > "$native_dir/$tool" <<'WRAPPER'
#!/bin/sh
native_dir=$(dirname "$0")
export LD_LIBRARY_PATH="$native_dir/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$native_dir/bin/$(basename "$0")" "$@"
WRAPPER
      chmod 755 "$native_dir/$tool"
    done
    cp /usr/share/doc/ffmpeg/copyright "$native_dir/ffmpeg-copyright"
    ;;
  MINGW*|MSYS*)
    player="$player.exe"
    prefix=$(dirname "$(dirname "$(command -v ffmpeg.exe)")")
    for license in "$prefix"/LICENSE*; do
      if [[ -f "$license" ]]; then cp "$license" "$native_dir/"; fi
    done
    for tool in ffmpeg ffprobe; do
      cp "$(command -v "$tool.exe")" "$native_dir/$tool.exe"
    done
    ;;
  *) echo "Unsupported platform" >&2; exit 1 ;;
esac
ffmpeg -hide_banner -L > "$native_dir/ffmpeg-license.txt" 2>&1
bun build --compile apps/desktop/src/decoder/worker.ts --outfile "$player"
bun apps/desktop/scripts/verify-native-binaries.ts --write-manifest
bun apps/desktop/scripts/verify-native-binaries.ts
