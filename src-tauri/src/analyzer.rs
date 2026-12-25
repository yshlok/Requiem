use crate::binaries::{get_engine_root, resolve_binaries, CREATE_NO_WINDOW};
use crate::downloader;
use crate::models::{AppSettings, DownloadRequest, JobEvent};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzerCacheState {
    pub url: String,
    pub cached_video_path: String,
    pub report: Value,
    pub last_updated: u64,
}

fn app_data_dir() -> PathBuf {
    let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("Requiem");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn analyzer_state_path() -> PathBuf {
    app_data_dir().join("analyzer-state.json")
}

fn analyzer_cache_dir() -> PathBuf {
    let d = app_data_dir().join("analyzer-cache");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn load_analyzer_cache() -> Option<AnalyzerCacheState> {
    let path = analyzer_state_path();
    let raw = std::fs::read_to_string(path).ok()?;
    let mut state: AnalyzerCacheState = serde_json::from_str(&raw).ok()?;
    if !state.cached_video_path.is_empty() && !Path::new(&state.cached_video_path).exists() {
        state.cached_video_path.clear();
    }
    Some(state)
}

fn save_analyzer_cache(state: &AnalyzerCacheState) {
    if let Ok(json) = serde_json::to_string_pretty(state) {
        let _ = std::fs::write(analyzer_state_path(), json);
    }
}

pub fn clear_analyzer_cache() -> Result<(), String> {
    let p = analyzer_state_path();
    if p.exists() {
        let _ = std::fs::remove_file(p);
    }
    let cache_dir = app_data_dir().join("analyzer-cache");
    if cache_dir.exists() {
        let _ = std::fs::remove_dir_all(cache_dir);
    }
    Ok(())
}

async fn invoke_analyzer_worker(
    url: &str,
    stats_only: bool,
    cache_dir: Option<&Path>,
    cached_video: Option<&str>,
) -> Result<Value, String> {
    let bins = resolve_binaries().await;
    let python = bins
        .python
        .ok_or_else(|| "Python runtime (.venv) not found.".to_string())?;
    let script = get_engine_root().join("worker_analyzer.py");
    if !script.exists() {
        return Err("engine/worker_analyzer.py not found.".into());
    }

    let mut args: Vec<String> = vec![
        "-u".into(),
        script.to_string_lossy().to_string(),
        "--url".into(),
        url.to_string(),
    ];
    if stats_only {
        args.push("--stats-only".into());
    }
    if let Some(cd) = cache_dir {
        args.extend(["--cache-dir".into(), cd.to_string_lossy().to_string()]);
    }
    if let Some(cv) = cached_video.filter(|s| !s.is_empty()) {
        args.extend(["--cached-video".into(), cv.to_string()]);
    }
    if let Some(ff) = &bins.ffmpeg {
        args.extend(["--ffmpeg-bin".into(), ff.to_string_lossy().to_string()]);
    }
    if let Some(fp) = &bins.ffprobe {
        args.extend(["--ffprobe-bin".into(), fp.to_string_lossy().to_string()]);
    }
    if let Some(yt) = &bins.yt_dlp {
        args.extend(["--ytdlp-bin".into(), yt.to_string_lossy().to_string()]);
    }
    if let Some(nd) = &bins.node {
        args.extend(["--node-bin".into(), nd.to_string_lossy().to_string()]);
    }

    let mut cmd = Command::new(python);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&args);
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let out = cmd.output().await.map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);

    if !out.status.success() {
        let msg = stderr
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .map(|l| l.strip_prefix("ERROR:").unwrap_or(l).trim().to_string())
            .unwrap_or_else(|| "Analyzer failed to inspect URL.".into());
        return Err(msg);
    }

    let json_line = stdout
        .lines()
        .find_map(|l| l.strip_prefix("[RESULT]"))
        .ok_or_else(|| "Analyzer worker returned no result.".to_string())?;

    serde_json::from_str::<Value>(json_line).map_err(|e| format!("Invalid analyzer JSON: {e}"))
}

pub async fn analyze_url_and_cache(url: String) -> Result<AnalyzerCacheState, String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        return Err("Paste a video URL to analyze.".into());
    }
    let cache_dir = analyzer_cache_dir();
    let report = invoke_analyzer_worker(&trimmed, false, Some(&cache_dir), None).await?;

    let cached_video_path = report["cachedVideoPath"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let fetched_at = report["fetchedAt"].as_u64().unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    });

    let state = AnalyzerCacheState {
        url: trimmed,
        cached_video_path,
        report,
        last_updated: fetched_at,
    };
    save_analyzer_cache(&state);
    Ok(state)
}

pub async fn refresh_cached_stats() -> Result<AnalyzerCacheState, String> {
    let mut existing = load_analyzer_cache().ok_or_else(|| "No active analyzed URL.".to_string())?;
    let fresh = invoke_analyzer_worker(
        &existing.url,
        true,
        None,
        Some(&existing.cached_video_path),
    )
    .await?;

    if let Some(obj) = existing.report.as_object_mut() {
        for key in [
            "statistics",
            "shadowban",
            "authorFollowers",
            "region",
            "bestDownloadUrl",
            "fetchedAt",
        ] {
            if let Some(val) = fresh.get(key) {
                if !val.is_null() {
                    obj.insert(key.to_string(), val.clone());
                }
            }
        }
        if let Some(vq) = fresh.pointer("/quality/vqScore") {
            if !vq.is_null() {
                if let Some(q_obj) = obj.get_mut("quality").and_then(|v| v.as_object_mut()) {
                    q_obj.insert("vqScore".into(), vq.clone());
                }
            }
        }
    }

    existing.last_updated = fresh["fetchedAt"].as_u64().unwrap_or(existing.last_updated);
    save_analyzer_cache(&existing);
    Ok(existing)
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c == ' ').to_string();
    if trimmed.is_empty() {
        "analyzed_video".into()
    } else {
        trimmed.chars().take(90).collect()
    }
}

fn unique_mp4_path(out_dir: &Path, stem: &str) -> PathBuf {
    let first = out_dir.join(format!("{stem}.mp4"));
    if !first.exists() {
        return first;
    }
    for n in 2..=999 {
        let candidate = out_dir.join(format!("{stem} ({n}).mp4"));
        if !candidate.exists() {
            return candidate;
        }
    }
    first
}

pub async fn download_best_analyzed<F>(
    id: String,
    url: String,
    direct_url: Option<String>,
    title: Option<String>,
    thumbnail: Option<String>,
    settings: AppSettings,
    emit: F,
) where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let direct = direct_url.unwrap_or_default();
    if direct.starts_with("https://") {
        let bins = resolve_binaries().await;
        let Some(ffmpeg) = bins.ffmpeg else {
            emit(JobEvent {
                id,
                kind: "download".into(),
                status: "failed".into(),
                error: Some("FFmpeg binary not found.".into()),
                ..Default::default()
            });
            return;
        };

        let out_dir = PathBuf::from(&settings.video_download_dir);
        let _ = std::fs::create_dir_all(&out_dir);
        let stem = sanitize_filename(title.as_deref().unwrap_or("TikTok_Video"));
        let out_path = unique_mp4_path(&out_dir, &stem);
        let out_str = out_path.to_string_lossy().to_string();

        emit(JobEvent {
            id: id.clone(),
            kind: "download".into(),
            status: "running".into(),
            progress: Some(15.0),
            stage: Some("Downloading highest quality".into()),
            thumbnail: thumbnail.clone(),
            ..Default::default()
        });

        let mut cmd = Command::new(ffmpeg);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.args([
            "-y",
            "-v",
            "error",
            "-user_agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
            "-headers",
            "Referer: https://www.tiktok.com/\r\n",
            "-rw_timeout",
            "15000000",
            "-i",
            &direct,
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            &out_str,
        ]);
        let res = cmd.output().await;
        match res {
            Ok(o) if o.status.success() && out_path.exists() => {
                emit(JobEvent {
                    id,
                    kind: "download".into(),
                    status: "completed".into(),
                    progress: Some(100.0),
                    stage: Some("Completed".into()),
                    title,
                    thumbnail,
                    output_path: Some(out_str.clone()),
                    output_dir: Some(settings.video_download_dir),
                    ..Default::default()
                });
                return;
            }
            _ => {}
        }
    }

    // Fallback to standard Requiem yt-dlp downloader (YouTube, Instagram, X, Reddit, etc.)
    downloader::run_download_job(
        DownloadRequest {
            id,
            url,
            title,
            thumbnail,
            extractor: None,
            quality: "lossless".into(),
            format: "mp4".into(),
            no_watermark: true,
            clip_trim: false,
            trim_start: "00:00".into(),
            trim_end: "00:15".into(),
            output_dir: Some(settings.video_download_dir.clone()),
        },
        settings,
        emit,
    )
    .await;
}
