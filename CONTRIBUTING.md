# Contributing to Lumen

Bug reports and ideas are welcome in [Issues](https://github.com/HamzaNa1/lumen/issues).

## Build from source

Install [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28) and put `blood` on your path. The workspace pins this version. The [Blood skill](.agents/skills/blood/SKILL.md) covers the language, compiler and standard library. When upgrading the compiler, refresh `.agents/skills/blood` from the release's `share/skill` directory and include its license.

Use a recent Clang, LLD (including `wasm-ld`), WABT, tar, curl and the development libraries for OpenSSL 3, libcurl, libuv, Argon2 and SQLite. The Linux build fetches pinned VAAPI and NVENC headers and loads drivers only when a GPU is selected. FFmpeg and ffprobe are only needed for test fixtures, independent media checks and benchmarks. The following packages cover Ubuntu 24.04 or later.

```sh
sudo apt-get install build-essential clang lld wabt patchelf curl git ffmpeg \
    libssl-dev libsqlite3-dev libargon2-dev libcurl4-openssl-dev libuv1-dev
```

On Apple Silicon, install the Xcode command line tools and use Homebrew.

```sh
brew install llvm lld wabt openssl@3 argon2 libuv sqlite curl ffmpeg
export PATH="/opt/homebrew/opt/llvm/bin:/opt/homebrew/opt/lld/bin:$PATH"
export CPATH=/opt/homebrew/opt/openssl@3/include:/opt/homebrew/opt/curl/include:/opt/homebrew/include
export LIBRARY_PATH=/opt/homebrew/opt/openssl@3/lib:/opt/homebrew/opt/curl/lib:/opt/homebrew/opt/sqlite/lib:/opt/homebrew/lib
```

Run these commands from the repository root. The first server build downloads and verifies the pinned CivetWeb source.

```sh
blood pkg fetch
mkdir -p out
blood build build.main --dev -o out/lumen-build
out/lumen-build server --dev
out/lumen-server
```

Open [the web app](http://127.0.0.1:3210/web). Each checkout defaults to its own `data/`. To change the port or database, see [.env.example](.env.example). Rebuild the web app with `out/lumen-build web` and refresh the browser. The server serves `apps/web/dist` directly. Set `LUMEN_WEB_ROOT` to serve another build. `LUMEN_WEB_APP=required` makes a missing build a startup error.

The build tool targets baseline CPUs for native binaries so the same package can run on older home servers. Leave `BLOOD_CPU` unset for distributable builds. Blood's own compiler has [separate host requirements](https://github.com/anomalyco/blood/tree/v0.0.28#get-started).

Recompile the build tool after changing `scripts/` or run it directly with `blood run build.main -- <command>`. Use `out/lumen-build --help` for the other targets.

## Desktop

For a graphical Linux build, follow the [Blood UI Linux prerequisites](https://github.com/anomalyco/blood/tree/v0.0.28/pkg/ui#readme). Audio goes to a local PulseAudio or PipeWire Pulse server. For Windows x64, see the [cross-compile job](.github/workflows/windows-build.yml).

```sh
out/lumen-build desktop --dev
out/lumen-desktop
```

Launching `out/lumen-desktop` without `LUMEN_E2E_PROFILE` uses your real desktop profile. Use the native tests (`out/lumen-build test source native ...`) for an isolated profile, server and media library.

## How the clients fit together

Blood compiles the server, Linux service tools and desktop client (`out/lumen-desktop`) to native executables. The shared UI in `packages/app` is written with Blood's `ui` package: on the desktop it renders directly into a native `ui.Window`, and on the web (`apps/web`) it compiles to zero-import WebAssembly via `ui.web` alongside the browser media worker. Generated output belongs in `out/` or `dist/`.

The shared app in `packages/app` uses `packages/client` for playback, synchronization and cache policy. The desktop reads ranges from downloads or the server and feeds `packages/player`, which demultiplexes and decodes the media in Blood. The browser uses `apps/web/src/host.mjs`, its media element, and a host-only, HttpOnly, SameSite=Strict cookie scoped to `/api`. Every cookie-authenticated change, including sign-in and sign-out, must carry the app's CSRF header and an Origin matching the address the app was loaded from.

## Verify a change

```sh
out/lumen-build setup test --with-deps chromium
out/lumen-build test source api --list
out/lumen-build test source api suite/catalog
out/lumen-build test source chromium transcoding
out/lumen-build test source native playback
out/lumen-build test source tooling wire client
out/lumen-build ci quality
```

Select individual scenarios or `suite/<name>`. The runner builds the affected binaries and clients first. Use `--no-build` to reuse current outputs. Browser tests need Node.js 24 and Playwright (`out/lumen-build setup test chromium`). Add `--trace` to capture a Playwright trace. Test artifacts go under `test-results/`.

Replace `source` with `server` or `desktop` to exercise a product against its released counterpart. Fetch the release tags first. Checks against releases that use Bun also need Bun on the path. Their dependencies and builds live in a temporary directory. To check the server against the released Electron desktop on Linux, install MPV and libmpv, then run `xvfb-run -a out/lumen-build test server native downloads playback` with Xvfb and xauth installed.

For measurements use `out/lumen-build bench --help`. The playback benchmarks need the desktop test environment. Set `LUMEN_BENCH_BASELINE` to a second built checkout for paired direct-play runs. The scan benchmark generates its own fixtures and can work from a copy of a SQLite catalog supplied through `LUMEN_BENCH_DATABASE`. Command timings use `/usr/bin/time` on Linux or macOS.

Run `out/lumen-build bench media` to compare probing, artwork, adaptive segments and progressive conversion against FFmpeg. Use `--probes` for fixture comparisons, `--audio` to check the join between independent audio segments, `--fuzz` for malformed headers, artwork and captions, or `--fuzz-decode` to carry mutations through decoding, encoding and remuxing.

Use `out/lumen-build bench media --stages FILE 2 1080` to time decoding and frame preparation separately for the first four seconds. The checksum covers all prepared frames and runs outside the timers. Use the same input and output height when comparing builds.

For progressive output, `first_ms` can measure just the container header. `first_4k_ms` measures when 4 KiB of output are available. Both measure the encoder and muxer. Actual playback also depends on network and client buffering.

After `--compare`, run `out/lumen-build bench media --matched FILE out/media-bench/blood-1080p.ts 2` to compare quality with a similar video payload size. This also accepts the progressive MP4 and WebM conversions. Use a short clip with the same frame count as the output. Check the reported video byte counts because encoders cannot hit every target exactly.

Run `out/lumen-build image <tag>` to verify the server image with a read-only fixture and validate both adaptive tracks. On a Linux GPU host, append `vaapi /dev/dri/renderD128` or `nvenc 0` to select a device. These checks disable software video and use FFmpeg on the host to decode the hardware-generated HLS and progressive MP4.

Run `out/lumen-build bench decoders` to benchmark every native video decoder without starting the desktop or server. Pass one or more names to select a subset. FFmpeg generates moving 3840×2160 clips at 30 FPS on first use and caches them in `out/decoder-fixtures`. H.263 uses 1920×1080 because its dimensions cannot represent 4K.

```sh
out/lumen-build bench decoders hevc
out/lumen-build bench decoders h264 hevc av1 --frames 3 --no-build
out/lumen-build bench decoders --file clip.mkv --viewport 1920x1080 --frames 60
out/lumen-build bench decoders --list --no-build
```

Omit `--no-build` after code changes. Use `--file` for an existing clip up to 256 MiB. Each run skips two warmup frames and times the next ten by default. Dec FPS measures software decoding through frame delivery. RGB FPS also includes color conversion and texture preparation for the requested viewport, in sequence. Use the desktop player to check hardware decoding, presentation, buffering and dropped frames.
