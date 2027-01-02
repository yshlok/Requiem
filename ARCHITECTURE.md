# Requiem Technical Architecture

This document explains the internal design of **Requiem** so developers and AI agents on any machine can immediately understand how modules interact, where state lives, and how quality/performance guarantees are enforced.

---

## 1. Stack Overview

| Layer | Technology | Role |
|---|---|---|
| **Desktop Shell & Backend** | Rust + Tauri v2 (`src-tauri/src/`) | Frameless native window (`decorations: false`), OS dialogs, Tauri `asset:` protocol (`protocol-asset`), persistent settings, async Tokio subprocess orchestration, PID tracking & instant cancellation. |
| **UI** | React 19 + TypeScript + Vite (`src/`) | Monochrome (`#000000`–`#FFFFFF`) borderless workspace with tonal depth and spring micro-animations. All unused studio feature tabs (`Voice Studio`, `Auto Captions`, `Scene & Beat`, `BG Remover`, `Auto-Cut`, `Converter`, `Clipper`) are disconnected from navigation (`NavRail.tsx` / `App.tsx`) to keep the app lean and minimal (`dist` JS ~97 KB gzipped). |
| **Native & AI Workers** | `engine/` (FFmpeg, `yt-dlp`, `rife-ncnn-vulkan`, Python 3.12 CUDA/DirectML) | Spawned **ephemerally per job** (`CREATE_NO_WINDOW`) and terminated immediately upon job finish or cancellation. Zero resident daemons or background polling loops at idle. |

---

## 2. Rust Backend Modules (`src-tauri/src/`)

- `lib.rs`: Registers Tauri commands (`SETTINGS_STATE`, `pick_directory_cmd`, `pick_media_file_cmd`, `list_videos_in_folder_cmd`, `probe_file_cmd`, `prepare_video_preview_cmd`, `start_*` / `cancel_*` job commands). Emits real-time `jobs:event` updates to the frontend.
- `binaries.rs`: Resolves tool paths cleanly across workspace `engine/` (or executable-relative `engine/`):
  - `flow_exe`: Prioritizes `engine/rife/rife-ncnn-vulkan.exe` (TNTwise 20250112 binary supporting `rife-v4.26`), falling back to `C:\Users\4real\Desktop\Scripts\Requiem-RIFE-Assets\flow.exe`.
  - `rife_model_dirs`: Collects models from both `engine/rife/model/` and `C:\Users\4real\Desktop\Scripts\Requiem-RIFE-Assets\model/`.
  - `text_remove_script`: `engine/worker_text_remove.py`.
  - `enhance_script`: `engine/worker_enhance.py`.
  - `rife_script`: `engine/worker_rife.py`.
- `models.rs` & `settings.rs`:
  - `AppSettings` & `UiPreferences` persisted to `%APPDATA%\Requiem\settings.json` (plus `merge_defaults` forward-compatibility on load) and `history.json` for queue persistence.
  - Separate directories: `video_download_dir`, `audio_download_dir`, `svfi_dir` (`Downloads/Requiem/Interpolation`), `patcher_dir` (`Downloads/Requiem/Patcher`), `encoder_dir` (`Downloads/Requiem/Encoder`), `separation_dir`. Output folders are created lazily only when a job exports into them (never on startup).
  - `SvfiPreferences` defaults: `model = "rife-v4.26"`, `fps_mode = "multiplier"`, `factor = 4`, `encoder = "h264_hw"`, `detail_enhance = false` (untouched original quality by default), `remove_captions = false`, `temporal_tta = true`, `scene_guard = true`.
- `encoder.rs`: Native FFmpeg (`libx264`, preset `medium`) mastering orchestrator aligned with HandBrake: **1080p / 4K** `compute_target_dimensions` aspect-ratio scaling (preserving identical rate/encoding settings across resolutions), fractional **Constant Quality (`RF 0–40`, step `0.25/0.5`, lossless `RF 0`)** or **Average Bitrate (kbps) with 2-Pass (`-pass 1/2`, `-fastfirstpass`) + optional VBV maxrate**, exact source FPS passthrough, `setsar=1`, `High@L5.2`, `keyint=30:min-keyint=15:ref=1:bframes=2:b-pyramid=none:vbv-bufsize=300000:vbv-maxrate=300000`, BT.709 TV + left chroma location, `+faststart`, and 320k/48kHz AAC audio.
- `analyzer.rs` & `engine/worker_analyzer.py`: Persistent single-post tracker (`%APPDATA%\Requiem\analyzer-state.json` + `%APPDATA%\Requiem\analyzer-cache\preview_*.mp4`). Stage 1 fetches engagement stats, shadowban status (`is_nff_or_nr` & feed flags), concurrent `ffprobe`/MP4 signature inspection in ~1–2s; Stage 2 (`--cache-only`) caches a locally playable H.264/AAC MP4 preview asynchronously (using fast H.264 `play` remux or NVENC GPU fallback) so reopening Requiem plays immediately without re-downloading.
- `patcher.rs` & `engine/worker_patcher.py` / `engine/shore_patch_video.py` / `engine/aac_lfe_switch.py`: Standalone TikTok upload-bypass pipeline implementing `No Compression 4K 120fps` (`--remux-only`, encoder SEI/metadata scrub, two-track AAC LFE-tail sample-description switch without modifying media bytes) and `HDR` (BT.709 SDR → 10-bit HEVC HDR10 BT.2020 PQ via 65³ tetrahedral LUT + `Natural`/`Vivid` tone presets + container patch).
- `svfi.rs`: Full standalone Interpolation pipeline behind `SVFI_QUEUE_LOCK` (`2x`–`12x`, `rife-v4.26`, `rife-v4.26-heavy`, `rife-v4.22`, `rife-v4.13`):
  1. **Zero-Disk-Temp Streaming Pipe (`--pipe-config`, primary CUDA path):** For 8-bit videos when Caption Removal is OFF and output isn't PNG Seq, verifies NVENC/encoder compatibility via 1-frame preflight, then streams `FFmpeg decode -> worker_rife.py (GPU 64x40 cut guard + optional OpenProteus area 1x + BF16/FP32-warp CUDA RIFE) -> FFmpeg encode` directly through RAM pipes with zero disk PNGs and zero multi-GB `.rgb` intermediates.
  2. **PNG Sequence Pipeline (Caption Removal / 16-bit / PNG Seq / NCNN Fallback):** Extracts spline lossless PNGs (with fast packet PTS seek for trim >= frame 240 and 1 lookahead frame), optionally runs `worker_text_remove.py`, runs CUDA or clean recursive 2x NCNN passes, and encodes CFR with `in_range=full:out_color_matrix=bt709:out_range=tv`.
- `downloader.rs`: Spawns `yt-dlp.exe` with structured progress parsing, `aria2c`/native tuning, separate `videoDownloadDir` / `audioDownloadDir`, and `ffmpeg` trim/remux.
- `separator.rs`: Invokes `engine/.venv/Scripts/python.exe engine/worker_separate.py` (with `-ar 48000` loudness-normalized export) into `%TEMP%/requiem_stems/<id>` preview staging, plus `save_separated_stem_cmd` for explicit on-demand export of `Vocals` or `Instrumental` into `separationDir`; `binaries.rs` (`get_audio_waveform_cmd`) streams WAV/FFmpeg waveform peaks while `DualStemPlayer.tsx` plays stems over `asset://` without loading full audio into IPC/V8 memory.

---

## 3. Caption & Watermark Removal Pipeline (`engine/worker_text_remove.py`)

Runs only when **Remove Captions & Text** is toggled ON:
1. **Detection Pass (`RapidOCR` CPU ONNX)**:
   - Full-frame `RapidOCR` (`det_limit_side_len=1440`) with recognition confidence filtering (`score >= 0.42`) to catch dynamic subtitles and text overlays without false triggers on anime hair/water/foliage.
   - Contrast-enhanced (`CLAHE`) top/bottom band `RapidOCR` pass for white-on-bright subtitles and crisp corner `UID:` text.
   - High-sensitivity corner `det_only` pass on extreme corner ROIs (`0..24%` width, bottom `15%` / top `14%`), promoted ONLY when spatially persistent across frames (`>= 35%` of clip frames) so subtle static watermarks are caught without affecting moving background objects.
2. **Temporal Stabilization**:
   - Locks persistent corner/static overlays across every frame and bridges single-frame detection dropouts (`frame[i-1] & frame[i+1]`).
   - Early-exits with `0` inpainting overhead if no text/watermarks are found.
3. **Crop-Local CUDA Inpainting (`engine/models/lama/big-lama.pt`)**:
   - Groups connected mask clusters, extracts generous context crops (`>= 80px` padding, aligned to multiples of 8 for LaMa's Fast Fourier Convolution layers), runs `big-lama.pt` on CUDA (`RTX 5060`), and composites back onto the untouched source frame with a 2px feathered mask edge.
   - Pixels outside text bounding boxes remain 100% bit-exact original.

---

## 4. UI Layout & Design System (`src/`)

- Strict monochrome palette in `src/styles/global.css` (`#000000` preview wells, `#050505` void, `#0B0B0B` shell/cards, `#FFFFFF` primary CTA). No border strokes around cards — tonal elevation & crisp spacing only.
- **Tauri Asset Protocol & Proxy Playback**: `tauri.conf.json` enables `assetProtocol` (`scope: ["**"]`) and CSP allows `media-src 'self' asset: http://asset.localhost data: blob:`, enabling instant playback via `VideoPreviewPlayer.tsx` (`convertFileSrc` for native H.264/WebM, or on-demand `%TEMP%/requiem_previews` H.264 proxy for AVI/MKV/ProRes).
