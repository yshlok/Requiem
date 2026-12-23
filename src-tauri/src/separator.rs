use crate::binaries::{kill_process_tree, resolve_binaries, CREATE_NO_WINDOW};
use crate::models::{AppSettings, JobEvent, SeparationRequest};
use once_cell::sync::Lazy;
use serde_json::Value;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

static ACTIVE_SEPARATIONS: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

pub async fn run_separation_job<F>(req: SeparationRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let out_dir = req
        .output_dir
        .clone()
        .unwrap_or_else(|| settings.separation_dir.clone());
    let _ = std::fs::create_dir_all(&out_dir);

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
        output_dir: Some(out_dir.clone()),
        vocals_path: None,
        instrumental_path: None,
            extra_json: None,
        error: None,
        log_line: Some(format!("Launching ephemeral AI worker ({})...", req.model)),
    });

    let mut args = vec![
        "-u".into(),
        bins.worker_script.to_string_lossy().to_string(),
        "--input".into(),
        req.input_path.clone(),
        "--output-dir".into(),
        out_dir.clone(),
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
    cmd.env("PATH", new_path);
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
                            speed: None,
                            eta: None,
                            size_text: None,
                            output_path: None,
                            output_dir: None,
                            vocals_path: None,
                            instrumental_path: None,
            extra_json: None,
                            error: None,
                            log_line: v["message"].as_str().map(str::to_string),
                        });
                        continue;
                    }
                    Some("log") => {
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
                            log_line: v["message"].as_str().map(str::to_string),
                        });
                        continue;
                    }
                    Some("done") => {
                        finished_cleanly = true;
                        let vocals = v["vocals"].as_str().map(str::to_string);
                        let inst = v["instrumental"].as_str().map(str::to_string);
                        let main_out = vocals.clone().or_else(|| inst.clone());
                        emit(JobEvent {
                            id: req.id.clone(),
                            kind: "separation".into(),
                            status: "completed".into(),
                            progress: Some(100.0),
                            stage: Some("Completed (worker unloaded)".into()),
                            speed: None,
                            eta: None,
                            size_text: None,
                            output_path: main_out,
                            output_dir: Some(out_dir.clone()),
                            vocals_path: vocals,
                            instrumental_path: inst,
                            extra_json: None,
                            error: None,
                            log_line: Some("Separation complete. Worker unloaded cleanly (0 MB idle RAM/VRAM).".into()),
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
