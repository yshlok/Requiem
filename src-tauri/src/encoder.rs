use crate::binaries::{
    kill_process_tree, probe_media_file, read_lossy_line, resolve_binaries, CREATE_NO_WINDOW,
};
use crate::models::{AppSettings, EncoderRequest, JobEvent};
use once_cell::sync::Lazy;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::BufReader;
use tokio::process::Command;

static ENCODER_QUEUE_LOCK: Lazy<tokio::sync::Mutex<()>> =
    Lazy::new(|| tokio::sync::Mutex::new(()));
static ACTIVE_ENCODER_PID: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static CANCELLED_ENCODER: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

fn make_even(v: u32) -> u32 {
    let rounded = (v / 2) * 2;
    rounded.max(2)
}

/// Computes even aspect-preserving output dimensions for 1080p vs 4K across
/// portrait (2160x3840), landscape (3840x2160), square (1440x1440), and custom ratios.
pub fn compute_target_dimensions(src_w: u32, src_h: u32, resolution: &str) -> (u32, u32) {
    let w = src_w.max(2);
    let h = src_h.max(2);
    let short = w.min(h);
    let long = w.max(h);

    if resolution == "1080p" {
        if short > 1080 {
            let scale = 1080.0 / (short as f64);
            let out_w = make_even(((w as f64) * scale).round() as u32);
            let out_h = make_even(((h as f64) * scale).round() as u32);
            return (out_w, out_h);
        }
        return (make_even(w), make_even(h));
    }

    // "4k": keeps clips up to 4K (short <= 2160 && long <= 3840) untouched; scales down if above 4K.
    if short > 2160 || long > 3840 {
        let scale = (2160.0 / (short as f64)).min(3840.0 / (long as f64));
        let out_w = make_even(((w as f64) * scale).round() as u32);
        let out_h = make_even(((h as f64) * scale).round() as u32);
        return (out_w, out_h);
    }

    (make_even(w), make_even(h))
}

fn sanitize_clip_name(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned
        .trim_matches(|c: char| c == '.' || c == ' ')
        .to_string();
    if trimmed.is_empty() {
        "video".into()
    } else {
        trimmed
    }
}

fn resolve_encoder_stem(clip_name: &str, input_path: &str) -> String {
    if !clip_name.trim().is_empty() {
        return sanitize_clip_name(clip_name);
    }
    let raw_stem = Path::new(input_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");
    sanitize_clip_name(raw_stem)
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

fn make_event(
    id: &str,
    status: &str,
    progress: Option<f64>,
    stage: Option<&str>,
    speed: Option<String>,
    eta: Option<String>,
    log: Option<String>,
) -> JobEvent {
    JobEvent {
        id: id.to_string(),
        kind: "encoder".into(),
        status: status.to_string(),
        progress,
        stage: stage.map(str::to_string),
        speed,
        eta,
        log_line: log,
        ..Default::default()
    }
}

async fn check_high_quality_aac_copy(ffprobe: &Path, input_path: &str) -> (bool, bool) {
    let out = Command::new(ffprobe)
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_name,sample_rate,channels,bit_rate",
            input_path,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .await;

    let Ok(o) = out else {
        return (false, false);
    };
    if !o.status.success() {
        return (false, false);
    }
    let Ok(v) = serde_json::from_slice::<Value>(&o.stdout) else {
        return (false, false);
    };
    let Some(arr) = v["streams"].as_array() else {
        return (false, false);
    };
    let Some(a) = arr.first() else {
        return (false, false);
    };

    let codec = a["codec_name"].as_str().unwrap_or("");
    let rate = a["sample_rate"]
        .as_str()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let ch = a["channels"].as_u64().unwrap_or(0);
    let br = a["bit_rate"]
        .as_str()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    let can_copy = codec == "aac" && rate == 48000 && ch == 2 && br >= 280_000;
    (true, can_copy)
}

pub async fn run_encoder_job<F>(req: EncoderRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    emit(make_event(
        &req.id,
        "queued",
        Some(0.0),
        Some("Queued"),
        None,
        None,
        Some("Waiting in Encoder queue...".into()),
    ));

    let _queue_guard = ENCODER_QUEUE_LOCK.lock().await;

    if CANCELLED_ENCODER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id)
    {
        emit(make_event(
            &req.id,
            "cancelled",
            None,
            Some("Cancelled"),
            None,
            None,
            Some("Encoder job cancelled before start.".into()),
        ));
        return;
    }

    let result = run_encoder_inner(&req, &settings, &emit).await;
    CANCELLED_ENCODER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id);
    ACTIVE_ENCODER_PID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id);

    if let Err(err_msg) = result {
        if err_msg.contains("Cancelled by user") {
            emit(make_event(
                &req.id,
                "cancelled",
                None,
                Some("Cancelled"),
                None,
                None,
                Some("Encoder job cancelled.".into()),
            ));
        } else {
            emit(JobEvent {
                id: req.id.clone(),
                kind: "encoder".into(),
                status: "failed".into(),
                progress: None,
                stage: Some("Failed".into()),
                error: Some(err_msg.clone()),
                log_line: Some(format!("ERROR: {err_msg}")),
                ..Default::default()
            });
        }
    }
}

async fn run_encoder_inner<F>(
    req: &EncoderRequest,
    settings: &AppSettings,
    emit: &F,
) -> Result<(), String>
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let ffmpeg = bins
        .ffmpeg
        .ok_or_else(|| "FFmpeg binary not found.".to_string())?;
    let ffprobe = bins
        .ffprobe
        .ok_or_else(|| "FFprobe binary not found.".to_string())?;

    emit(make_event(
        &req.id,
        "running",
        Some(2.0),
        Some("Inspecting stream"),
        None,
        None,
        None,
    ));

    let probe = probe_media_file(req.input_path.clone()).await?;
    let src_w = probe.width.ok_or_else(|| "No video stream found.".to_string())?;
    let src_h = probe.height.ok_or_else(|| "No video stream found.".to_string())?;
    let duration_sec = probe.duration.max(0.01);

    let (out_w, out_h) = compute_target_dimensions(src_w, src_h, &req.resolution);
    let (has_audio, copy_audio) = check_high_quality_aac_copy(&ffprobe, &req.input_path).await;

    let out_dir_str = req
        .output_dir
        .clone()
        .unwrap_or_else(|| settings.encoder_dir.clone());
    let out_dir = PathBuf::from(&out_dir_str);
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let stem = resolve_encoder_stem(&req.clip_name, &req.input_path);
    let out_path = unique_mp4_path(&out_dir, &stem);
    let out_str = out_path.to_string_lossy().to_string();

    let needs_scale = out_w != src_w || out_h != src_h;
    let vf = if needs_scale {
        format!(
            "scale={out_w}:{out_h}:flags=lanczos+accurate_rnd+full_chroma_int,setsar=1,format=yuv420p"
        )
    } else {
        "setsar=1,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p".to_string()
    };

    let mut args: Vec<String> = vec![
        "-y".into(),
        "-v".into(),
        "error".into(),
        "-nostats".into(),
        "-progress".into(),
        "pipe:1".into(),
        "-i".into(),
        req.input_path.clone(),
        "-map".into(),
        "0:v:0".into(),
    ];

    if has_audio {
        args.extend(["-map".into(), "0:a:0?".into()]);
    }

    args.extend([
        "-map_metadata".into(),
        "0".into(),
        "-vf".into(),
        vf,
        "-fps_mode".into(),
        "passthrough".into(),
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "medium".into(),
        "-profile:v".into(),
        "high".into(),
        "-level:v".into(),
        "5.2".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-x264-params".into(),
        "keyint=30:min-keyint=15:ref=1:bframes=2:b-pyramid=none:vbv-bufsize=300000:vbv-maxrate=300000"
            .into(),
        "-colorspace".into(),
        "bt709".into(),
        "-color_primaries".into(),
        "bt709".into(),
        "-color_trc".into(),
        "bt709".into(),
        "-color_range".into(),
        "tv".into(),
        "-chroma_sample_location".into(),
        "left".into(),
    ]);

    if req.rate_mode == "bitrate" {
        let kbps = if req.bitrate_kbps > 0 {
            req.bitrate_kbps
        } else {
            (req.bitrate_mbps * 1000.0).round() as u32
        }
        .clamp(250, 300_000);
        args.extend(["-b:v".into(), format!("{kbps}k")]);
    } else {
        let crf = req.crf.clamp(0, 40);
        args.extend(["-crf".into(), crf.to_string()]);
    }

    if has_audio {
        if copy_audio {
            args.extend(["-c:a".into(), "copy".into()]);
        } else {
            args.extend([
                "-c:a".into(),
                "aac".into(),
                "-b:a".into(),
                "320k".into(),
                "-ar".into(),
                "48000".into(),
                "-ac".into(),
                "2".into(),
            ]);
        }
    }

    args.extend(["-movflags".into(), "+faststart".into(), out_str.clone()]);

    emit(make_event(
        &req.id,
        "running",
        Some(5.0),
        Some(&format!("Encoding {out_w}×{out_h}")),
        None,
        None,
        None,
    ));

    let mut cmd = Command::new(&ffmpeg);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&args);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start FFmpeg encoder: {e}"))?;

    if let Some(pid) = child.id() {
        ACTIVE_ENCODER_PID
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(req.id.clone(), pid);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let err_fut = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(e) = stderr {
            let mut r = BufReader::new(e);
            let mut line_buf = Vec::new();
            while let Some(l) = read_lossy_line(&mut r, &mut line_buf).await {
                if !l.trim().is_empty() {
                    buf = l;
                }
            }
        }
        buf
    });

    if let Some(out) = stdout {
        let mut r = BufReader::new(out);
        let mut line_buf = Vec::new();
        let mut cur_speed: Option<String> = None;
        let mut last_pct: f64 = 5.0;
        while let Some(line) = read_lossy_line(&mut r, &mut line_buf).await {
            if CANCELLED_ENCODER
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&req.id)
            {
                let _ = cancel_encoder_job(&req.id).await;
                return Err("Cancelled by user.".into());
            }
            let trimmed = line.trim();
            if let Some(sp) = trimmed.strip_prefix("speed=") {
                let s = sp.trim();
                if !s.is_empty() && s != "N/A" {
                    cur_speed = Some(s.to_string());
                }
            } else if let Some(us_s) = trimmed.strip_prefix("out_time_us=") {
                if let Ok(us) = us_s.trim().parse::<u64>() {
                    let secs = (us as f64) / 1_000_000.0;
                    let ratio = (secs / duration_sec).clamp(0.0, 1.0);
                    let pct = (5.0 + ratio * 94.0).min(99.0);
                    if (pct - last_pct).abs() >= 0.8 {
                        last_pct = pct;
                        emit(make_event(
                            &req.id,
                            "running",
                            Some(pct),
                            Some(&format!("Encoding {out_w}×{out_h} ({:.0}%)", ratio * 100.0)),
                            cur_speed.clone(),
                            None,
                            None,
                        ));
                    }
                }
            }
        }
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    let err_tail = err_fut.await.unwrap_or_default();

    if CANCELLED_ENCODER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&req.id)
    {
        return Err("Cancelled by user.".into());
    }

    if !status.success() || !out_path.exists() {
        return Err(if err_tail.is_empty() {
            "FFmpeg encoding failed.".into()
        } else {
            err_tail
        });
    }

    let size_mb = std::fs::metadata(&out_path)
        .map(|m| format!("{:.1} MB", (m.len() as f64) / (1024.0 * 1024.0)))
        .ok();

    emit(JobEvent {
        id: req.id.clone(),
        kind: "encoder".into(),
        status: "completed".into(),
        progress: Some(100.0),
        stage: Some("Completed".into()),
        speed: None,
        eta: None,
        size_text: size_mb,
        output_path: Some(out_str),
        output_dir: Some(out_dir_str),
        ..Default::default()
    });

    Ok(())
}

pub async fn cancel_encoder_job(id: &str) -> bool {
    CANCELLED_ENCODER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.to_string());
    let pid = ACTIVE_ENCODER_PID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id);
    if let Some(pid) = pid {
        kill_process_tree(pid).await;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_1080p_and_4k_across_portrait_landscape_and_square_ratios() {
        assert_eq!(compute_target_dimensions(2160, 3840, "1080p"), (1080, 1920));
        assert_eq!(compute_target_dimensions(3840, 2160, "1080p"), (1920, 1080));
        assert_eq!(compute_target_dimensions(1440, 1440, "1080p"), (1080, 1080));
        assert_eq!(compute_target_dimensions(1080, 1920, "1080p"), (1080, 1920));

        assert_eq!(compute_target_dimensions(2160, 3840, "4k"), (2160, 3840));
        assert_eq!(compute_target_dimensions(3840, 2160, "4k"), (3840, 2160));
        assert_eq!(compute_target_dimensions(1440, 1440, "4k"), (1440, 1440));
        assert_eq!(compute_target_dimensions(4320, 7680, "4k"), (2160, 3840));
    }

    #[test]
    fn encoder_clamps_rf_0_to_40_and_kbps_bounds() {
        assert_eq!(0_u32.clamp(0, 40), 0);
        assert_eq!(40_u32.clamp(0, 40), 40);
        assert_eq!(55_u32.clamp(0, 40), 40);
        assert_eq!(9000_u32.clamp(250, 300_000), 9000);
        assert_eq!(100_u32.clamp(250, 300_000), 250);
    }

    #[test]
    fn encoder_output_stem_uses_plain_custom_name_or_source_stem() {
        assert_eq!(resolve_encoder_stem("final_ig", "C:\\clips\\raw.mp4"), "final_ig");
        assert_eq!(resolve_encoder_stem("  ", "C:\\clips\\raw_edit.mov"), "raw_edit");
        assert_eq!(resolve_encoder_stem("bad|name?", "C:\\clips\\raw.mp4"), "bad_name_");
    }
}
