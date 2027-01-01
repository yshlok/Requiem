mod analyzer;
mod binaries;
mod downloader;
mod encoder;
mod media_tools;
mod models;
mod patcher;
mod separator;
mod settings;
mod studio_tools;
mod svfi;

use models::{
    AnalyzerRequest, AppSettings, AudioWaveformData, AutoCutRequest, BgRemoverRequest,
    CaptionsRequest, ClipRequest, ConvertRequest, DownloadRequest, EncoderRequest, EngineStatus,
    JobEvent, MediaInspectResult, MediaProbeResult, PatcherRequest, QueueJob, SeparationRequest,
    SvfiRequest, VoiceProfile, VoiceStudioRequest,
};
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::sync::Mutex;
use tauri::{window::ProgressBarState, AppHandle, Emitter, Manager, Window};
use tauri_plugin_dialog::DialogExt;

static ACTIVE_PROGRESS: Lazy<Mutex<HashMap<String, f64>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static SETTINGS_STATE: Lazy<Mutex<AppSettings>> =
    Lazy::new(|| Mutex::new(settings::load_settings()));

fn settings_snapshot() -> AppSettings {
    SETTINGS_STATE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn emit_job(app: &AppHandle, ev: JobEvent) {
    if let Some(win) = app.get_webview_window("main") {
        {
            let mut map = ACTIVE_PROGRESS.lock().unwrap_or_else(|e| e.into_inner());
            if ev.status == "running" {
                if let Some(p) = ev.progress {
                    map.insert(ev.id.clone(), p / 100.0);
                }
            } else {
                map.remove(&ev.id);
            }
            let bar_state = if map.is_empty() {
                ProgressBarState {
                    status: Some(tauri::window::ProgressBarStatus::None),
                    progress: None,
                }
            } else {
                let avg = map.values().sum::<f64>() / (map.len() as f64);
                ProgressBarState {
                    status: Some(tauri::window::ProgressBarStatus::Normal),
                    progress: Some((avg * 100.0).clamp(1.0, 100.0) as u64),
                }
            };
            let _ = win.set_progress_bar(bar_state);
        }
    }
    let _ = app.emit("jobs:event", ev);
}

#[tauri::command]
fn win_minimize(window: Window) {
    let _ = window.minimize();
}

#[tauri::command]
fn win_toggle_maximize(window: Window) -> bool {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
        false
    } else {
        let _ = window.maximize();
        true
    }
}

#[tauri::command]
fn win_close(window: Window) {
    let _ = window.close();
}

#[tauri::command]
fn win_is_maximized(window: Window) -> bool {
    window.is_maximized().unwrap_or(false)
}

#[tauri::command]
fn get_settings() -> AppSettings {
    settings_snapshot()
}

#[tauri::command]
fn save_settings_cmd(next: AppSettings) -> AppSettings {
    let saved = settings::save_settings(next);
    *SETTINGS_STATE.lock().unwrap_or_else(|e| e.into_inner()) = saved.clone();
    saved
}

#[tauri::command]
fn reset_preferences_cmd() -> AppSettings {
    let cur = settings_snapshot();
    let reset = settings::reset_preferences(cur);
    *SETTINGS_STATE.lock().unwrap_or_else(|e| e.into_inner()) = reset.clone();
    reset
}

#[tauri::command]
fn get_history() -> Vec<QueueJob> {
    settings::load_history()
}

#[tauri::command]
fn save_history_cmd(jobs: Vec<QueueJob>) {
    settings::save_history(jobs);
}

#[tauri::command]
async fn get_engine_status_cmd() -> EngineStatus {
    binaries::get_engine_status().await
}

#[tauri::command]
async fn update_ytdlp_cmd() -> serde_json::Value {
    let bins = binaries::resolve_binaries().await;
    let Some(yt_dlp) = bins.yt_dlp else {
        return serde_json::json!({ "ok": false, "output": "yt-dlp binary not found." });
    };
    let out = tokio::process::Command::new(yt_dlp)
        .arg("-U")
        .creation_flags(binaries::CREATE_NO_WINDOW)
        .output()
        .await;
    match out {
        Ok(o) => {
            let txt = format!(
                "{}{}",
                String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr)
            )
            .trim()
            .to_string();
            serde_json::json!({ "ok": o.status.success(), "output": txt })
        }
        Err(e) => serde_json::json!({ "ok": false, "output": e.to_string() }),
    }
}

#[tauri::command]
async fn inspect_url_cmd(url: String, cookie_browser: String) -> Result<MediaInspectResult, String> {
    downloader::inspect_media_url(url, cookie_browser).await
}

#[tauri::command]
async fn probe_file_cmd(file_path: String) -> Result<MediaProbeResult, String> {
    binaries::probe_media_file(file_path).await
}

#[tauri::command]
async fn prepare_video_preview_cmd(file_path: String) -> Result<String, String> {
    binaries::prepare_video_preview(file_path).await
}

#[tauri::command]
async fn get_audio_waveform_cmd(
    file_path: String,
    bars: Option<usize>,
) -> Result<AudioWaveformData, String> {
    let norm = normalize_win_path(&file_path);
    binaries::read_audio_waveform(norm, bars.unwrap_or(160)).await
}

#[tauri::command]
async fn read_media_bytes_cmd(file_path: String) -> Result<tauri::ipc::Response, String> {
    let norm = normalize_win_path(&file_path);
    let p = Path::new(&norm);
    let meta = tokio::fs::metadata(p).await.map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Target path is not a file.".into());
    }
    if meta.len() > 256 * 1024 * 1024 {
        return Err("File exceeds 256 MB waveform buffer limit.".into());
    }
    let bytes = tokio::fs::read(p).await.map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn read_text_file_cmd(file_path: String) -> Result<String, String> {
    let norm = normalize_win_path(&file_path);
    let meta = tokio::fs::metadata(&norm).await.map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
        return Err("Invalid or oversized text file.".into());
    }
    tokio::fs::read_to_string(&norm)
        .await
        .map_err(|e| e.to_string())
}

fn read_clipboard_win32() -> String {
    const CF_UNICODETEXT: u32 = 13;
    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: *mut core::ffi::c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut core::ffi::c_void;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalLock(hmem: *mut core::ffi::c_void) -> *const u16;
        fn GlobalUnlock(hmem: *mut core::ffi::c_void) -> i32;
    }

    // SAFETY: Win32 clipboard lock/unlock is strictly paired and bounded to null-terminated UTF-16 <= 32k chars.
    unsafe {
        if OpenClipboard(core::ptr::null_mut()) == 0 {
            return String::new();
        }
        let mut text = String::new();
        let handle = GetClipboardData(CF_UNICODETEXT);
        if !handle.is_null() {
            let ptr = GlobalLock(handle);
            if !ptr.is_null() {
                let mut len = 0usize;
                while len < 32_768 && *ptr.add(len) != 0 {
                    len += 1;
                }
                let slice = core::slice::from_raw_parts(ptr, len);
                text = String::from_utf16_lossy(slice).trim().to_string();
                let _ = GlobalUnlock(handle);
            }
        }
        let _ = CloseClipboard();
        text
    }
}

#[tauri::command]
fn get_clipboard_text_cmd() -> String {
    read_clipboard_win32()
}

#[tauri::command]
async fn pick_directory_cmd(app: AppHandle, default_path: Option<String>) -> Option<String> {
    let mut builder = app.dialog().file();
    if let Some(dp) = default_path {
        let p = Path::new(&dp);
        if p.exists() {
            builder = builder.set_directory(p);
        }
    }
    builder
        .blocking_pick_folder()
        .map(|p| p.to_string())
}

#[tauri::command]
async fn pick_media_file_cmd(app: AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .add_filter(
            "Audio, Video & Image",
            &[
                "mp3", "wav", "flac", "m4a", "ogg", "aac", "mp4", "mkv", "mov", "avi", "webm",
                "m4v", "png", "jpg", "jpeg", "webp",
            ],
        )
        .blocking_pick_file()
        .map(|p| p.to_string())
}

fn normalize_win_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let without_unc = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    without_unc.replace('/', r"\")
}

fn format_explorer_select_arg(raw_path: &str) -> String {
    let norm = normalize_win_path(raw_path).replace('"', "");
    format!("/select,\"{norm}\"")
}

#[tauri::command]
fn open_folder_cmd(target_path: String) {
    let norm: String = normalize_win_path(&target_path)
        .chars()
        .filter(|c| !c.is_control() && *c != '"')
        .collect();
    if norm.is_empty() {
        return;
    }
    let p = Path::new(&norm);
    let dir_str = if p.is_file() {
        p.parent()
            .map(|par| par.to_string_lossy().to_string())
            .unwrap_or_default()
    } else if p.exists() {
        norm
    } else if let Some(parent) = p.parent().filter(|par| par.exists()) {
        parent.to_string_lossy().to_string()
    } else {
        return;
    };
    if dir_str.is_empty() {
        return;
    }
    let _ = std::process::Command::new("explorer.exe")
        .arg(&dir_str)
        .creation_flags(binaries::CREATE_NO_WINDOW)
        .spawn();
}

#[tauri::command]
fn reveal_file_cmd(file_path: String, fallback_dir: Option<String>) {
    let norm = normalize_win_path(&file_path);
    if !norm.is_empty() {
        let p = Path::new(&norm);
        if p.exists() {
            let _ = std::process::Command::new("explorer.exe")
                .raw_arg(format_explorer_select_arg(&norm))
                .creation_flags(binaries::CREATE_NO_WINDOW)
                .spawn();
            return;
        }
        if let Some(parent) = p.parent().filter(|par| par.exists()) {
            open_folder_cmd(parent.to_string_lossy().to_string());
            return;
        }
    }
    if let Some(dir) = fallback_dir {
        open_folder_cmd(dir);
    }
}

#[tauri::command]
fn start_download_cmd(app: AppHandle, req: DownloadRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        downloader::run_download_job(req, cfg.clone(), move |ev| {
            let open_dir = ev.output_dir.clone();
            let completed = ev.status == "completed";
            emit_job(&app_clone, ev);
            if completed && cfg.open_folder_on_finish {
                if let Some(d) = open_dir {
                    open_folder_cmd(d);
                }
            }
        })
        .await;
    });
}

#[tauri::command]
fn update_queued_download_cmd(
    id: String,
    quality: String,
    format: String,
    output_dir: Option<String>,
) -> bool {
    downloader::update_queued_download_req(&id, quality, format, output_dir)
}

#[tauri::command]
async fn cancel_download_cmd(app: AppHandle, id: String) -> bool {
    match downloader::cancel_download_job(&id).await {
        downloader::DownloadCancelOutcome::RunningKilled => true,
        downloader::DownloadCancelOutcome::QueuedCancelled => {
            emit_job(
                &app,
                JobEvent {
                    id,
                    kind: "download".into(),
                    status: "cancelled".into(),
                    stage: Some("Cancelled".into()),
                    log_line: Some("Download removed from queue.".into()),
                    ..Default::default()
                },
            );
            true
        }
        downloader::DownloadCancelOutcome::NotFound => false,
    }
}

#[tauri::command]
fn start_separation_cmd(app: AppHandle, req: SeparationRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        separator::run_separation_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
async fn cancel_separation_cmd(id: String) -> bool {
    separator::cancel_separation_job(&id).await
}

#[tauri::command]
async fn save_separated_stem_cmd(
    source_path: String,
    output_dir: String,
    target_format: String,
) -> Result<String, String> {
    let norm_src = normalize_win_path(&source_path);
    let norm_out = normalize_win_path(&output_dir);
    separator::save_separated_stem(norm_src, norm_out, target_format).await
}

#[tauri::command]
fn start_convert_cmd(app: AppHandle, req: ConvertRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        media_tools::run_convert_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
fn start_clip_cmd(app: AppHandle, req: ClipRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        media_tools::run_clip_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
async fn cancel_ffmpeg_cmd(id: String) -> bool {
    media_tools::cancel_ffmpeg_job(&id).await
}

#[tauri::command]
fn start_voice_cmd(app: AppHandle, req: VoiceStudioRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        studio_tools::run_voice_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
fn start_captions_cmd(app: AppHandle, req: CaptionsRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        studio_tools::run_captions_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
fn start_analyze_cmd(app: AppHandle, req: AnalyzerRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        studio_tools::run_analyze_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
fn start_bgremove_cmd(app: AppHandle, req: BgRemoverRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        studio_tools::run_bgremove_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
fn start_autocut_cmd(app: AppHandle, req: AutoCutRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        studio_tools::run_autocut_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
async fn cancel_studio_cmd(id: String) -> bool {
    studio_tools::cancel_studio_job(&id).await
}

#[tauri::command]
fn start_svfi_cmd(app: AppHandle, req: SvfiRequest) {
    let cfg = settings_snapshot();
    let app_clone = app.clone();
    svfi::enqueue_svfi_job(req, cfg, move |ev| {
        emit_job(&app_clone, ev);
    });
}

#[tauri::command]
async fn cancel_svfi_cmd(id: String) -> bool {
    svfi::cancel_svfi_job(&id).await
}

#[tauri::command]
fn start_patcher_cmd(app: AppHandle, req: PatcherRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        patcher::run_patcher_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
async fn cancel_patcher_cmd(id: String) -> bool {
    patcher::cancel_patcher_job(&id).await
}

#[tauri::command]
fn start_encoder_cmd(app: AppHandle, req: EncoderRequest) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        encoder::run_encoder_job(req, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
async fn cancel_encoder_cmd(id: String) -> bool {
    encoder::cancel_encoder_job(&id).await
}

#[tauri::command]
fn get_analyzer_cache_cmd() -> Option<analyzer::AnalyzerCacheState> {
    analyzer::load_analyzer_cache()
}

#[tauri::command]
async fn analyze_media_url_cmd(url: String) -> Result<analyzer::AnalyzerCacheState, String> {
    analyzer::analyze_url_and_cache(url).await
}

#[tauri::command]
async fn cache_analyzer_preview_cmd() -> Result<analyzer::AnalyzerCacheState, String> {
    analyzer::cache_active_preview().await
}

#[tauri::command]
async fn refresh_analyzer_stats_cmd() -> Result<analyzer::AnalyzerCacheState, String> {
    analyzer::refresh_cached_stats().await
}

#[tauri::command]
fn clear_analyzer_cache_cmd() -> Result<(), String> {
    analyzer::clear_analyzer_cache()
}

#[tauri::command]
fn start_analyzer_download_cmd(
    app: AppHandle,
    id: String,
    url: String,
    direct_url: Option<String>,
    title: Option<String>,
    thumbnail: Option<String>,
) {
    let cfg = settings_snapshot();
    tauri::async_runtime::spawn(async move {
        let app_clone = app.clone();
        analyzer::download_best_analyzed(id, url, direct_url, title, thumbnail, cfg, move |ev| {
            emit_job(&app_clone, ev);
        })
        .await;
    });
}

#[tauri::command]
fn list_voice_profiles_cmd() -> Vec<VoiceProfile> {
    studio_tools::list_voice_profiles()
}

#[tauri::command]
fn delete_voice_profile_cmd(id: String) -> bool {
    studio_tools::delete_voice_profile(&id)
}

#[tauri::command]
fn list_videos_in_folder_cmd(dir_path: String) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let exts = ["mp4", "mov", "mkv", "avi", "webm", "m4v", "flv", "ts"];
    if let Ok(rd) = std::fs::read_dir(&dir_path) {
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_file() {
                if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
                    if exts.contains(&ext.to_lowercase().as_str()) {
                        let s = p.to_string_lossy().to_string();
                        if seen.insert(s.to_ascii_lowercase()) {
                            out.push(s);
                        }
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| binaries::natural_cmp(a, b));
    out
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_is_maximized,
            get_settings,
            save_settings_cmd,
            reset_preferences_cmd,
            get_history,
            save_history_cmd,
            get_engine_status_cmd,
            update_ytdlp_cmd,
            inspect_url_cmd,
            probe_file_cmd,
            prepare_video_preview_cmd,
            get_audio_waveform_cmd,
            read_media_bytes_cmd,
            read_text_file_cmd,
            get_clipboard_text_cmd,
            pick_directory_cmd,
            pick_media_file_cmd,
            open_folder_cmd,
            reveal_file_cmd,
            start_download_cmd,
            update_queued_download_cmd,
            cancel_download_cmd,
            start_separation_cmd,
            cancel_separation_cmd,
            save_separated_stem_cmd,
            start_convert_cmd,
            start_clip_cmd,
            cancel_ffmpeg_cmd,
            start_voice_cmd,
            start_captions_cmd,
            start_analyze_cmd,
            start_bgremove_cmd,
            start_autocut_cmd,
            cancel_studio_cmd,
            start_svfi_cmd,
            cancel_svfi_cmd,
            start_patcher_cmd,
            cancel_patcher_cmd,
            start_encoder_cmd,
            cancel_encoder_cmd,
            get_analyzer_cache_cmd,
            analyze_media_url_cmd,
            cache_analyzer_preview_cmd,
            refresh_analyzer_stats_cmd,
            clear_analyzer_cache_cmd,
            start_analyzer_download_cmd,
            list_voice_profiles_cmd,
            delete_voice_profile_cmd,
            list_videos_in_folder_cmd
        ])
        .run(tauri::generate_context!())
        .expect("error while running Requiem");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explorer_select_arg_keeps_switch_unquoted_and_normalizes_path() {
        assert_eq!(
            format_explorer_select_arg(r"\\?\C:/AE/Audio/Chase_for_Closure [koo6Mn6_xeQ].wav"),
            r#"/select,"C:\AE\Audio\Chase_for_Closure [koo6Mn6_xeQ].wav""#
        );
    }
}
