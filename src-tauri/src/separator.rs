use crate::binaries::{kill_process_tree, read_lossy_line, resolve_binaries, CREATE_NO_WINDOW};
use crate::models::{AppSettings, JobEvent, SeparationRequest};
use once_cell::sync::Lazy;
use serde_json::Value;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::BufReader;
use tokio::process::Command;

static ACTIVE_SEPARATIONS: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn staging_root_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("requiem_stems")
}

fn prune_staged_stems(keep: usize) {
    let root = staging_root_dir();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    let mut dirs: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.is_dir() {
                let mtime = e
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                Some((mtime, p))
            } else {
                None
            }
        })
        .collect();
    if dirs.len() <= keep {
        return;
    }
    dirs.sort_by_key(|(t, _)| *t);
    for (_, old_dir) in dirs.iter().take(dirs.len() - keep) {
        let _ = std::fs::remove_dir_all(old_dir);
    }
}

fn next_available_stem_path(out_dir: &std::path::Path, file_name: &str) -> std::path::PathBuf {
    let candidate = out_dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    let p = std::path::Path::new(file_name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("stem");
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
    for idx in 2..1000 {
        let numbered = if ext.is_empty() {
            format!("{stem} ({idx})")
        } else {
            format!("{stem} ({idx}).{ext}")
        };
        let next = out_dir.join(numbered);
        if !next.exists() {
            return next;
        }
    }
    out_dir.join(format!(
        "{stem}_{}.{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
        ext
    ))
}

pub async fn save_separated_stem(
    source_path: String,
    output_dir: String,
    target_format: String,
) -> Result<String, String> {
    let src = std::path::PathBuf::from(&source_path);
    if !src.is_file() {
        return Err("Separated stem file is no longer available on disk.".into());
    }
    let out_dir = std::path::PathBuf::from(&output_dir);
    std::fs::create_dir_all(&out_dir)
        .map_err(|e| format!("Failed to create output folder: {e}"))?;

    let target_ext = match target_format.trim().to_ascii_lowercase().as_str() {
        "mp3" => "mp3",
        _ => "wav",
    };
    let stem_base = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("stem")
        .to_string();
    let dest = next_available_stem_path(&out_dir, &format!("{stem_base}.{target_ext}"));

    let src_ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if src_ext == target_ext {
        tokio::fs::copy(&src, &dest)
            .await
            .map_err(|e| format!("Failed to save stem: {e}"))?;
        return Ok(dest.to_string_lossy().to_string());
    }

    let bins = resolve_binaries().await;
    let ffmpeg = bins
        .ffmpeg
        .ok_or_else(|| "FFmpeg binary not found for format conversion.".to_string())?;
    let mut cmd = Command::new(&ffmpeg);
    cmd.args(["-y", "-i", &source_path, "-ar", "48000"]);
    if target_ext == "mp3" {
        cmd.args(["-c:a", "libmp3lame", "-b:a", "320k"]);
    } else {
        cmd.args(["-c:a", "pcm_s24le"]);
    }
    cmd.arg(dest.to_string_lossy().as_ref());
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to run FFmpeg export: {e}"))?;
    if !out.status.success() || !dest.is_file() {
        let _ = std::fs::remove_file(&dest);
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(dest.to_string_lossy().to_string())
}

pub async fn run_separation_job<F>(req: SeparationRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    prune_staged_stems(3);
    let safe_id: String = req
        .id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let stage_dir = staging_root_dir().join(safe_id);
    let stage_dir_str = stage_dir.to_string_lossy().to_string();
    let _ = std::fs::create_dir_all(&stage_dir);

    let Some(python) = bins.python else {
        emit(JobEvent {
            id: req.id,
            kind: "separation".into(),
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
            error: Some("AI Vocal Engine (.venv) not found.".into()),
            log_line: None,
            ..Default::default()
        });
        return;
    };

    if !bins.worker_script.exists() {
        emit(JobEvent {
            id: req.id,
            kind: "separation".into(),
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
            error: Some("worker_separate.py not found.".into()),
            log_line: None,
            ..Default::default()
        });
        return;
    }

    emit(JobEvent {
        id: req.id.clone(),
        kind: "separation".into(),
        status: "running".into(),
        progress: Some(4.0),
        stage: Some("Spawning AI worker".into()),
        speed: None,
        eta: None,
        size_text: None,
        output_path: None,
        output_dir: None,
        vocals_path: None,
        instrumental_path: None,
            extra_json: None,
        error: None,
        log_line: Some(format!("Launching ephemeral AI worker ({})...", req.model)),
        ..Default::default()
    });

    let mut args = vec![
        "-u".into(),
        bins.worker_script.to_string_lossy().to_string(),
        "--input".into(),
        req.input_path.clone(),
        "--output-dir".into(),
        stage_dir_str.clone(),
        "--model".into(),
        req.model.clone(),
        "--quality".into(),
        "balanced".into(),
        "--format".into(),
        req.format.clone(),
        "--mode".into(),
        req.output_mode.clone(),
        "--gpu-mode".into(),
        settings.gpu_mode.clone(),
        "--models-dir".into(),
        bins.models_dir.to_string_lossy().to_string(),
        "--normalize".into(),
    ];

    if let Some(ff) = &bins.ffmpeg {
        if let Some(p) = ff.parent() {
            args.push("--ffmpeg-dir".into());
            args.push(p.to_string_lossy().to_string());
        }
    }

    let current_path = std::env::var("PATH").unwrap_or_default();
    let new_path = format!("{};{}", bins.bin_dir.to_string_lossy(), current_path);

    let mut cmd = Command::new(python);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&args);
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.env("PATH", new_path);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let Ok(mut child) = cmd.spawn() else {
        emit(JobEvent {
            id: req.id,
            kind: "separation".into(),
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
            error: Some("Failed to start separation worker.".into()),
            log_line: None,
            ..Default::default()
        });
        return;
    };

    if let Some(pid) = child.id() {
        ACTIVE_SEPARATIONS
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
            let mut r = BufReader::new(out);
            let mut buf = Vec::new();
            while let Some(line) = read_lossy_line(&mut r, &mut buf).await {
                let _ = tx_out.send((line, false));
            }
        });
    }
    if let Some(err) = stderr {
        let tx_err = tx.clone();
        tokio::spawn(async move {
            let mut r = BufReader::new(err);
            let mut buf = Vec::new();
            while let Some(line) = read_lossy_line(&mut r, &mut buf).await {
                let _ = tx_err.send((line, true));
            }
        });
    }
    drop(tx);

    let mut last_error = String::new();
    let mut finished_cleanly = false;

    while let Some((raw, is_err)) = rx.recv().await {
        let line = raw.trim().to_string();
        if line.is_empty() {
            continue;
        }

        if !is_err && line.starts_with('{') && line.ends_with('}') {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                match v["type"].as_str() {
                    Some("progress") => {
                        emit(JobEvent {
                            id: req.id.clone(),
                            kind: "separation".into(),
                            status: "running".into(),
                            progress: v["percent"].as_f64(),
                            stage: v["stage"].as_str().map(str::to_string),
                            log_line: v["message"].as_str().map(str::to_string),
                            ..Default::default()
                        });
                        continue;
                    }
                    Some("log") => {
                        emit(JobEvent {
                            id: req.id.clone(),
                            kind: "separation".into(),
                            status: "running".into(),
                            log_line: v["message"].as_str().map(str::to_string),
                            ..Default::default()
                        });
                        continue;
                    }
                    Some("done") => {
                        finished_cleanly = true;
                        let vocals = v["vocals"].as_str().map(str::to_string);
                        let inst = v["instrumental"].as_str().map(str::to_string);
                        emit(JobEvent {
                            id: req.id.clone(),
                            kind: "separation".into(),
                            status: "completed".into(),
                            progress: Some(100.0),
                            stage: Some("Ready to preview".into()),
                            speed: None,
                            eta: None,
                            size_text: None,
                            output_path: None,
                            output_dir: None,
                            vocals_path: vocals,
                            instrumental_path: inst,
                            extra_json: None,
                            error: None,
                            log_line: Some("Stems ready in preview. Save Vocals or Instrumental when ready.".into()),
                            ..Default::default()
                        });
                        continue;
                    }
                    Some("error") => {
                        last_error = v["message"].as_str().unwrap_or("Separation error").to_string();
                        continue;
                    }
                    _ => {}
                }
            }
        }

        if is_err && (line.contains("Error") || line.contains("Exception") || line.contains("Traceback")) {
            last_error = line.clone();
        }
        if !line.contains("%|") {
            emit(JobEvent {
                id: req.id.clone(),
                kind: "separation".into(),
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

    let _ = child.wait().await;
    let was_tracked = ACTIVE_SEPARATIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id)
        .is_some();

    if !was_tracked {
        emit(JobEvent {
            id: req.id,
            kind: "separation".into(),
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
            log_line: Some("Separation cancelled.".into()),
            ..Default::default()
        });
    } else if !finished_cleanly {
        emit(JobEvent {
            id: req.id,
            kind: "separation".into(),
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
            error: Some(if last_error.is_empty() {
                "Separation worker failed.".into()
            } else {
                last_error
            }),
            log_line: None,
            ..Default::default()
        });
    }
}

pub async fn cancel_separation_job(id: &str) -> bool {
    let pid = ACTIVE_SEPARATIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id);
    if let Some(pid) = pid {
        kill_process_tree(pid).await;
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn save_separated_stem_creates_dir_lazily_and_handles_collisions() {
        let base = std::env::temp_dir().join(format!("req_save_stem_test_{}", std::process::id()));
        let stage = base.join("stage");
        let out_dir = base.join("nested_output");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&stage).expect("stage dir");

        let src = stage.join("song [Vocals].wav");
        std::fs::write(&src, b"RIFF0000WAVEfmt ").expect("write src");

        assert!(!out_dir.exists());
        let saved1 = save_separated_stem(
            src.to_string_lossy().to_string(),
            out_dir.to_string_lossy().to_string(),
            "wav".into(),
        )
        .await
        .expect("first save");
        assert!(saved1.ends_with("song [Vocals].wav"));
        assert!(std::path::Path::new(&saved1).is_file());

        let saved2 = save_separated_stem(
            src.to_string_lossy().to_string(),
            out_dir.to_string_lossy().to_string(),
            "wav".into(),
        )
        .await
        .expect("second save");
        assert!(saved2.ends_with("song [Vocals] (2).wav"));
        assert!(std::path::Path::new(&saved2).is_file());

        let _ = std::fs::remove_dir_all(&base);
    }
}
