use crate::binaries::{get_engine_root, kill_process_tree, resolve_binaries, CREATE_NO_WINDOW};
use crate::models::{
    AnalyzerRequest, AppSettings, AutoCutRequest, BgRemoverRequest, CaptionsRequest, JobEvent,
    VoiceProfile, VoiceStudioRequest,
};
use crate::settings::voices_dir;
use once_cell::sync::Lazy;
use serde_json::Value;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

static ACTIVE_STUDIO_JOBS: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn make_event(id: String, kind: &'static str, status: &'static str) -> JobEvent {
    JobEvent {
        id,
        kind: kind.into(),
        status: status.into(),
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
        log_line: None,
    }
}

/// Shared ephemeral Python worker runner for all studio tabs.
async fn run_studio_python_job<F>(
    id: String,
    kind: &'static str,
    script_name: &str,
    script_args: Vec<String>,
    out_dir: String,
    start_stage: &str,
    emit: F,
) where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let _ = std::fs::create_dir_all(&out_dir);

    let Some(python) = bins.python else {
        let mut ev = make_event(id, kind, "failed");
        ev.stage = Some("Failed".into());
        ev.error = Some("Python AI environment (.venv) not found.".into());
        emit(ev);
        return;
    };

    let script_path = get_engine_root().join(script_name);
    if !script_path.exists() {
        let mut ev = make_event(id, kind, "failed");
        ev.stage = Some("Failed".into());
        ev.error = Some(format!("{script_name} not found."));
        emit(ev);
        return;
    }

    let mut init_ev = make_event(id.clone(), kind, "running");
    init_ev.progress = Some(4.0);
    init_ev.stage = Some(start_stage.into());
    init_ev.output_dir = Some(out_dir.clone());
    init_ev.log_line = Some(format!("Launching ephemeral {script_name} worker..."));
    emit(init_ev);

    let mut full_args = vec!["-u".to_string(), script_path.to_string_lossy().to_string()];
    full_args.extend(script_args);

    let current_path = std::env::var("PATH").unwrap_or_default();
    let new_path = format!("{};{}", bins.bin_dir.to_string_lossy(), current_path);

    let mut cmd = Command::new(python);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&full_args);
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PATH", new_path);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let Ok(mut child) = cmd.spawn() else {
        let mut ev = make_event(id, kind, "failed");
        ev.stage = Some("Failed".into());
        ev.error = Some(format!("Failed to start {script_name}."));
        emit(ev);
        return;
    };

    if let Some(pid) = child.id() {
        ACTIVE_STUDIO_JOBS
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
                        let mut ev = make_event(id.clone(), kind, "running");
                        ev.progress = v["percent"].as_f64();
                        ev.stage = v["stage"].as_str().map(str::to_string);
                        ev.log_line = v["message"].as_str().map(str::to_string);
                        emit(ev);
                        continue;
                    }
                    Some("log") => {
                        let mut ev = make_event(id.clone(), kind, "running");
                        ev.log_line = v["message"].as_str().map(str::to_string);
                        emit(ev);
                        continue;
                    }
                    Some("done") => {
                        finished_cleanly = true;
                        let mut ev = make_event(id.clone(), kind, "completed");
                        ev.progress = Some(100.0);
                        ev.stage = Some("Completed".into());
                        ev.output_path = v["output"].as_str().map(str::to_string);
                        ev.output_dir = Some(out_dir.clone());
                        ev.extra_json = Some(v.to_string());
                        ev.log_line = Some("Task complete. Worker unloaded cleanly (0 MB idle).".into());
                        emit(ev);
                        continue;
                    }
                    Some("error") => {
                        last_error = v["message"].as_str().unwrap_or("Worker error").to_string();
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
            let mut ev = make_event(id.clone(), kind, "running");
            ev.log_line = Some(line);
            emit(ev);
        }
    }

    let _ = child.wait().await;
    let was_tracked = ACTIVE_STUDIO_JOBS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id)
        .is_some();

    if !was_tracked {
        let mut ev = make_event(id, kind, "cancelled");
        ev.stage = Some("Cancelled".into());
        ev.log_line = Some("Cancelled by user.".into());
        emit(ev);
    } else if !finished_cleanly {
        let mut ev = make_event(id, kind, "failed");
        ev.stage = Some("Failed".into());
        ev.error = Some(if last_error.is_empty() {
            format!("{script_name} failed.")
        } else {
            last_error
        });
        emit(ev);
    }
}

pub async fn run_voice_job<F>(req: VoiceStudioRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let out_dir = req.output_dir.unwrap_or_else(|| settings.voice_studio_dir.clone());
    let v_dir = voices_dir();

    let mut args = vec![
        "--text".into(),
        req.text,
        "--output-dir".into(),
        out_dir.clone(),
        "--mode".into(),
        req.mode,
        "--speed".into(),
        format!("{:.2}", req.speed),
        "--steps".into(),
        req.steps.to_string(),
        "--format".into(),
        req.format,
        "--gpu-mode".into(),
        settings.gpu_mode,
        "--models-dir".into(),
        bins.models_dir.to_string_lossy().to_string(),
        "--ffmpeg-dir".into(),
        bins.bin_dir.to_string_lossy().to_string(),
        "--voices-dir".into(),
        v_dir.to_string_lossy().to_string(),
    ];

    if let Some(ra) = req.ref_audio {
        if !ra.is_empty() {
            args.extend(["--ref-audio".into(), ra]);
        }
    }
    if let Some(rt) = req.ref_text {
        if !rt.is_empty() {
            args.extend(["--ref-text".into(), rt]);
        }
    }
    if let Some(inst) = req.instruct {
        if !inst.is_empty() {
            args.extend(["--instruct".into(), inst]);
        }
    }
    if let Some(nv) = req.neural_voice {
        if !nv.is_empty() {
            args.extend(["--neural-voice".into(), nv]);
        }
    }
    if let Some(on) = req.out_name {
        if !on.is_empty() {
            args.extend(["--out-name".into(), on]);
        }
    }
    if let Some(sv) = req.save_voice_name {
        if !sv.is_empty() {
            args.extend(["--save-voice-name".into(), sv]);
        }
    }
    if let Some(mv) = req.mux_video {
        if !mv.is_empty() {
            args.extend(["--mux-video".into(), mv]);
        }
    }
    if let Some(mm) = req.mux_mode {
        if !mm.is_empty() {
            args.extend(["--mux-mode".into(), mm]);
        }
    }

    run_studio_python_job(
        req.id,
        "voice",
        "worker_voice.py",
        args,
        out_dir,
        "Initializing Voice Studio",
        emit,
    )
    .await;
}

pub async fn run_captions_job<F>(req: CaptionsRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let out_dir = req.output_dir.unwrap_or_else(|| settings.captions_dir.clone());

    let mut args = vec![
        "--input".into(),
        req.input_path,
        "--output-dir".into(),
        out_dir.clone(),
        "--model".into(),
        req.model,
        "--language".into(),
        req.language,
        "--format".into(),
        req.format,
        "--style".into(),
        req.style,
        "--words-per-line".into(),
        req.words_per_line.to_string(),
        "--font-size".into(),
        req.font_size.to_string(),
        "--accent-color".into(),
        req.accent_color,
        "--gpu-mode".into(),
        settings.gpu_mode,
        "--models-dir".into(),
        bins.models_dir.to_string_lossy().to_string(),
        "--ffmpeg-dir".into(),
        bins.bin_dir.to_string_lossy().to_string(),
    ];

    if req.burn_video {
        args.push("--burn-video".into());
    }

    run_studio_python_job(
        req.id,
        "captions",
        "worker_captions.py",
        args,
        out_dir,
        "Initializing Whisper",
        emit,
    )
    .await;
}

pub async fn run_analyze_job<F>(req: AnalyzerRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let out_dir = req.output_dir.unwrap_or_else(|| settings.analyzer_dir.clone());

    let mut args = vec![
        "--input".into(),
        req.input_path,
        "--output-dir".into(),
        out_dir.clone(),
        "--mode".into(),
        req.mode,
        "--detector".into(),
        req.detector,
        "--threshold".into(),
        format!("{:.2}", req.threshold),
        "--min-scene-len".into(),
        format!("{:.2}", req.min_scene_len),
        "--clip-mode".into(),
        req.clip_mode,
        "--sensitivity".into(),
        format!("{:.2}", req.sensitivity),
        "--ffmpeg-dir".into(),
        bins.bin_dir.to_string_lossy().to_string(),
    ];

    if req.split_clips {
        args.push("--split-clips".into());
    }

    run_studio_python_job(
        req.id,
        "analyze",
        "worker_analyze.py",
        args,
        out_dir,
        "Analyzing media",
        emit,
    )
    .await;
}

pub async fn run_bgremove_job<F>(req: BgRemoverRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let out_dir = req.output_dir.unwrap_or_else(|| settings.bg_remover_dir.clone());

    let mut args = vec![
        "--input".into(),
        req.input_path,
        "--output-dir".into(),
        out_dir.clone(),
        "--model".into(),
        req.model,
        "--output-format".into(),
        req.output_format,
        "--gpu-mode".into(),
        settings.gpu_mode,
        "--models-dir".into(),
        bins.models_dir.to_string_lossy().to_string(),
        "--ffmpeg-dir".into(),
        bins.bin_dir.to_string_lossy().to_string(),
    ];

    if let Some(ts) = req.trim_start {
        if !ts.trim().is_empty() {
            args.extend(["--trim-start".into(), ts]);
        }
    }
    if let Some(te) = req.trim_end {
        if !te.trim().is_empty() {
            args.extend(["--trim-end".into(), te]);
        }
    }

    run_studio_python_job(
        req.id,
        "bgremove",
        "worker_bgremove.py",
        args,
        out_dir,
        "Loading matting engine",
        emit,
    )
    .await;
}

pub async fn run_autocut_job<F>(req: AutoCutRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let bins = resolve_binaries().await;
    let out_dir = req.output_dir.unwrap_or_else(|| settings.auto_cut_dir.clone());

    let args = vec![
        "--input".into(),
        req.input_path,
        "--output-dir".into(),
        out_dir.clone(),
        "--threshold".into(),
        req.threshold,
        "--margin".into(),
        req.margin,
        "--silent-speed".into(),
        req.silent_speed,
        "--export".into(),
        req.export_format,
        "--ffmpeg-dir".into(),
        bins.bin_dir.to_string_lossy().to_string(),
    ];

    run_studio_python_job(
        req.id,
        "autocut",
        "worker_autocut.py",
        args,
        out_dir,
        "Scanning dead air",
        emit,
    )
    .await;
}

pub async fn cancel_studio_job(id: &str) -> bool {
    let pid = ACTIVE_STUDIO_JOBS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id);
    if let Some(pid) = pid {
        kill_process_tree(pid).await;
        return true;
    }
    false
}

pub fn list_voice_profiles() -> Vec<VoiceProfile> {
    let dir = voices_dir();
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("json") {
                if let Ok(raw) = std::fs::read_to_string(&p) {
                    if let Ok(profile) = serde_json::from_str::<VoiceProfile>(&raw) {
                        if std::path::Path::new(&profile.audio_path).exists() {
                            out.push(profile);
                        }
                    }
                }
            }
        }
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.created_at));
    out
}

pub fn delete_voice_profile(id: &str) -> bool {
    let dir = voices_dir();
    let json_p = dir.join(format!("{id}.json"));
    let wav_p = dir.join(format!("{id}.wav"));
    let mut removed = false;
    if json_p.exists() {
        removed |= std::fs::remove_file(&json_p).is_ok();
    }
    if wav_p.exists() {
        removed |= std::fs::remove_file(&wav_p).is_ok();
    }
    removed
}
