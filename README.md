<div align="center">

![SoundShell — Bit-Exact Offline Audio Extractor](./assets/soundshell_poster.png)

# SoundShell · 音壳

**Bit-exact offline `MP4 / MOV / fMP4 → .m4a` lossless audio track extractor — Native Android App (`1.65 MB`, zero `INTERNET` permission) + Zero-Dependency Offline Web PWA.**

把手机里已保存视频的原声音轨**零重编码无损「剥壳」**，带上中文歌名与专辑封面自动存进 `Music/SoundShell/`，在网易云音乐、QQ 音乐或自带播放器里直接当歌听。

[![Live Web App](https://img.shields.io/badge/Live_Web_App-Try_Online_%E2%86%97-3ec6ff?style=flat-square)](https://gmy977.github.io/SoundShell/)
[![Download Android APK](https://img.shields.io/badge/Android_APK-v1.0.0_(1.65_MB)-ffd23f?style=flat-square)](https://github.com/gmy977/SoundShell/releases/latest)
[![Zero Internet Permission](https://img.shields.io/badge/INTERNET_Permission-NONE-4ce8b5?style=flat-square)](#privacy--compliance-boundaries)
[![License: MIT](https://img.shields.io/badge/License-MIT-8ba4ff?style=flat-square)](./LICENSE)

</div>

---

## Two Editions, One Zero-Reencode Engine

| Edition | Highlights | Size / Runtime | Get It |
| :--- | :--- | :--- | :--- |
| **Android Native App (`android/`)** | Pure Kotlin (`MediaExtractor` + `MediaMuxer` + custom `Mp4TagInjector`), **zero `INTERNET` permission**, batch multi-select, 1-tap `-2s` tail trim, cover frame slider, **Share → SoundShell** from gallery, auto-saves to `Music/SoundShell/` via `MediaStore`. Real-phone verified. | **`1.65 MB`** R8-shrunk Release APK · Android 8–15 | [Download APK in Releases ↗](https://github.com/gmy977/SoundShell/releases/latest) |
| **Offline Web PWA (repo root)** | Hand-written zero-dependency ISO BMFF demuxer/remuxer (no 30 MB `ffmpeg.wasm` download), supports regular MP4 & fragmented `fMP4`, Opus/WebM automatic 16-bit PCM `.wav` fallback, WebCrypto SHA-256 payload verification, acoustic loudness/spectrum check, bundled 82 KB demo chord. | Pure Vanilla JS · Runs 100% locally in browser | [Launch Web App ↗](https://gmy977.github.io/SoundShell/) |

---

## Empirical Bit-Exact Verification

Both the pure-JS remuxer (`mp4_remux.js`) and Kotlin tag injector (`Mp4TagInjector.kt`) are verified against real `ffmpeg` / `ffprobe` packet hashes:

| Check | Method | Result |
| :--- | :--- | :--- |
| Lossless AAC copy (standard MP4, trailing `moov`, fragmented `fMP4`) | `ffmpeg -vn -c:a copy -f framemd5` | **100% per-packet MD5 match** (0 re-encoding loss) |
| UTF-8 Chinese title / artist / album + JPEG cover (`covr`) | `ffprobe -show_format -show_streams` | Recognized cleanly with `attached_pic` cover stream |
| Lossless head / tail trim (including `-2s` tail cut) | Packet subset check + full decode | Retained packets are exact contiguous subset of original stream |
| Android permission audit | `aapt2 dump permissions` | **Zero `INTERNET` permission**; Android 10–15 uses scoped `MediaStore` |
| Automated test suite | `node --test mp4_remux.test.js` | **6/6 PASS** |

---

## Quick Start & Tests

### 1. Run the Offline Web App Locally
Simply open `index.html` in a modern browser (or visit **[gmy977.github.io/SoundShell](https://gmy977.github.io/SoundShell/)**). Click **「用示例试试」** to test instantly with the bundled `demo_chord.mp4`.

### 2. Run the Automated Test Suite (Web Remuxer)
Requires Node.js 20+ and local `ffmpeg` / `ffprobe`:

```bash
node --test mp4_remux.test.js
```

### 3. Build the Native Android App (`android/`)
Requires JDK 17 and Android SDK (compileSdk 35):

```bash
cd android
gradle testDebugUnitTest assembleDebug
```

To build a release-signed APK locally, provide an external `keystore.properties` (never committed to Git) via `SOUNDSHELL_KEYSTORE_PROPS=/path/to/keystore.properties` or `android/keystore.properties` with `storeFile`, `storePassword`, `keyAlias`, and `keyPassword`.

---

## Privacy & Compliance Boundaries

- **Local Files Only**: SoundShell processes only legal media files already stored on your device (creator-permitted downloads, personal recordings, licensed clips). It **never** fetches platform URLs, parses private APIs, bypasses DRM/rate limits, or uploads data.
- **Physical Reality of Audio**: Lossless remuxing guarantees **zero additional generational loss** compared with the source video. If the source video itself was low-bitrate or screen-recorded, details already lost before saving cannot be invented back.
- **Transparency**: Problem framing, specification, real-device verification, and edge-case review by Mingyue Gao; implementation accelerated with AI coding assistants.

---

## License

[MIT](./LICENSE) © 2026 Mingyue Gao ([@gmy977](https://github.com/gmy977))
