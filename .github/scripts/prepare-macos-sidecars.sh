#!/usr/bin/env bash
# Build the macOS sidecars as pure arm64 binaries for the Mac this script runs on.
# evermeet.cx/ffmpeg/getrelease/zip is an Intel executable; bundling it makes an
# Apple Silicon app pay the Rosetta tax. yt-dlp_macos is a universal binary.
# This script keeps only the arm64 slice and compiles whisper-cli with the host CPU.
set -euo pipefail

repo_root="${GITHUB_WORKSPACE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
binary_dir="$repo_root/course-ai/src-tauri/binaries"
target="aarch64-apple-darwin"
host="$(rustc -vV | awk '/^host:/ { print $2 }')"
whisper_tag="${WHISPER_CPP_TAG:-v1.9.5}"

if [[ "$(uname -m)" != "arm64" || "$host" != "$target" ]]; then
  echo "This Mac build only produces $target sidecars." >&2
  echo "Got uname=$(uname -m) rustc host=$host" >&2
  exit 1
fi

if ! command -v cmake >/dev/null 2>&1; then
  echo "cmake is required to compile whisper-cli for this Mac" >&2
  exit 1
fi

mkdir -p "$binary_dir"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

assert_pure_arm64() {
  local path="$1"
  local info lipo_info
  info="$(file -b "$path")"
  lipo_info="$(lipo -info "$path")"
  if [[ "$info" == *"universal"* || "$info" == *"x86_64"* || "$lipo_info" == *"Architectures in the fat file"* ]]; then
    echo "refusing non-arm64 binary $path" >&2
    echo "file: $info" >&2
    echo "lipo: $lipo_info" >&2
    exit 1
  fi
  if [[ "$info" != *"arm64"* || "$lipo_info" != *"architecture: arm64" ]]; then
    echo "refusing non-arm64 binary $path" >&2
    echo "file: $info" >&2
    echo "lipo: $lipo_info" >&2
    exit 1
  fi
}

sign_binary() {
  local path="$1"
  chmod 755 "$path"
  xattr -c "$path" 2>/dev/null || true
  codesign --force --sign - "$path"
}

ffmpeg="$binary_dir/ffmpeg-$target"
echo "Downloading static arm64 ffmpeg"
curl -L --fail --retry 3 --retry-delay 2 \
  -o "$work/ffmpeg-darwin-arm64.gz" \
  "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-darwin-arm64.gz"
gunzip -c "$work/ffmpeg-darwin-arm64.gz" > "$ffmpeg"
sign_binary "$ffmpeg"
assert_pure_arm64 "$ffmpeg"

ytdlp="$binary_dir/yt-dlp-$target"
echo "Downloading yt-dlp and keeping only the arm64 slice"
curl -L --fail --retry 3 --retry-delay 2 \
  -o "$work/yt-dlp_macos" \
  "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos"
if lipo -info "$work/yt-dlp_macos" | grep -q "Architectures in the fat file"; then
  lipo "$work/yt-dlp_macos" -thin arm64 -output "$ytdlp"
else
  cp "$work/yt-dlp_macos" "$ytdlp"
fi
sign_binary "$ytdlp"
assert_pure_arm64 "$ytdlp"

whisper="$binary_dir/whisper-cli-$target"
echo "Building whisper-cli $whisper_tag for this CPU ($target, -mcpu=native)"
git clone --depth 1 --branch "$whisper_tag" https://github.com/ggml-org/whisper.cpp.git "$work/whisper.cpp"
cmake -S "$work/whisper.cpp" -B "$work/whisper-build" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_METAL=ON \
  -DGGML_NATIVE=ON \
  -DWHISPER_BUILD_TESTS=OFF \
  -DWHISPER_BUILD_EXAMPLES=ON \
  -DWHISPER_BUILD_SERVER=OFF
cmake --build "$work/whisper-build" --config Release -j "$(sysctl -n hw.ncpu)" --target whisper-cli
built="$(find "$work/whisper-build" -type f -name whisper-cli -perm -111 | head -1)"
if [[ -z "${built}" ]]; then
  echo "whisper-cli build did not produce a binary" >&2
  exit 1
fi
cp "$built" "$whisper"
sign_binary "$whisper"
assert_pure_arm64 "$whisper"

echo "Prepared pure arm64 sidecars for $target:"
file "$ffmpeg" "$ytdlp" "$whisper"
"$ffmpeg" -version | sed -n '1,2p'
"$ytdlp" --version
"$whisper" -h >/dev/null
ls -lh "$ffmpeg" "$ytdlp" "$whisper"
