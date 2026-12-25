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
- `encoder.rs`: Native FFmpeg (`libx264`) social mastering orchestrator mirroring HandBrake `XW - TT` (`1080p`, RF 12) & `XW - IG` (`4K`, RF 19) presets with `compute_target_dimensions` aspect-ratio scaling (`2160x3840 -> 1080x1920`, `3840x2160 -> 1920x1080`, `1440x1440 -> 1080x1080`), CRF or Target Bitrate (Mbps) rate control, exact source FPS passthrough, `keyint=30:min-keyint=15:ref=1:bframes=2:b-pyramid=none`, BT.709 color tags, `+faststart`, and 320k/48kHz AAC audio.
- `analyzer.rs` & `engine/worker_analyzer.py`: Persistent single-post tracker (`%APPDATA%\Requiem\analyzer-state.json` + `%APPDATA%\Requiem\analyzer-cache\preview_*.mp4`). Full analysis caches an H.264/AAC MP4 preview locally, probes CDN streams with `ffprobe`, scans MP4 `moov/udta` metadata for Shore/custom encoder watermarks, and evaluates TikWM `is_nff_or_nr` / TikTok visibility flags for shadowban detection; `--stats-only` refreshes engagement & shadowban telemetry cleanly without re-downloading the video.
- `patcher.rs` & `engine/worker_patcher.py` / `engine/shore_patch_video.py`: Standalone TikTok upload-bypass pipeline implementing `No Compression 4K 120fps` (`--remux-only`, encoder SEI scrub, AAC side-stereo `ID_PCE` tail patch) and `HDR` (BT.709 SDR → 10-bit HEVC HDR10 BT.2020 PQ via 65³ tetrahedral LUT + `Natural`/`Vivid` tone presets + container patch).
- `svfi.rs`: Full standalone Interpolation pipeline behind `SVFI_QUEUE_LOCK` (`2x`–`12x`, `rife-v4.26`, `rife-v4.26-heavy`, `rife-v4.22`, `rife-v4.13`):
  1. **Probe & FPS Normalization**: `probe_media_file` detects exact NTSC cadence (`N * 1000 / 1001` for `24/30/48/60/90/120/240`) and preserves exact rational output frame rates.
  2. **Frame Extraction (`ffmpeg.exe`)**:
     - Crisp lossless PNG extraction with spline chroma upsampling (`-sws_flags spline+accurate_rnd+full_chroma_int`, `format=pix_fmts=rgb24|rgb48be`, `-c:v png -fps_mode passthrough -compression_level 0`) — never pre-blurs source frames.
     - When `trim_enabled && first_frame >= 240` on seekable containers, uses fast `-c:v copy -f framehash -hash crc32 pipe:1` packet PTS calculation (`relSec`) so decoding starts right before the trim window.
     - Extracts `1` lookahead frame past trim end when trimming so the clip has **zero dead duplicate tail frames**.
  3. **Optional Pre-RIFE Caption Removal** (`req.remove_captions`):
     - If `req.remove_captions` is ON: invokes `python -u engine/worker_text_remove.py --input-dir <active_raw_dir>`, mapping `[PROGRESS]` output to `8%–15%`.
  4. **16-bit / Cut / Dedup Mapping & Unified CUDA RIFE + OpenProteus (`worker_rife.py`)**:
     - Pipes downscaled `64x40` `rgb24` frames to measure per-frame MAD, changed pixel ratio (`|dR|+|dG|+|dB| > 75`), and 64-bin L1 histogram distance to detect hard scene cuts (`cut_guard`) and duplicate runs (`dedup_enabled` for `Anime Dedup`).
     - Primary path (`rife-v4.26`, `rife-v4.22`, `rife-v4.18`, `rife-v4.6`): invokes `python -u engine/worker_rife.py` on PyTorch CUDA (`FP16`) with exact floating-point `timestep = step / factor` (`0` NCNN `-n` drift, `0` frozen tail duplicates), in-VRAM `OpenProteus Compact` neural detail restoration when `detail_enhance` is ON, `--tta` symmetric flow when `temporal_tta` is ON, scene-cut hold, and direct `rgb24` raw stream output (`final_seq.rgb`) for fast FFmpeg encoding.
     - Fallback path (`rife-v4.13` / offline): recursive clean `2x` `rife-ncnn-vulkan.exe` passes (dropping the 1 duplicate tail clone per pass) with exact source anchor restoration.
  5. **After Effects-Safe CFR Final Encoding (`ffmpeg.exe`)**:
     - Uses `-sws_flags spline+accurate_rnd+full_chroma_int`, `-r <fps_rational> -fps_mode cfr`, full BT.709 color tags (`-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv`), `-af apad -t <exact_video_dur>` audio sync, and `safe_fps_cap = true` default (480fps max for smooth AE Time Remapping).
     - **`h264_hw`** (`H.264` `.mp4` default): `h264_nvenc` (`-profile:v high -pix_fmt yuv420p -preset p7 -tune hq -rc constqp -qp 4 -bf 0 -g 48 -movflags +faststart`) -> `libx264` `-crf 6` (visually lossless with instant random-frame Time Remap seeking in AE).
     - **`hevc_hw`** (`HEVC` `.mp4`): `hevc_nvenc` (`-rc constqp -qp 4`) -> `hevc_amf` -> `hevc_qsv` -> `libx265`.
     - **`avi_lossless`** (`AVI Lossless` `.avi`): `utvideo -pix_fmt rgb24` (fallback `ffv1`) + `pcm_s16le`.
     - **`prores_422_hq`** (`ProRes 422` `.mov`): `prores_ks -profile:v 3 -pix_fmt yuv422p10le -colorspace bt709` + `pcm_s16le`.
     - **`mov`** (`MOV` `.mov`): High-profile `h264_nvenc` (`constqp 4` -> `libx264` `-crf 6`) + `pcm_s16le` + `+faststart`.
     - **`png_seq`** (`PNG Seq`): `%08d.png` directory (`rgb24` / `rgb48be`).
     - File naming convention: `<sanitizedClipName>-<factor>x-SVFI-<targetFps>fps.<ext>` with ` (2)`, ` (3)` auto-suffix on collision.
- `downloader.rs`: Spawns `yt-dlp.exe` with structured progress parsing, `aria2c`/native tuning, separate `videoDownloadDir` / `audioDownloadDir`, and `ffmpeg` trim/remux.
- `separator.rs`: Invokes `engine/.venv/Scripts/python.exe engine/worker_separate.py` for stem separation and emits peak waveforms / stem paths.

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
