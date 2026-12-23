use crate::binaries::{get_engine_status, kill_process_tree, probe_media_file, resolve_binaries, CREATE_NO_WINDOW};
use crate::models::{AppSettings, ClipRequest, ConvertRequest, JobEvent};
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

static ACTIVE_FFMPEG: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn parse_ts(raw: &str) -> f64 {
    let clean = raw.trim();
    if let Ok(v) = clean.parse::<f64>() {
        return v.max(0.0);
    }
    let parts: Vec<f64> = clean
        .split(':')
        .filter_map(|p| p.parse::<f64>().ok())
        .collect();
    match parts.len() {
        2 => (parts[0] * 60.0 + parts[1]).max(0.0),
        3 => (parts[0] * 3600.0 + parts[1] * 60.0 + parts[2]).max(0.0),
        _ => 0.0,
    }
}

async fn run_ffmpeg_with_progress<F>(
    id: String,
    kind: &'static str,
    args: Vec<String>,
    total_duration: f64,
    out_file: String,
    out_dir: String,
    emit: F,
) where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let Some(ffmpeg) = bins.ffmpeg else {
        emit(JobEvent {
            id,
            kind: kind.into(),
            status: "failed".into(),
            progress: None,
            stage: Some("Failed".into()),
            speed: None,
            eta: None,
            size_text: None,
            output_path: None,
            output_dir: None,
            vocals_path: None,
            instrumental_path: None,
            extra_json: None,
            error: Some("FFmpeg binary is missing.".into()),
            log_line: None,
            ..Default::default()
        });
        return;
    };

    let mut full_args = vec!["-y".to_string(), "-progress".into(), "pipe:1".into(), "-nostats".into()];
    full_args.extend(args);

    emit(JobEvent {
        id: id.clone(),
        kind: kind.into(),
        status: "running".into(),
        progress: Some(2.0),
        stage: Some("Processing".into()),
        speed: None,
        eta: None,
        size_text: None,
        output_path: None,
        output_dir: Some(out_dir.clone()),
        vocals_path: None,
        instrumental_path: None,
            extra_json: None,
        error: None,
        log_line: Some(format!("$ ffmpeg -> {out_file}")),
        ..Default::default()
    });

    let mut cmd = Command::new(ffmpeg);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&full_args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let Ok(mut child) = cmd.spawn() else {
        emit(JobEvent {
            id,
            kind: kind.into(),
            status: "failed".into(),
            progress: None,
            stage: Some("Failed".into()),
            speed: None,
            eta: None,
            size_text: None,
            output_path: None,
            output_dir: None,
            vocals_path: None,
            instrumental_path: None,
            extra_json: None,
            error: Some("Failed to spawn FFmpeg.".into()),
            log_line: None,
            ..Default::default()
        });
        return;
    };

    if let Some(pid) = child.id() {
        ACTIVE_FFMPEG
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), pid);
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

    let mut last_err = String::new();
    let mut max_prog = 2.0_f64;

    while let Some((raw, is_err)) = rx.recv().await {
        let line = raw.trim().to_string();
        if line.is_empty() {
            continue;
        }
        if !is_err {
            if let Some(us_str) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = us_str.parse::<f64>() {
                    if total_duration > 0.0 {
                        let pct = ((us / 1_000_000.0) / total_duration * 100.0).clamp(2.0, 99.0);
                        if pct > max_prog + 0.4 {
                            max_prog = pct;
                            emit(JobEvent {
                                id: id.clone(),
                                kind: kind.into(),
                                status: "running".into(),
                                progress: Some(max_prog),
                                stage: Some("Encoding".into()),
                                speed: None,
                                eta: None,
                                size_text: None,
                                output_path: None,
                                output_dir: None,
                                vocals_path: None,
                                instrumental_path: None,
            extra_json: None,
                                error: None,
                                log_line: None,
                                ..Default::default()
                            });
                        }
                    }
                }
            }
        } else {
            last_err = line.clone();
            emit(JobEvent {
                id: id.clone(),
                kind: kind.into(),
                status: "running".into(),
                progress: None,
                stage: None,
                speed: None,
                eta: None,
                size_text: None,
                output_path: None,
                output_dir: None,
                vocals_path: None,
                instrumental_path: None,
            extra_json: None,
                error: None,
                log_line: Some(line),
                ..Default::default()
            });
        }
    }

    let status = child.wait().await;
    let was_tracked = ACTIVE_FFMPEG
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id)
        .is_some();

    if !was_tracked {
        emit(JobEvent {
            id,
            kind: kind.into(),
            status: "cancelled".into(),
            progress: None,
            stage: Some("Cancelled".into()),
            speed: None,
            eta: None,
            size_text: None,
            output_path: None,
            output_dir: None,
            vocals_path: None,
            instrumental_path: None,
            extra_json: None,
            error: None,
            log_line: Some("Cancelled by user.".into()),
            ..Default::default()
        });
    } else if matches!(status, Ok(s) if s.success()) {
        emit(JobEvent {
            id,
            kind: kind.into(),
            status: "completed".into(),
            progress: Some(100.0),
            stage: Some("Completed".into()),
            speed: None,
            eta: None,
            size_text: None,
            output_path: Some(out_file.clone()),
            output_dir: Some(out_dir),
            vocals_path: None,
            instrumental_path: None,
            extra_json: None,
            error: None,
            log_line: Some(format!("Saved -> {out_file}")),
            ..Default::default()
        });
    } else {
        emit(JobEvent {
            id,
            kind: kind.into(),
            status: "failed".into(),
            progress: None,
            stage: Some("Failed".into()),
            speed: None,
            eta: None,
            size_text: None,
            output_path: None,
            output_dir: None,
            vocals_path: None,
            instrumental_path: None,
            extra_json: None,
            error: Some(if last_err.is_empty() {
                "FFmpeg processing failed.".into()
            } else {
                last_err
            }),
            log_line: None,
            ..Default::default()
        });
    }
}

pub async fn run_convert_job<F>(req: ConvertRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let out_dir = req.output_dir.clone().unwrap_or_else(|| settings.converter_dir.clone());
    let _ = std::fs::create_dir_all(&out_dir);

    let probe = probe_media_file(req.input_path.clone()).await.ok();
    let total_dur = probe.map(|p| p.duration).unwrap_or(0.0);
    let eng = get_engine_status().await;
    let use_nvenc = eng.nvenc_ready && settings.gpu_mode != "cpu";

    let stem = Path::new(&req.input_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "converted".into());

    let (ext, tag) = match req.preset.as_str() {
        "mp4_hevc" => ("mp4", "HEVC"),
        "prores" => ("mov", "ProRes"),
        "wav" => ("wav", "Audio"),
        "mp3" => ("mp3", "Audio"),
        _ => ("mp4", "H264"),
    };

    let out_file = Path::new(&out_dir)
        .join(format!("{stem} [{tag}].{ext}"))
        .to_string_lossy()
        .to_string();

    let mut args: Vec<String> = vec!["-i".into(), req.input_path.clone()];

    if req.preset == "wav" {
        args.extend(["-vn".into(), "-ar".into(), "48000".into(), "-c:a".into(), "pcm_s24le".into()]);
    } else if req.preset == "mp3" {
        args.extend(["-vn".into(), "-c:a".into(), "libmp3lame".into(), "-b:a".into(), "320k".into()]);
    } else {
        let mut vf_parts: Vec<String> = Vec::new();
        if req.resolution == "1080" {
            vf_parts.push("scale=-2:1080".into());
        } else if req.resolution == "720" {
            vf_parts.push("scale=-2:720".into());
        }
        if !vf_parts.is_empty() {
            args.extend(["-vf".into(), vf_parts.join(",")]);
        }
        if req.fps == "60" || req.fps == "30" {
            args.extend(["-r".into(), req.fps.clone()]);
        }

        match req.preset.as_str() {
            "mp4_hevc" => {
                if use_nvenc {
                    args.extend(["-c:v".into(), "hevc_nvenc".into(), "-preset".into(), "p5".into(), "-cq".into(), "19".into()]);
                } else {
                    args.extend(["-c:v".into(), "libx265".into(), "-crf".into(), "18".into(), "-preset".into(), "medium".into()]);
                }
                args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "320k".into(), "-movflags".into(), "+faststart".into()]);
            }
            "prores" => {
                args.extend([
                    "-c:v".into(), "prores_ks".into(), "-profile:v".into(), "2".into(), "-pix_fmt".into(), "yuv422p10le".into(),
                    "-c:a".into(), "pcm_s24le".into(),
                ]);
            }
            _ => {
                if use_nvenc {
                    args.extend(["-c:v".into(), "h264_nvenc".into(), "-preset".into(), "p5".into(), "-cq".into(), "17".into()]);
                } else {
                    args.extend(["-c:v".into(), "libx264".into(), "-crf".into(), "16".into(), "-preset".into(), "medium".into()]);
                }
                args.extend(["-pix_fmt".into(), "yuv420p".into(), "-c:a".into(), "aac".into(), "-b:a".into(), "320k".into(), "-movflags".into(), "+faststart".into()]);
            }
        }
    }

    args.push(out_file.clone());
    run_ffmpeg_with_progress(req.id, "convert", args, total_dur, out_file, out_dir, emit).await;
}

pub async fn run_clip_job<F>(req: ClipRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let out_dir = req.output_dir.clone().unwrap_or_else(|| settings.clipper_dir.clone());
    let _ = std::fs::create_dir_all(&out_dir);

    let start_sec = parse_ts(&req.trim_start);
    let end_sec = parse_ts(&req.trim_end);
    let span = if end_sec > start_sec { end_sec - start_sec } else { 0.0 };
    let speed_val = req.speed.parse::<f64>().unwrap_or(1.0).clamp(0.25, 4.0);
    let effective_dur = if span > 0.0 { span / speed_val } else { 0.0 };

    let stem = Path::new(&req.input_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "clip".into());

    let out_file = Path::new(&out_dir)
        .join(format!("{stem} [Clip].mp4"))
        .to_string_lossy()
        .to_string();

    let eng = get_engine_status().await;
    let use_nvenc = eng.nvenc_ready && settings.gpu_mode != "cpu";
    let needs_reencode = req.mode == "accurate" || (speed_val - 1.0).abs() > 0.01;

    let mut args: Vec<String> = Vec::new();
    if start_sec > 0.0 {
        args.extend(["-ss".into(), format!("{start_sec:.3}")]);
    }
    args.extend(["-i".into(), req.input_path.clone()]);

    let has_replace_audio = if req.audio_mode == "replace" {
        if let Some(audio_path) = req.replace_audio_path.as_ref().filter(|p| !p.is_empty()) {
            args.extend(["-i".into(), audio_path.clone()]);
            true
        } else {
            false
        }
    } else {
        false
    };

    if span > 0.0 {
        args.extend(["-t".into(), format!("{span:.3}")]);
    }

    if !needs_reencode && !has_replace_audio {
        args.extend(["-c:v".into(), "copy".into()]);
        if req.audio_mode == "mute" {
            args.push("-an".into());
        } else {
            args.extend(["-c:a".into(), "copy".into()]);
        }
    } else {
        if needs_reencode {
            if (speed_val - 1.0).abs() > 0.01 {
                args.extend(["-vf".into(), format!("setpts=PTS/{speed_val:.4}")]);
            }
            if use_nvenc {
                args.extend(["-c:v".into(), "h264_nvenc".into(), "-preset".into(), "p5".into(), "-cq".into(), "17".into()]);
            } else {
                args.extend(["-c:v".into(), "libx264".into(), "-crf".into(), "16".into(), "-preset".into(), "medium".into()]);
            }
            args.extend(["-pix_fmt".into(), "yuv420p".into()]);
        } else {
            args.extend(["-c:v".into(), "copy".into()]);
        }

        if req.audio_mode == "mute" {
            args.push("-an".into());
        } else if has_replace_audio {
            args.extend([
                "-map".into(), "0:v:0".into(),
                "-map".into(), "1:a:0".into(),
                "-c:a".into(), "aac".into(),
                "-b:a".into(), "320k".into(),
                "-shortest".into(),
            ]);
        } else {
            if (speed_val - 1.0).abs() > 0.01 {
                args.extend(["-af".into(), format!("atempo={speed_val:.4}")]);
            }
            args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "320k".into()]);
        }
    }

    args.extend(["-movflags".into(), "+faststart".into(), out_file.clone()]);
    run_ffmpeg_with_progress(req.id, "clip", args, effective_dur, out_file, out_dir, emit).await;
}

pub async fn cancel_ffmpeg_job(id: &str) -> bool {
    let pid = ACTIVE_FFMPEG
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id);
    if let Some(pid) = pid {
        kill_process_tree(pid).await;
        return true;
    }
    false
}
