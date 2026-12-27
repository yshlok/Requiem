use crate::binaries::{kill_process_tree, read_lossy_line, resolve_binaries, CREATE_NO_WINDOW};
use crate::models::{AppSettings, JobEvent, PatcherRequest};
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::BufReader;
use tokio::process::Command;

static PATCHER_QUEUE_LOCK: Lazy<tokio::sync::Mutex<()>> =
    Lazy::new(|| tokio::sync::Mutex::new(()));
static ACTIVE_PATCHER_PID: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static CANCELLED_PATCHER: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

fn make_event(
    id: &str,
    status: &str,
    progress: Option<f64>,
    stage: Option<&str>,
    log: Option<String>,
) -> JobEvent {
    JobEvent {
        id: id.to_string(),
        kind: "patcher".into(),
        status: status.to_string(),
        progress,
        stage: stage.map(str::to_string),
        log_line: log,
        ..Default::default()
    }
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

fn resolve_patcher_stem(clip_name: &str, input_path: &str) -> String {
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

pub async fn run_patcher_job<F>(req: PatcherRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    emit(make_event(
        &req.id,
        "queued",
        Some(0.0),
        Some("Queued"),
        Some("Waiting in Patcher queue...".into()),
    ));

    let _queue_guard = PATCHER_QUEUE_LOCK.lock().await;

    if CANCELLED_PATCHER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id)
    {
        emit(make_event(
            &req.id,
            "cancelled",
            None,
            Some("Cancelled"),
            Some("Patcher job cancelled before start.".into()),
        ));
        return;
    }

    let result = run_patcher_inner(&req, &settings, &emit).await;
    CANCELLED_PATCHER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.id);
    ACTIVE_PATCHER_PID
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
                Some("Patcher job cancelled.".into()),
            ));
        } else {
            emit(JobEvent {
                id: req.id.clone(),
                kind: "patcher".into(),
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

async fn run_patcher_inner<F>(
    req: &PatcherRequest,
    settings: &AppSettings,
    emit: &F,
) -> Result<(), String>
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let python = bins
        .python
        .ok_or_else(|| "Python runtime (.venv) not found.".to_string())?;
    let ffmpeg = bins
        .ffmpeg
        .ok_or_else(|| "FFmpeg binary not found.".to_string())?;
    let ffprobe = bins
        .ffprobe
        .ok_or_else(|| "FFprobe binary not found.".to_string())?;

    let worker_script = crate::binaries::get_engine_root().join("worker_patcher.py");
    if !worker_script.exists() {
        return Err("engine/worker_patcher.py not found.".into());
    }

    let out_dir_str = req
        .output_dir
        .clone()
        .unwrap_or_else(|| settings.patcher_dir.clone());
    let out_dir = PathBuf::from(&out_dir_str);
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let stem = resolve_patcher_stem(&req.clip_name, &req.input_path);
    let output_target = unique_mp4_path(&out_dir, &stem);
    let out_str = output_target.to_string_lossy().to_string();

    emit(make_event(
        &req.id,
        "running",
        Some(4.0),
        Some("Starting patcher"),
        Some(format!("Launching TikTok Patcher ({})...", req.mode)),
    ));

    let mut cmd = Command::new(python);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.args([
        "-u",
        worker_script.to_string_lossy().as_ref(),
        "--input",
        &req.input_path,
        "--output",
        &out_str,
        "--mode",
        &req.mode,
        "--hdr-strength",
        &req.hdr_strength,
        "--ffmpeg-bin",
        ffmpeg.to_string_lossy().as_ref(),
        "--ffprobe-bin",
        ffprobe.to_string_lossy().as_ref(),
    ]);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start worker_patcher.py: {e}"))?;
    if let Some(pid) = child.id() {
        ACTIVE_PATCHER_PID
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(req.id.clone(), pid);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let err_fut = tokio::spawn(async move {
        let mut lines = Vec::new();
        if let Some(e) = stderr {
            let mut r = BufReader::new(e);
            let mut buf = Vec::new();
            while let Some(l) = read_lossy_line(&mut r, &mut buf).await {
                lines.push(l);
            }
        }
        lines
    });

    if let Some(out) = stdout {
        let mut r = BufReader::new(out);
        let mut buf = Vec::new();
        while let Some(line) = read_lossy_line(&mut r, &mut buf).await {
            if CANCELLED_PATCHER
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&req.id)
            {
                let _ = cancel_patcher_job(&req.id).await;
                return Err("Cancelled by user.".into());
            }
            if let Some(rest) = line.strip_prefix("[PROGRESS]") {
                let parts: Vec<&str> = rest.splitn(3, '|').collect();
                let pct = parts
                    .first()
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .unwrap_or(0.0);
                let stage_txt = parts.get(1).map(|s| s.trim()).unwrap_or("Patching");
                let msg_txt = parts.get(2).map(|s| s.trim()).unwrap_or("");
                emit(make_event(
                    &req.id,
                    "running",
                    Some(pct.clamp(0.0, 99.0)),
                    Some(stage_txt),
                    if msg_txt.is_empty() {
                        None
                    } else {
                        Some(msg_txt.to_string())
                    },
                ));
            }
        }
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    let err_lines = err_fut.await.unwrap_or_default();

    if CANCELLED_PATCHER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&req.id)
    {
        return Err("Cancelled by user.".into());
    }

    if !status.success() || !output_target.exists() {
        let cleaned = err_lines
            .into_iter()
            .filter(|l| !l.trim().is_empty())
            .map(|l| l.strip_prefix("ERROR:").unwrap_or(&l).trim().to_string())
            .collect::<Vec<_>>();
        let msg = cleaned
            .last()
            .cloned()
            .unwrap_or_else(|| "Patcher failed.".into());
        return Err(msg);
    }

    emit(JobEvent {
        id: req.id.clone(),
        kind: "patcher".into(),
        status: "completed".into(),
        progress: Some(100.0),
        stage: Some("Completed".into()),
        output_path: Some(out_str.clone()),
        output_dir: Some(out_dir_str),
        log_line: Some(format!("Saved -> {out_str}")),
        ..Default::default()
    });

    Ok(())
}

pub async fn cancel_patcher_job(id: &str) -> bool {
    CANCELLED_PATCHER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.to_string());
    let pid = ACTIVE_PATCHER_PID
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
    fn patcher_output_stem_uses_plain_custom_name_or_source_stem() {
        assert_eq!(resolve_patcher_stem("s3_clean", "C:\\clips\\raw.mp4"), "s3_clean");
        assert_eq!(resolve_patcher_stem("", "C:\\clips\\my clip.mov"), "my clip");
        assert_eq!(resolve_patcher_stem("a:b/c*?", "C:\\clips\\raw.mp4"), "a_b_c__");
    }
}
