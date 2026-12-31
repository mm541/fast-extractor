# Third-Party Notices

## FFmpeg 8.1 (LGPL v2.1 or later)

The `ffmpeg-wasm-demuxer` package statically links and distributes compiled portions of **FFmpeg 8.1** (`libavformat`, `libavcodec`, and `libavutil`) inside `ffmpeg-wasm-demuxer/pkg/ffmpeg_demuxer.js`.

- **License:** GNU Lesser General Public License v2.1 or later (`LGPL-2.1-or-later`).
  The build configuration disables all GPL, version 3, and nonfree components (`--disable-gpl` / `!CONFIG_GPL=yes`, `!CONFIG_NONFREE=yes`, `!CONFIG_VERSION3=yes`, `!CONFIG_GPLV3=yes`).
- **Upstream Source Code:** https://ffmpeg.org/releases/ffmpeg-8.1.tar.xz
- **License Text:** https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html

### Relinking / Rebuilding with a Modified FFmpeg

You can replace or modify the linked FFmpeg static libraries and rebuild `ffmpeg_demuxer.js` using Emscripten:

1. Activate the Emscripten SDK (`emsdk_env.sh`).
2. Run `ffmpeg-wasm-demuxer/build_ffmpeg.sh` to compile `libavformat.a`, `libavcodec.a`, and `libavutil.a` from your FFmpeg source tree into `ffmpeg-wasm-demuxer/lib/`.
3. Run `ffmpeg-wasm-demuxer/build_wasm.sh` to relink `ffmpeg-wasm-demuxer/src/demuxer.c` against the updated static libraries and produce `ffmpeg-wasm-demuxer/pkg/ffmpeg_demuxer.js`.
