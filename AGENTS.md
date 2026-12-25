# AGENTS.md — Instructions for Antigravity & Coding Agents

Read this file before modifying **Requiem**. It captures the user's explicit product requirements, technical constraints, and Git workflow so every session (across any device) stays consistent.

---

## 1. Project Identity & UI Rules
- **Name:** Requiem (`com.requiem.studio`), personal professional media desktop tool for TikTok / Instagram / anime video editing.
- **Visual Style:** Minimalist **achromatic monochrome** (`#000000` to `#FFFFFF` — shades of black, off-white, pure white CTAs). **Do NOT add colorful neon/accent themes or decorative borders.** Rely on tonal surface separation, clean typography, and smooth spring hover/press motion.
- **Zero-Clutter Principle:** Keep UI controls minimal and focused on peak editing quality. Only expose options the user actively needs; bake technical tuning (e.g., RIFE `rife-v4.26`, Temporal TTA `-z`, Scene-Cut Guard, NVENC `constqp 4`) cleanly under the hood as smart defaults.
- **Active Sidebar Tabs Only:** `Downloader`, `Interpolation` (directly below `Downloader`), `Patcher`, `Encoder` (directly below `Patcher`), `Vocal Remover`, `Analyzer` (directly above `Queue`), `Queue`, `Settings`.
  - Unused experimental views (`AutoCutView`, `BgRemoverView`, `CaptionsView`, `ClipperView`, `ConverterView`, `VoiceStudioView`) are intentionally disconnected from the UI unless the user explicitly asks to re-enable one.
- **Resource Optimization:** **Zero idle background usage.** Never add idle background polling intervals or resident Python daemons when minimized or on other tabs. Workers (`yt-dlp`, `ffmpeg`, `rife-ncnn-vulkan`, Python scripts) spawn per-job and exit completely when finished or cancelled. (`AnalyzerView` refreshes telemetry only while actively mounted/visible, and clears its interval immediately on unmount.)

---

## 2. Critical Technical Guardrails
1. **RIFE Binary Compatibility:** `rife-v4.26` requires `engine/rife/rife-ncnn-vulkan.exe` (`TNTwise/rife-ncnn-vulkan` 20250112+), **NOT** legacy `flow.exe` (2022), which fails blob lookup (`find_blob_index_by_name flow0 failed`) on v4.25/v4.26 weights. `binaries.rs` prioritizes `engine/rife/rife-ncnn-vulkan.exe`.
2. **NVENC High-FPS Quality:** Never use `-rc vbr -b:v 0` without `-maxrate` on high-FPS (`240–600fps`) outputs (FFmpeg/NVENC throttles QP to ~27–33). Always use `-rc constqp -qp 4` with `-profile:v high -pix_fmt yuv420p -bf 0 -g 48 -colorspace bt709 -movflags +faststart` for H.264/MOV and HEVC (`-tag:v hvc1`) so Windows File Explorer thumbnails and After Effects work reliably.
3. **SVFI Output Naming & Zero Dead Tail:** Output filenames must follow `<clipName>-<factor>x-SVFI-<targetFps>fps.<ext>` (cleanly rounded FPS up to 3 decimals, sanitized Windows characters, ` (2)`/` (3)` collision suffix) and preserve exact NTSC cadence (`N * 1000 / 1001`). Never pad duplicate frames at the end of a clip.
4. **Separate Persistent State & Lazy Folders:** Preserve independent output folders per tool/media type (`videoDownloadDir` vs `audioDownloadDir`, `svfiDir`, `patcherDir`, `separationDir`) and restore UI options across restarts (never restoring pasted links or imported file paths). **Never** eagerly `create_dir_all` empty output folders on startup or settings save; create only the target directory when a job exports into it.
5. **Caption/Watermark Removal (`worker_text_remove.py`):** Keep it toggleable (`removeCaptions`, OFF by default), run **before** RIFE interpolation, and composite strictly inside local feathered LaMa masks so non-text video pixels stay bit-exact untouched.
6. **Async Task Spawning in Tauri Commands:** Synchronous `#[tauri::command]` handlers in `src-tauri/src/lib.rs` run outside a Tokio reactor; ALWAYS spawn background jobs with `tauri::async_runtime::spawn(...)`, never bare `tokio::spawn(...)`.

---

## 3. Build & Verification (Windows PowerShell 5.1)
- Avoid POSIX `&&` chaining in PowerShell 5.1; use `;` and check `$LASTEXITCODE`.
- Ensure Cargo is on `$env:PATH` (`"$env:USERPROFILE\.cargo\bin;$env:PATH"`), use `npm.cmd` in automated shells:
  - Typecheck: `npm.cmd run typecheck`
  - Rust check: `Push-Location src-tauri; cargo check; Pop-Location`
  - Release build: `Stop-Process -Name requiem -Force -ErrorAction SilentlyContinue; npm.cmd run build` (outputs `src-tauri\target\release\requiem.exe`)
- Always enable `"protocol-asset"` in `src-tauri/Cargo.toml` alongside `tauri.conf.json`'s `assetProtocol` so `<video>` previews work via `convertFileSrc`.

---

## 4. Mandatory Git Workflow (Every Prompt)
- Remote repository: `https://github.com/yshlok/Requiem.git` (`origin`, branch `main`).
- **Keep the GitHub repository updated after completing any user prompt that modifies code or configuration:**
  1. Verify `.gitignore` excludes `node_modules/`, `dist/`, `src-tauri/target/`, `engine/bin/`, `engine/.venv/`, `engine/models/`, `engine/rife/`, and `*.log`. Never force-add binaries or model weights over GitHub's limits.
  2. Run `npm.cmd run typecheck` (and `cargo check` / `npm.cmd run build` for Rust changes) before committing.
  3. Stage modified/created source & doc files (`git status`, `git add -A`), commit with a clear message describing what changed, and push (`git push origin main`).
- Update `README.md` / `ARCHITECTURE.md` / `AGENTS.md` whenever major features, models, or tabs are added or changed so pulling on another device keeps full context intact.
