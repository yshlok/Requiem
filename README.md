# Requiem

**Requiem** is a minimalist monochrome desktop media suite built for short-form and anime/AMV video editors on Windows using **Tauri v2 (Rust)** + **React / TypeScript** + ephemeral **Python CUDA / Vulkan / FFmpeg** workers.

Designed for zero idle resource usage (~27–28 MB RAM at rest), no flashy accents, and lossless-grade editing workflows.

---

## Active Studio Modules

1. **Downloader** (`src/views/DownloaderView.tsx`, `src-tauri/src/downloader.rs`)
   - Downloads videos and audio via `yt-dlp` + `ffmpeg` across YouTube, TikTok, Instagram, X, Reddit, Twitch, etc.
   - Maintains separate persistent output folders for Video (`videoDownloadDir`) and Audio (`audioDownloadDir`).
   - Built-in clip trimming, quality presets, container/codec selection (`MP4`, `MOV`, `MKV`, `WEBM`, `WAV`, `FLAC`, `M4A`, `MP3`), watermark removal flags, and persistent UI options.
2. **Interpolation** (`src/views/SvfiView.tsx`, `src-tauri/src/svfi.rs`)
   - Standalone **RIFE** (`rife-v4.26` default, `rife-v4.26-heavy`, `rife-v4.22`, `rife-v4.13`) frame interpolation (`2x`, `4x`, `8x`, `10x`, `12x`) via zero-disk-temp direct FFmpeg -> PyTorch CUDA (`worker_rife.py` with BF16 convs & exact FP32 optical-flow grid sampling) -> FFmpeg pipe streaming (plus PNG fallback for caption removal & 16-bit/NCNN), preserving exact NTSC cadence, fast packet PTS trim seeking, `64x40` scene-cut protection, and Safe 480fps Cap.
   - Adaptive playable preview (`src/components/VideoPreviewPlayer.tsx`) + **Full Folder** sequential batch interpolation, outputting `<clip>-<factor>x-SVFI-<fps>fps.<ext>` (`constqp 4` NVENC / `crf 6` CPU / UtVideo AVI / ProRes 422), plus optional **Enhance Details** (`2x_OpenProteus_Compact_i2_70K`) and toggleable **Remove Captions & Text** (`worker_text_remove.py`).
3. **Patcher** (`src/views/PatcherView.tsx`, `src-tauri/src/patcher.rs`, `engine/worker_patcher.py`, `engine/shore_patch_video.py`, `engine/aac_lfe_switch.py`)
   - Local upload bypass & HDR mastering engine with **No Compression 4K 120fps** (lossless stream copy + encoder SEI/metadata scrub + two-track AAC LFE-tail sample-description switch) and **HDR** (BT.709 SDR → 10-bit HEVC HDR10 BT.2020 PQ via 65³ LUT + Natural/Vivid presets + container patch).
4. **Encoder** (`src/views/EncoderView.tsx`, `src-tauri/src/encoder.rs`)
   - HandBrake-aligned H.264 (`libx264`, preset `medium`) mastering with **1080p / 4K** aspect-preserving output dimensions (keeping the exact same encoding settings across resolutions), **Constant Quality (`RF 0–40`, 0.5/0.25 step + lossless `RF 0`)** or **Average Bitrate (kbps) with 2-Pass (`Multi-Pass + Turbo First Pass`) & optional VBV peak cap**, exact source FPS passthrough, `setsar=1`, `keyint=30:min-keyint=15:ref=1:bframes=2:b-pyramid=none:vbv-bufsize=300000:vbv-maxrate=300000` (`High@L5.2`, BT.709 TV, chroma location left), `+faststart`, and 320k/48kHz stereo AAC audio.
5. **Vocal Remover** (`src/views/VocalRemoverView.tsx`, `src-tauri/src/separator.rs`, `engine/worker_separate.py`)
   - Stem separation (`mel_band_roformer` FP16 autocast CUDA, `mdx_inst_hq` DirectML ONNX, `htdemucs_ft`) staged to temporary preview storage so you can audition synced Vocals & Instrumental waveforms and explicitly save either stem (`Save Vocals` / `Save Instrumental`) to `separationDir`.
6. **Analyzer** (`src/views/AnalyzerView.tsx`, `src-tauri/src/analyzer.rs`, `engine/worker_analyzer.py`)
   - Social post telemetry & tracking across TikTok, YouTube, Instagram, X, and Reddit: displays live engagement statistics (views, likes, comments, favorites, shares, downloads, engagement rate), shadowban/restriction diagnostics (`is_nff_or_nr` & feed flags), post ID, Shore MP4 atom signature tags, region, HDR/BT.709 color signal, stream breakdown (`hdplay`, `play_addr`, `bitrateInfo`, `yt-dlp` formats), and highest-quality MP4 download.
   - Caches a locally playable MP4 preview + JSON state under `%APPDATA%\Requiem\` so the tracked post opens immediately across restarts until replaced or removed, while live telemetry refreshes cleanly only while viewing the Analyzer tab.
7. **Queue & Settings** (`src/views/QueueView.tsx`, `src/views/SettingsView.tsx`)
   - Persistent job history, cross-tab routing (Downloader → Interpolation / Patcher / Encoder / Vocal Remover), lazy on-demand output directories, and hardware status checks.

---

## Fresh Machine Setup (Windows)

Runtime binaries, Python virtual environments, and model checkpoints are git-ignored under `engine/`. After cloning:

### 1. Prerequisites
- **Node.js** (v22+ / v24+) & npm
- **Rust & Cargo** (`x86_64-pc-windows-msvc`) + Visual Studio Build Tools (Desktop C++)
- **Python 3.12** (or `uv`) for AI workers

### 2. Install Frontend & Build Desktop Executable
```powershell
npm install
npm run typecheck
npm run build
```
Output executable: `src-tauri/target/release/requiem.exe`

### 3. Populate Runtime Assets (`engine/`)
- **`engine/bin/`**: `ffmpeg.exe` (with NVENC + `libx264` + `libx265` + `prores_ks` + `utvideo`), `ffprobe.exe`, `yt-dlp.exe`, `uv.exe`
- **`engine/rife/`**:
  - `rife-ncnn-vulkan.exe` + `vcomp140.dll` (from `TNTwise/rife-ncnn-vulkan` 20250112+ release — required for `rife-v4.26`)
  - `engine/rife/model/rife-v4.26/` containing `flownet.param` & `flownet.bin` (also checks `C:\Users\4real\Desktop\Scripts\Requiem-RIFE-Assets` as fallback)
- **`engine/models/lama/big-lama.pt`**: Big-LaMa TorchScript checkpoint (for caption/watermark removal)
- **`engine/.venv/`** (Python 3.12 + CUDA PyTorch):
  - Core packages: `torch` (CUDA 12.8+), `onnxruntime-directml`, `audio-separator`, `opencv-python`, `pillow`, `pyclipper`, `shapely`, `rapidocr-onnxruntime` (`--no-deps` so NumPy/Pillow/Torch versions are preserved)

---

## Repository Hygiene & Documentation
- Technical architecture & pipeline internals: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- AI coding agent instructions (for Antigravity across devices): [`AGENTS.md`](./AGENTS.md)
