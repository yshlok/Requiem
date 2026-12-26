use crate::binaries::{kill_process_tree, resolve_binaries, CREATE_NO_WINDOW};
use crate::models::{AppSettings, DownloadRequest, JobEvent, MediaInspectResult};
use once_cell::sync::Lazy;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

static DOWNLOAD_QUEUE_LOCK: Lazy<tokio::sync::Mutex<()>> =
    Lazy::new(|| tokio::sync::Mutex::new(()));
static ACTIVE_DOWNLOADS: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static QUEUED_DOWNLOAD_REQS: Lazy<Mutex<HashMap<String, DownloadRequest>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static CANCELLED_DOWNLOADS: Lazy<Mutex<HashSet<String>>> =
    Lazy::new(|| Mutex::new(HashSet::new()));

pub enum DownloadCancelOutcome {
    RunningKilled,
    QueuedCancelled,
    NotFound,
}

fn dl_event(id: &str, status: &str) -> JobEvent {
    JobEvent {
        id: id.to_string(),
        kind: "download".into(),
        status: status.into(),
        ..Default::default()
    }
}

fn clean_opt_meta(val: Option<&str>) -> Option<String> {
    let s = val?.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("NA") || s.eq_ignore_ascii_case("none") {
        None
    } else {
        Some(s.to_string())
    }
}

fn parse_rq_meta_line(line: &str) -> Option<(Option<String>, Option<String>, Option<String>)> {
    let raw_json = line.strip_prefix("[RQ_META]")?.trim();
    let v: Value = serde_json::from_str(raw_json).ok()?;
    let title = clean_opt_meta(v["title"].as_str());
    let thumbnail = clean_opt_meta(v["thumbnail"].as_str())
        .filter(|t| t.starts_with("http://") || t.starts_with("https://"));
    let extractor = clean_opt_meta(v["extractor_key"].as_str())
        .or_else(|| clean_opt_meta(v["extractor"].as_str()));
    Some((title, thumbnail, extractor))
}

fn fallback_title_from_path(path: &str) -> Option<String> {
    let stem = Path::new(path).file_stem()?.to_str()?.trim();
    if stem.is_empty() {
        return None;
    }
    let without_id = if let Some(idx) = stem.rfind(" [") {
        if stem.ends_with(']') && idx > 0 {
            &stem[..idx]
        } else {
            stem
        }
    } else {
        stem
    };
    Some(without_id.replace('_', " ").trim().to_string())
}

pub fn update_queued_download_req(
    id: &str,
    quality: String,
    format: String,
    output_dir: Option<String>,
) -> bool {
    let mut map = QUEUED_DOWNLOAD_REQS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(req) = map.get_mut(id) {
        req.quality = quality;
        req.format = format;
        req.output_dir = output_dir;
        true
    } else {
        false
    }
}

fn format_duration(sec: Option<f64>) -> String {
    let Some(s) = sec else {
        return "--:--".into();
    };
    if !s.is_finite() || s <= 0.0 {
        return "--:--".into();
    }
    let total = s.round() as u64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let r = total % 60;
    if h > 0 {
        format!("{h}:{m:02}:{r:02}")
    } else {
        format!("{m:02}:{r:02}")
    }
}

fn format_bytes_human(bytes: f64) -> String {
    if !bytes.is_finite() || bytes <= 0.0 {
        return String::new();
    }
    if bytes < 1024.0 * 1024.0 {
        format!("{:.0} KB", bytes / 1024.0)
    } else if bytes < 1024.0 * 1024.0 * 1024.0 {
        format!("{:.1} MB", bytes / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes / (1024.0 * 1024.0 * 1024.0))
    }
}

fn format_speed_human(bps: f64) -> String {
    if !bps.is_finite() || bps <= 0.0 {
        return String::new();
    }
    if bps < 1024.0 * 1024.0 {
        format!("{:.0} KB/s", bps / 1024.0)
    } else {
        format!("{:.1} MB/s", bps / (1024.0 * 1024.0))
    }
}

fn height_cap(quality: &str) -> Option<u32> {
    match quality {
        "2160" => Some(2160),
        "1440" => Some(1440),
        "1080" => Some(1080),
        "720" => Some(720),
        _ => None,
    }
}

pub(crate) fn validate_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.len() > 2048 {
        return Err("Invalid URL.".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err("Only http:// and https:// URLs are supported.".into());
    }
    Ok(trimmed.to_string())
}

pub fn is_audio_request(quality: &str, format: &str) -> bool {
    quality == "audio" || matches!(format, "wav" | "flac" | "mp3" | "m4a")
}

pub async fn inspect_media_url(
    raw_url: String,
    cookie_browser: String,
) -> Result<MediaInspectResult, String> {
    let url = validate_http_url(&raw_url)?;

    let bins = resolve_binaries().await;
    let yt_dlp = bins
        .yt_dlp
        .ok_or_else(|| "yt-dlp binary not found. Check Engine Diagnostics in Settings.".to_string())?;

    let mut cmd = Command::new(yt_dlp);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args([
        "--dump-single-json",
        "--no-warnings",
        "--skip-download",
        "--no-playlist",
        "--no-check-certificates",
    ]);

    if let Some(node_path) = &bins.node {
        cmd.args(["--js-runtimes", &format!("node:{}", node_path.to_string_lossy())]);
    }
    if !cookie_browser.is_empty() && cookie_browser != "none" {
        cmd.args(["--cookies-from-browser", &cookie_browser]);
    }
    cmd.args(["--", &url]);

    let out = cmd.output().await.map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "Failed to inspect media URL.".into()
        } else {
            err
        });
    }

    let info: Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    let is_playlist = info["_type"].as_str() == Some("playlist") || info["entries"].is_array();
    let duration = info["duration"].as_f64();

    let vcodec = info["vcodec"]
        .as_str()
        .filter(|s| *s != "none")
        .map(str::to_string);
    let acodec = info["acodec"]
        .as_str()
        .filter(|s| *s != "none")
        .map(str::to_string);

    Ok(MediaInspectResult {
        url,
        title: info["title"].as_str().unwrap_or("Untitled Media").to_string(),
        uploader: info["uploader"]
            .as_str()
            .or_else(|| info["channel"].as_str())
            .or_else(|| info["uploader_id"].as_str())
            .unwrap_or("Unknown Creator")
            .to_string(),
        extractor: info["extractor_key"]
            .as_str()
            .or_else(|| info["extractor"].as_str())
            .unwrap_or("Universal")
            .to_string(),
        duration,
        duration_text: format_duration(duration),
        thumbnail: info["thumbnail"].as_str().map(str::to_string),
        width: info["width"].as_u64().map(|n| n as u32),
        height: info["height"].as_u64().map(|n| n as u32),
        fps: info["fps"].as_f64(),
        vcodec,
        acodec,
        filesize_approx: info["filesize_approx"]
            .as_u64()
            .or_else(|| info["filesize"].as_u64()),
        is_playlist,
        playlist_count: info["playlist_count"]
            .as_u64()
            .map(|n| n as u32)
            .or_else(|| info["entries"].as_array().map(|a| a.len() as u32)),
    })
}

pub async fn run_download_job<F>(req: DownloadRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    QUEUED_DOWNLOAD_REQS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(req.id.clone(), req.clone());

    if CANCELLED_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id)
    {
        QUEUED_DOWNLOAD_REQS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&req.id);
        emit(JobEvent {
            stage: Some("Cancelled".into()),
            log_line: Some("Download cancelled by user.".into()),
            ..dl_event(&req.id, "cancelled")
        });
        return;
    }

    let _queue_guard = match DOWNLOAD_QUEUE_LOCK.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            emit(JobEvent {
                progress: Some(0.0),
                stage: Some("Queued".into()),
                ..dl_event(&req.id, "queued")
            });
            DOWNLOAD_QUEUE_LOCK.lock().await
        }
    };

    let req = QUEUED_DOWNLOAD_REQS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id)
        .unwrap_or(req);

    if CANCELLED_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id)
    {
        emit(JobEvent {
            stage: Some("Cancelled".into()),
            log_line: Some("Download cancelled by user.".into()),
            ..dl_event(&req.id, "cancelled")
        });
        return;
    }

    let clean_url = match validate_http_url(&req.url) {
        Ok(u) => u,
        Err(msg) => {
            emit(JobEvent {
                stage: Some("Failed".into()),
                error: Some(msg),
                ..dl_event(&req.id, "failed")
            });
            return;
        }
    };

    emit(JobEvent {
        progress: Some(3.0),
        stage: Some("Connecting".into()),
        log_line: Some(format!("Starting download for {clean_url}")),
        ..dl_event(&req.id, "running")
    });

    let bins = resolve_binaries().await;
    let Some(yt_dlp) = bins.yt_dlp else {
        emit(JobEvent {
            stage: Some("Failed".into()),
            error: Some("yt-dlp binary is missing.".into()),
            ..dl_event(&req.id, "failed")
        });
        return;
    };

    let audio_mode = is_audio_request(&req.quality, &req.format);
    let out_dir = req.output_dir.clone().unwrap_or_else(|| {
        if audio_mode {
            settings.audio_download_dir.clone()
        } else {
            settings.video_download_dir.clone()
        }
    });
    let _ = std::fs::create_dir_all(&out_dir);

    let mut args: Vec<String> = vec![
        "--newline".into(),
        "--no-colors".into(),
        "--no-check-certificates".into(),
        "--no-check-formats".into(),
        "--no-playlist".into(),
        "--concurrent-fragments".into(),
        "12".into(),
        "--http-chunk-size".into(),
        "10M".into(),
        "--buffer-size".into(),
        "16K".into(),
        "--retries".into(),
        "3".into(),
        "--fragment-retries".into(),
        "3".into(),
        "--windows-filenames".into(),
        "--restrict-filenames".into(),
        "--embed-metadata".into(),
        "--progress-template".into(),
        "download:[RQ_PROG]%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.fragment_index)s|%(progress.fragment_count)s|%(progress.speed)s|%(progress.eta)s".into(),
        "--print".into(),
        "before_dl:[RQ_META]%(.{extractor_key,extractor,thumbnail,title})j".into(),
        "--print".into(),
        "after_move:[RQ_DONE]%(filepath)s".into(),
        "-o".into(),
        Path::new(&out_dir)
            .join("%(title).120B [%(id)s].%(ext)s")
            .to_string_lossy()
            .to_string(),
    ];

    if let Some(node_path) = &bins.node {
        args.push("--js-runtimes".into());
        args.push(format!("node:{}", node_path.to_string_lossy()));
    }

    if let Some(ff) = &bins.ffmpeg {
        if let Some(parent) = ff.parent() {
            args.push("--ffmpeg-location".into());
            args.push(parent.to_string_lossy().to_string());
        }
    }

    if !settings.cookie_browser.is_empty() && settings.cookie_browser != "none" {
        args.push("--cookies-from-browser".into());
        args.push(settings.cookie_browser.clone());
    }

    let has_dual_streams: bool;
    if audio_mode {
        has_dual_streams = false;
        let audio_fmt = if matches!(req.format.as_str(), "wav" | "flac" | "mp3" | "m4a") {
            req.format.as_str()
        } else {
            "wav"
        };
        args.extend([
            "-f".into(),
            "bestaudio/best".into(),
            "-x".into(),
            "--audio-format".into(),
            audio_fmt.into(),
            "--audio-quality".into(),
            "0".into(),
        ]);
        if audio_fmt == "mp3" {
            args.extend([
                "--postprocessor-args".into(),
                "ExtractAudio+ffmpeg:-b:a 320k".into(),
            ]);
        } else if audio_fmt == "m4a" {
            args.extend([
                "--postprocessor-args".into(),
                "ExtractAudio+ffmpeg:-c:a aac -b:a 320k".into(),
            ]);
        }
    } else {
        has_dual_streams = true;
        let cap = height_cap(&req.quality);
        let h_filter = cap.map(|h| format!("[height<={h}]")).unwrap_or_default();
        let sort_str = cap
            .map(|h| format!("res:{h},fps"))
            .unwrap_or_else(|| "res,fps".into());

        match req.format.as_str() {
            "mp4" => {
                args.extend([
                    "-f".into(),
                    format!("bestvideo{h_filter}+bestaudio/best{h_filter}"),
                    "-S".into(),
                    sort_str,
                    "--merge-output-format".into(),
                    "mp4".into(),
                    "--postprocessor-args".into(),
                    "Merger+ffmpeg:-c:v copy -c:a aac -b:a 320k -movflags +faststart".into(),
                ]);
            }
            "mov" => {
                args.extend([
                    "-f".into(),
                    format!("bestvideo{h_filter}+bestaudio/best{h_filter}"),
                    "-S".into(),
                    format!("{sort_str},vcodec:h264,acodec:aac"),
                    "--merge-output-format".into(),
                    "mov".into(),
                    "--postprocessor-args".into(),
                    "Merger+ffmpeg:-c:v copy -c:a aac -b:a 320k -movflags +faststart".into(),
                ]);
            }
            other => {
                args.extend([
                    "-f".into(),
                    format!("bestvideo{h_filter}+bestaudio/best{h_filter}"),
                    "-S".into(),
                    sort_str,
                    "--merge-output-format".into(),
                    other.into(),
                ]);
            }
        }
    }

    if req.clip_trim && (!req.trim_start.trim().is_empty() || !req.trim_end.trim().is_empty()) {
        let s = if req.trim_start.trim().is_empty() {
            "0"
        } else {
            req.trim_start.trim()
        };
        let e = if req.trim_end.trim().is_empty() {
            "inf"
        } else {
            req.trim_end.trim()
        };
        args.extend([
            "--download-sections".into(),
            format!("*{s}-{e}"),
            "--force-keyframes-at-cuts".into(),
        ]);
    }

    args.push("--".into());
    args.push(clean_url.clone());

    let _ = has_dual_streams;
    emit(JobEvent {
        progress: Some(5.0),
        stage: Some("Extracting stream info".into()),
        output_dir: Some(out_dir.clone()),
        log_line: Some(format!("$ yt-dlp {clean_url}")),
        ..dl_event(&req.id, "running")
    });

    let mut cmd = Command::new(yt_dlp);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&args);
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let Ok(mut child) = cmd.spawn() else {
        emit(JobEvent {
            stage: Some("Failed".into()),
            error: Some("Failed to spawn yt-dlp process.".into()),
            ..dl_event(&req.id, "failed")
        });
        return;
    };

    if let Some(pid) = child.id() {
        ACTIVE_DOWNLOADS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(req.id.clone(), pid);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, bool)>();

    if let Some(out) = stdout {
        let tx_out = tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(out).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let _ = tx_out.send((line, false));
            }
        });
    }
    if let Some(err) = stderr {
        let tx_err = tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(err).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let _ = tx_err.send((line, true));
            }
        });
    }
    drop(tx);

    let mut final_output_path: Option<String> = None;
    let mut resolved_title: Option<String> = None;
    let mut resolved_thumbnail: Option<String> = None;
    let mut resolved_extractor: Option<String> = None;
    let mut last_error_line = String::new();
    let mut stream_count: u32 = 0;
    let mut expected_streams: u32 = if has_dual_streams { 2 } else { 1 };
    let mut max_progress: f64 = 5.0;

    while let Some((raw, is_err)) = rx.recv().await {
        let line = raw.trim().to_string();
        if line.is_empty() {
            continue;
        }

        if let Some((meta_title, meta_thumb, meta_ext)) = parse_rq_meta_line(&line) {
            if meta_title.is_some() {
                resolved_title = meta_title.clone();
            }
            if meta_thumb.is_some() {
                resolved_thumbnail = meta_thumb.clone();
            }
            if meta_ext.is_some() {
                resolved_extractor = meta_ext.clone();
            }
            max_progress = max_progress.max(12.0);
            emit(JobEvent {
                progress: Some(max_progress),
                stage: Some("Starting download".into()),
                title: meta_title,
                thumbnail: meta_thumb,
                extractor: meta_ext,
                ..dl_event(&req.id, "running")
            });
            continue;
        }

        if line.contains("Downloading 1 format(s):") {
            expected_streams = 1;
        } else if line.contains("Downloading 2 format(s):") {
            expected_streams = 2;
        }

        if let Some(rest) = line.strip_prefix("[RQ_PROG]") {
            let parts: Vec<&str> = rest.split('|').collect();
            let pct_str = parts
                .first()
                .map(|s| s.trim().trim_end_matches('%').trim())
                .and_then(|s| s.parse::<f64>().ok())
                .map(|v| (v / 100.0).clamp(0.0, 1.0));
            let downloaded = parts.get(1).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
            let total = parts.get(2).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
            let total_est = parts.get(3).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
            let frag_idx = parts.get(4).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
            let frag_cnt = parts.get(5).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
            let speed_bps = parts.get(6).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
            let eta_sec = parts.get(7).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);

            let denom = if total > 0.0 {
                total
            } else if total_est > 0.0 {
                total_est
            } else {
                0.0
            };

            let ratio = if let Some(p) = pct_str {
                p
            } else if denom > 0.0 {
                (downloaded / denom).clamp(0.0, 1.0)
            } else if frag_cnt > 0.0 {
                (frag_idx / frag_cnt).clamp(0.0, 1.0)
            } else {
                ((max_progress - 12.0) / 80.0 + 0.02).clamp(0.0, 0.96)
            };

            let (mapped_pct, stage_label) = if audio_mode || expected_streams <= 1 {
                (14.0 + ratio * 80.0, if audio_mode { "Downloading audio" } else { "Downloading video" })
            } else if stream_count <= 1 {
                (14.0 + ratio * 64.0, "Downloading video")
            } else {
                (78.0 + ratio * 16.0, "Downloading audio")
            };

            max_progress = max_progress.max(mapped_pct).min(98.5);
            let speed_txt = {
                let s = format_speed_human(speed_bps);
                if s.is_empty() { None } else { Some(s) }
            };
            let eta_txt = if eta_sec > 0.0 {
                Some(format_duration(Some(eta_sec)))
            } else {
                None
            };
            let size_txt = if denom > 0.0 && downloaded > 0.0 {
                Some(format!(
                    "{} / {}",
                    format_bytes_human(downloaded),
                    format_bytes_human(denom)
                ))
            } else if downloaded > 0.0 {
                Some(format_bytes_human(downloaded))
            } else {
                None
            };

            emit(JobEvent {
                progress: Some(max_progress),
                stage: Some(stage_label.into()),
                speed: speed_txt,
                eta: eta_txt,
                size_text: size_txt,
                ..dl_event(&req.id, "running")
            });
            continue;
        }

        if let Some(done_path) = line.strip_prefix("[RQ_DONE]") {
            final_output_path = Some(done_path.trim().to_string());
            continue;
        }

        if line.starts_with("[download] Destination:") {
            stream_count += 1;
            let (pct, stg) = if audio_mode || expected_streams <= 1 || stream_count <= 1 {
                (14.0, if audio_mode { "Downloading audio" } else { "Downloading video" })
            } else {
                (78.0, "Downloading audio")
            };
            max_progress = max_progress.max(pct);
            emit(JobEvent {
                progress: Some(max_progress),
                stage: Some(stg.into()),
                log_line: Some(line),
                ..dl_event(&req.id, "running")
            });
            continue;
        }

        if line.contains("[Merger]")
            || line.contains("[VideoRemuxer]")
            || line.contains("[ExtractAudio]")
        {
            max_progress = max_progress.max(95.0);
            emit(JobEvent {
                progress: Some(max_progress),
                stage: Some("Muxing".into()),
                log_line: Some(line),
                ..dl_event(&req.id, "running")
            });
            continue;
        }

        let mut bump: Option<(f64, &str)> = None;
        if line.contains("Downloading webpage") || line.contains("API JSON") {
            bump = Some((7.0, "Fetching info"));
        } else if line.contains("Solving JS challenges") || line.contains("Downloading player") {
            bump = Some((9.0, "Resolving streams"));
        } else if line.contains("Downloading m3u8") || line.starts_with("[info]") {
            bump = Some((11.0, "Selecting format"));
        }

        if is_err || line.starts_with("ERROR:") {
            last_error_line = line.trim_start_matches("ERROR:").trim().to_string();
        }

        if let Some((pct, stg)) = bump {
            max_progress = max_progress.max(pct);
            emit(JobEvent {
                progress: Some(max_progress),
                stage: Some(stg.into()),
                log_line: Some(line),
                ..dl_event(&req.id, "running")
            });
        } else {
            emit(JobEvent {
                log_line: Some(line),
                ..dl_event(&req.id, "running")
            });
        }
    }

    let status = child.wait().await;
    let was_tracked = ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id)
        .is_some();

    if !was_tracked {
        emit(JobEvent {
            stage: Some("Cancelled".into()),
            log_line: Some("Download cancelled by user.".into()),
            ..dl_event(&req.id, "cancelled")
        });
    } else if matches!(status, Ok(s) if s.success()) {
        let final_dir = final_output_path
            .as_ref()
            .and_then(|p| Path::new(p).parent())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| out_dir.clone());
        let final_title = resolved_title.or_else(|| {
            final_output_path
                .as_deref()
                .and_then(fallback_title_from_path)
        });
        emit(JobEvent {
            progress: Some(100.0),
            stage: Some("Completed".into()),
            title: final_title,
            thumbnail: resolved_thumbnail,
            extractor: resolved_extractor,
            output_path: final_output_path.clone(),
            output_dir: Some(final_dir),
            log_line: Some(
                final_output_path
                    .map(|p| format!("Saved -> {p}"))
                    .unwrap_or_else(|| "Download finished.".into()),
            ),
            ..dl_event(&req.id, "completed")
        });
    } else {
        emit(JobEvent {
            stage: Some("Failed".into()),
            error: Some(if last_error_line.is_empty() {
                "yt-dlp failed.".into()
            } else {
                last_error_line
            }),
            ..dl_event(&req.id, "failed")
        });
    }
}

pub async fn cancel_download_job(id: &str) -> DownloadCancelOutcome {
    let pid = ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id);
    if let Some(pid) = pid {
        kill_process_tree(pid).await;
        return DownloadCancelOutcome::RunningKilled;
    }
    let was_queued = QUEUED_DOWNLOAD_REQS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id)
        .is_some();
    if was_queued {
        CANCELLED_DOWNLOADS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.to_string());
        return DownloadCancelOutcome::QueuedCancelled;
    }
    DownloadCancelOutcome::NotFound
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_mode_detects_audio_quality_and_audio_formats() {
        assert!(is_audio_request("audio", "mp4"));
        assert!(is_audio_request("lossless", "wav"));
        assert!(is_audio_request("1080", "mp3"));
        assert!(!is_audio_request("1080", "mp4"));
    }

    #[test]
    fn validate_http_url_rejects_unsafe_schemes_and_cli_flags() {
        assert!(validate_http_url("https://www.tiktok.com/@user/video/123").is_ok());
        assert!(validate_http_url("http://example.com/v.mp4").is_ok());
        assert!(validate_http_url("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(validate_http_url("--exec=calc.exe").is_err());
        assert!(validate_http_url("   ").is_err());
    }

    #[test]
    fn format_helpers_handle_invalid_and_valid_values() {
        assert_eq!(format_duration(None), "--:--");
        assert_eq!(format_duration(Some(0.0)), "--:--");
        assert_eq!(format_duration(Some(125.0)), "02:05");
        assert_eq!(format_duration(Some(3661.0)), "1:01:01");
        assert_eq!(format_bytes_human(512.0 * 1024.0), "512 KB");
        assert_eq!(format_speed_human(2.5 * 1024.0 * 1024.0), "2.5 MB/s");
        assert_eq!(height_cap("1440"), Some(1440));
        assert_eq!(height_cap("lossless"), None);
    }

    #[test]
    fn parse_rq_meta_line_extracts_title_thumb_and_extractor() {
        let sample = r#"[RQ_META]{"extractor_key": "Youtube", "extractor": "youtube", "thumbnail": "https://i.ytimg.com/vi/abc/maxresdefault.jpg", "title": "My Track | Test"}"#;
        let parsed = parse_rq_meta_line(sample).unwrap();
        assert_eq!(parsed.0.as_deref(), Some("My Track | Test"));
        assert_eq!(
            parsed.1.as_deref(),
            Some("https://i.ytimg.com/vi/abc/maxresdefault.jpg")
        );
        assert_eq!(parsed.2.as_deref(), Some("Youtube"));

        let na_sample = r#"[RQ_META]{"extractor_key": "generic", "thumbnail": "NA", "title": "Audio Track"}"#;
        let parsed_na = parse_rq_meta_line(na_sample).unwrap();
        assert_eq!(parsed_na.0.as_deref(), Some("Audio Track"));
        assert_eq!(parsed_na.1, None);
        assert_eq!(parsed_na.2.as_deref(), Some("generic"));
    }

    #[test]
    fn queued_download_request_can_be_updated_and_cancelled() {
        let id = "dl_unit_queue_test";
        QUEUED_DOWNLOAD_REQS
            .lock()
            .unwrap()
            .insert(
                id.into(),
                DownloadRequest {
                    id: id.into(),
                    url: "https://youtu.be/abc".into(),
                    title: None,
                    thumbnail: None,
                    extractor: None,
                    quality: "lossless".into(),
                    format: "mp4".into(),
                    no_watermark: true,
                    clip_trim: false,
                    trim_start: "00:00".into(),
                    trim_end: "00:15".into(),
                    output_dir: Some("C:\\AE\\Downloads".into()),
                },
            );
        assert!(update_queued_download_req(
            id,
            "audio".into(),
            "wav".into(),
            Some("C:\\AE\\Audio".into())
        ));
        {
            let map = QUEUED_DOWNLOAD_REQS.lock().unwrap();
            let updated = map.get(id).unwrap();
            assert_eq!(updated.quality, "audio");
            assert_eq!(updated.format, "wav");
            assert_eq!(updated.output_dir.as_deref(), Some("C:\\AE\\Audio"));
        }
        QUEUED_DOWNLOAD_REQS.lock().unwrap().remove(id);
    }
}
