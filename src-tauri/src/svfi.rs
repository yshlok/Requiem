use crate::binaries::{
    kill_process_tree, probe_media_file, read_lossy_line, resolve_binaries, CREATE_NO_WINDOW,
};
use crate::models::{AppSettings, JobEvent, SvfiRequest};
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::BufReader;
use tokio::process::Command;

type SvfiEmitter = Arc<dyn Fn(JobEvent) + Send + Sync>;

struct QueuedSvfiJob {
    req: SvfiRequest,
    settings: AppSettings,
    emit: SvfiEmitter,
}

static SVFI_FIFO_QUEUE: Lazy<Mutex<VecDeque<QueuedSvfiJob>>> =
    Lazy::new(|| Mutex::new(VecDeque::new()));
static SVFI_DRAINER_ACTIVE: Lazy<Mutex<bool>> = Lazy::new(|| Mutex::new(false));
static ACTIVE_SVFI_PID: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static CANCELLED_SVFI: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

struct TempGuard(PathBuf);

impl Drop for TempGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct StagedOutputGuard(Option<PathBuf>);

impl StagedOutputGuard {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn commit(&mut self, final_target: &Path) -> Result<(), String> {
        let Some(staged) = self.0.as_ref() else {
            return Err("Missing staged output path.".into());
        };
        if !staged.exists() {
            return Err("Interpolation finished without writing output.".into());
        }
        if staged.is_file() {
            let sz = std::fs::metadata(staged).map(|m| m.len()).unwrap_or(0);
            if sz <= 4096 {
                return Err("Interpolation output was truncated or empty.".into());
            }
        }
        if let Err(e) = std::fs::rename(staged, final_target) {
            return Err(format!("Failed to finalize output file: {e}"));
        }
        self.0 = None;
        Ok(())
    }
}

impl Drop for StagedOutputGuard {
    fn drop(&mut self) {
        if let Some(ref p) = self.0 {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else if p.exists() {
                let _ = std::fs::remove_file(p);
            }
        }
    }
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
        "clip".into()
    } else {
        trimmed
    }
}

fn format_fps_label(fps: f64) -> String {
    let rounded = (fps * 1000.0).round() / 1000.0;
    let s = format!("{rounded:.3}");
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

fn normalize_ntsc_fps(raw_fps: f64, factor: u32, safe_fps_cap: bool) -> (String, f64) {
    let ntsc_bases = [24.0_f64, 30.0, 48.0, 60.0, 90.0, 120.0, 240.0];
    for base in ntsc_bases {
        let ntsc = base * 1000.0 / 1001.0;
        // 0.0004 * base separates true N*1000/1001 NTSC (~0.1% offset) from exact integer N.000 fps.
        if (raw_fps - ntsc).abs() < base * 0.0004 {
            let num = (base as u64) * 1000 * (factor as u64);
            let den = 1001_u64;
            let out_fps = (num as f64) / (den as f64);
            if safe_fps_cap && out_fps > 480.0 {
                return ("480".into(), 480.0);
            }
            return (format!("{num}/{den}"), out_fps);
        }
    }
    let out_fps = raw_fps * (factor as f64);
    if safe_fps_cap && out_fps > 480.0 {
        return ("480".into(), 480.0);
    }
    (format!("{out_fps:.6}"), out_fps)
}

fn compute_effective_factor_and_fps(
    src_fps: f64,
    req: &SvfiRequest,
) -> (u32, String, f64, Option<String>) {
    if req.fps_mode == "target_fps" && req.target_fps > src_fps {
        let mut desired = req.target_fps;
        if req.safe_fps_cap && desired > 480.0 {
            desired = 480.0;
        }
        let ratio = desired / src_fps;
        let allowed = [2_u32, 4, 8, 10, 12];
        let chosen_factor = allowed
            .into_iter()
            .find(|&f| (f as f64) >= ratio - 0.01)
            .unwrap_or(12);
        let (rife_rational, rife_fps) = normalize_ntsc_fps(src_fps, chosen_factor, false);
        let target_filter = if (rife_fps - desired).abs() > 0.05 {
            Some(format!("fps=fps={desired:.3}"))
        } else {
            None
        };
        let final_fps = if target_filter.is_some() { desired } else { rife_fps };
        (chosen_factor, rife_rational, final_fps, target_filter)
    } else {
        let f = req.factor.clamp(2, 12);
        let effective_f = if req.safe_fps_cap && src_fps * (f as f64) > 480.05 {
            ((480.05 / src_fps).floor() as u32).clamp(2, f)
        } else {
            f
        };
        let (r, out_fps) = normalize_ntsc_fps(src_fps, effective_f, false);
        (effective_f, r, out_fps, None)
    }
}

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

fn unique_output_path(out_dir: &Path, stem: &str, ext: &str, is_dir: bool) -> PathBuf {
    let first = if is_dir {
        out_dir.join(stem)
    } else {
        out_dir.join(format!("{stem}.{ext}"))
    };
    if !first.exists() {
        return first;
    }
    for n in 2..=999 {
        let candidate = if is_dir {
            out_dir.join(format!("{stem} ({n})"))
        } else {
            out_dir.join(format!("{stem} ({n}).{ext}"))
        };
        if !candidate.exists() {
            return candidate;
        }
    }
    first
}

fn is_16bit_png(path: &Path) -> bool {
    if let Ok(bytes) = std::fs::read(path) {
        if bytes.len() >= 26 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
            return bytes[24] == 16;
        }
    }
    false
}

async fn run_command_tracked(
    job_id: &str,
    exe: &Path,
    args: &[String],
) -> Result<(bool, String), String> {
    if CANCELLED_SVFI
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(job_id)
    {
        return Err("Cancelled by user.".into());
    }
    let mut cmd = Command::new(exe);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(args);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let child = cmd.spawn().map_err(|e| e.to_string())?;
    if let Some(pid) = child.id() {
        ACTIVE_SVFI_PID
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(job_id.to_string(), pid);
    }

    let out = child.wait_with_output().await.map_err(|e| e.to_string())?;
    ACTIVE_SVFI_PID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(job_id);

    if CANCELLED_SVFI
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(job_id)
    {
        return Err("Cancelled by user.".into());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Ok((out.status.success(), stderr))
}

async fn fast_pts_seek_seconds(
    job_id: &str,
    ffmpeg: &Path,
    input_path: &str,
    first_frame: usize,
    count: usize,
) -> Option<f64> {
    let limit = (first_frame + count + 32).to_string();
    let args = vec![
        "-i".into(),
        input_path.to_string(),
        "-map".into(),
        "0:v:0".into(),
        "-an".into(),
        "-sn".into(),
        "-dn".into(),
        "-c:v".into(),
        "copy".into(),
        "-frames:v".into(),
        limit,
        "-f".into(),
        "framehash".into(),
        "-hash".into(),
        "crc32".into(),
        "pipe:1".into(),
    ];

    if CANCELLED_SVFI
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(job_id)
    {
        return None;
    }

    let mut cmd = Command::new(ffmpeg);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::null());

    let out = cmd.output().await.ok()?;
    if !out.status.success() {
        return None;
    }

    let txt = String::from_utf8_lossy(&out.stdout);
    let mut tb: Option<f64> = None;
    let mut pts_list: Vec<i64> = Vec::new();

    for line in txt.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("#tb 0:") {
            let mut parts = rest.trim().split('/');
            if let (Some(n), Some(d)) = (
                parts.next().and_then(|s| s.trim().parse::<f64>().ok()),
                parts.next().and_then(|s| s.trim().parse::<f64>().ok()),
            ) {
                if d > 0.0 {
                    tb = Some(n / d);
                }
            }
            continue;
        }
        if l.is_empty() || l.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = l.split(',').collect();
        if cols.len() >= 3 && cols[0].trim() == "0" {
            if let Ok(pts) = cols[2].trim().parse::<i64>() {
                pts_list.push(pts);
            }
        }
    }

    let tb_val = tb?;
    if pts_list.len() <= first_frame || first_frame == 0 {
        return None;
    }
    pts_list.sort_unstable();
    let mid_pts = ((pts_list[first_frame - 1] as f64) + (pts_list[first_frame] as f64)) / 2.0;
    let rel_sec = (mid_pts - (pts_list[0] as f64)) * tb_val;
    if rel_sec.is_finite() && rel_sec > 0.0 {
        Some(rel_sec)
    } else {
        None
    }
}

struct FrameScanMetrics {
    mad: f64,
    is_cut: bool,
}

fn build_svfi_encoder_attempts(
    encoder_choice: &str,
    ten_bit: bool,
    is_16bit: bool,
) -> Vec<(&'static str, Vec<String>)> {
    let mut list: Vec<(&'static str, Vec<String>)> = Vec::new();
    let pix_hevc_nv = if ten_bit { "p010le" } else { "yuv420p" };
    let prof_hevc = if ten_bit { "main10" } else { "main" };
    let pix_x265 = if ten_bit { "yuv420p10le" } else { "yuv420p" };

    match encoder_choice {
        "hevc_hw" => {
            list.push(("hevc_nvenc", vec![
                "-c:v".into(), "hevc_nvenc".into(), "-profile:v".into(), prof_hevc.into(),
                "-pix_fmt".into(), pix_hevc_nv.into(), "-preset".into(), "p7".into(),
                "-tune".into(), "hq".into(), "-rc".into(), "constqp".into(), "-qp".into(), "4".into(),
                "-tag:v".into(), "hvc1".into(),
            ]));
            list.push(("hevc_amf", vec![
                "-c:v".into(), "hevc_amf".into(), "-quality".into(), "quality".into(),
                "-rc".into(), "cqp".into(), "-qp_i".into(), "4".into(), "-qp_p".into(), "4".into(),
                "-pix_fmt".into(), "yuv420p".into(), "-tag:v".into(), "hvc1".into(),
            ]));
            list.push(("hevc_qsv", vec![
                "-c:v".into(), "hevc_qsv".into(), "-global_quality".into(), "6".into(),
                "-pix_fmt".into(), "nv12".into(), "-tag:v".into(), "hvc1".into(),
            ]));
            list.push(("libx265", vec![
                "-c:v".into(), "libx265".into(), "-profile:v".into(), prof_hevc.into(),
                "-pix_fmt".into(), pix_x265.into(), "-preset".into(), "fast".into(),
                "-crf".into(), "6".into(), "-tag:v".into(), "hvc1".into(),
            ]));
        }
        "avi_lossless" => {
            list.push(("utvideo", vec![
                "-c:v".into(), "utvideo".into(), "-pix_fmt".into(), "rgb24".into(),
            ]));
            list.push(("ffv1", vec![
                "-c:v".into(), "ffv1".into(), "-level".into(), "3".into(),
                "-coder".into(), "1".into(), "-context".into(), "1".into(),
                "-g".into(), "1".into(), "-pix_fmt".into(), "rgb24".into(),
            ]));
        }
        "prores_422_hq" => {
            list.push(("prores_ks", vec![
                "-c:v".into(), "prores_ks".into(), "-profile:v".into(), "3".into(),
                "-pix_fmt".into(), "yuv422p10le".into(),
                "-colorspace".into(), "bt709".into(),
                "-color_primaries".into(), "bt709".into(),
                "-color_trc".into(), "bt709".into(),
                "-color_range".into(), "tv".into(),
            ]));
        }
        "mov" | "lossless_rgb" => {
            list.push(("h264_nvenc", vec![
                "-c:v".into(), "h264_nvenc".into(), "-profile:v".into(), "high".into(),
                "-pix_fmt".into(), "yuv420p".into(),
                "-preset".into(), "p7".into(), "-tune".into(), "hq".into(),
                "-rc".into(), "constqp".into(), "-qp".into(), "4".into(),
            ]));
            list.push(("libx264", vec![
                "-c:v".into(), "libx264".into(), "-profile:v".into(), "high".into(),
                "-preset".into(), "slow".into(),
                "-crf".into(), "6".into(), "-pix_fmt".into(), "yuv420p".into(),
            ]));
        }
        "png_seq" => {
            let pfmt = if ten_bit || is_16bit { "rgb48be" } else { "rgb24" };
            list.push(("png", vec![
                "-c:v".into(), "png".into(), "-pix_fmt".into(), pfmt.into(),
                "-compression_level".into(), "3".into(),
            ]));
        }
        _ => {
            list.push(("h264_nvenc", vec![
                "-c:v".into(), "h264_nvenc".into(), "-profile:v".into(), "high".into(),
                "-pix_fmt".into(), "yuv420p".into(),
                "-preset".into(), "p7".into(), "-tune".into(), "hq".into(),
                "-rc".into(), "constqp".into(), "-qp".into(), "4".into(),
            ]));
            list.push(("libx264", vec![
                "-c:v".into(), "libx264".into(), "-profile:v".into(), "high".into(),
                "-preset".into(), "slow".into(),
                "-crf".into(), "6".into(), "-pix_fmt".into(), "yuv420p".into(),
            ]));
        }
    }
    list
}

async fn check_source_high_bitdepth(ffprobe: Option<&Path>, input_path: &str) -> bool {
    let Some(fp) = ffprobe else { return false; };
    let out = Command::new(fp)
        .args([
            "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=pix_fmt",
            "-of", "default=noprint_wrappers=1:nokey=1",
            input_path,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .await;
    if let Ok(o) = out {
        let p = String::from_utf8_lossy(&o.stdout).to_lowercase();
        return p.contains("10") || p.contains("12") || p.contains("16") || p.contains("48");
    }
    false
}

async fn probe_working_encoder(
    ffmpeg: &Path,
    width: u32,
    height: u32,
    attempts: Vec<(&'static str, Vec<String>)>,
) -> Option<(&'static str, Vec<String>)> {
    let test_w = width.max(16).div_ceil(2) * 2;
    let test_h = height.max(16).div_ceil(2) * 2;
    for (name, v_args) in attempts {
        let mut args = vec![
            "-y".into(),
            "-v".into(),
            "error".into(),
            "-f".into(),
            "lavfi".into(),
            "-i".into(),
            format!("color=c=black:s={test_w}x{test_h}:r=25:d=0.04"),
            "-frames:v".into(),
            "1".into(),
        ];
        args.extend(v_args.clone());
        args.extend(["-f".into(), "null".into(), "-".into()]);
        let ok = Command::new(ffmpeg)
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .await
            .map(|o| o.status.success())
            .unwrap_or(false);
        if ok {
            return Some((name, v_args));
        }
    }
    None
}

async fn scan_frames_64x40(
    job_id: &str,
    ffmpeg: &Path,
    src_8bit_dir: &Path,
    sensitivity: &str,
) -> Result<Vec<FrameScanMetrics>, String> {
    let pattern = src_8bit_dir.join("frame_%08d.png");
    let args = vec![
        "-i".into(),
        pattern.to_string_lossy().to_string(),
        "-vf".into(),
        "scale=64:40:flags=area".into(),
        "-pix_fmt".into(),
        "rgb24".into(),
        "-f".into(),
        "rawvideo".into(),
        "pipe:1".into(),
    ];

    if CANCELLED_SVFI
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(job_id)
    {
        return Err("Cancelled by user.".into());
    }

    let mut cmd = Command::new(ffmpeg);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(&args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::null());

    let out = cmd.output().await.map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("Failed to scan frames for scene cuts.".into());
    }

    const PIXELS: usize = 64 * 40;
    const FRAME_BYTES: usize = PIXELS * 3;
    let raw = out.stdout;
    let num_frames = raw.len() / FRAME_BYTES;
    if num_frames < 2 {
        return Ok(Vec::new());
    }

    let compute_hist = |frame: &[u8]| -> [f64; 64] {
        let mut hist = [0.0_f64; 64];
        for px in frame.as_chunks::<3>().0 {
            let r = (px[0] >> 6) as usize;
            let g = (px[1] >> 6) as usize;
            let b = (px[2] >> 6) as usize;
            hist[(r << 4) | (g << 2) | b] += 1.0;
        }
        let inv = 1.0 / (PIXELS as f64);
        for h in &mut hist {
            *h *= inv;
        }
        hist
    };

    let mut metrics = Vec::with_capacity(num_frames - 1);
    let mut prev = &raw[0..FRAME_BYTES];
    let mut prev_hist = compute_hist(prev);

    for i in 1..num_frames {
        let cur = &raw[i * FRAME_BYTES..(i + 1) * FRAME_BYTES];
        let cur_hist = compute_hist(cur);

        let mut abs_sum: u64 = 0;
        let mut changed_px: usize = 0;
        for (p0, p1) in prev.as_chunks::<3>().0.iter().zip(cur.as_chunks::<3>().0.iter()) {
            let dr = (p1[0] as i32 - p0[0] as i32).unsigned_abs();
            let dg = (p1[1] as i32 - p0[1] as i32).unsigned_abs();
            let db = (p1[2] as i32 - p0[2] as i32).unsigned_abs();
            let px_diff = dr + dg + db;
            abs_sum += px_diff as u64;
            if px_diff > 75 {
                changed_px += 1;
            }
        }

        let mad = (abs_sum as f64) / ((PIXELS * 3) as f64);
        let changed_ratio = (changed_px as f64) / (PIXELS as f64);
        let mut l1 = 0.0_f64;
        for b in 0..64 {
            l1 += (cur_hist[b] - prev_hist[b]).abs();
        }
        let hist_diff = 0.5 * l1;

        let is_cut = match sensitivity {
            "strict" => {
                (mad >= 54.0 && changed_ratio >= 0.74 && hist_diff >= 0.34)
                    || (mad >= 80.0 && changed_ratio >= 0.86)
            }
            "relaxed" => {
                (mad >= 88.0 && changed_ratio >= 0.92 && hist_diff >= 0.52)
                    || (mad >= 112.0 && changed_ratio >= 0.96)
            }
            _ => {
                (mad >= 70.0 && changed_ratio >= 0.85 && hist_diff >= 0.42)
                    || (mad >= 95.0 && changed_ratio >= 0.92)
            }
        };

        metrics.push(FrameScanMetrics { mad, is_cut });
        prev = cur;
        prev_hist = cur_hist;
    }

    Ok(metrics)
}

fn copy_or_link(src: &Path, dst: &Path) -> std::io::Result<()> {
    if dst.exists() {
        let _ = std::fs::remove_file(dst);
    }
    if std::fs::hard_link(src, dst).is_ok() {
        return Ok(());
    }
    std::fs::copy(src, dst).map(|_| ())
}

fn make_event(
    id: &str,
    status: &str,
    progress: Option<f64>,
    stage: Option<&str>,
    log: Option<String>,
) -> JobEvent {
    JobEvent {
        id: id.to_string(),
        kind: "svfi".into(),
        status: status.to_string(),
        progress,
        stage: stage.map(str::to_string),
        log_line: log,
        ..Default::default()
    }
}

struct PythonWorkerSpec<'a> {
    job_id: &'a str,
    python: &'a Path,
    script: &'a Path,
    args: &'a [&'a str],
    default_stage: &'a str,
    base_pct: f64,
    span_pct: f64,
}

async fn run_python_progress_worker<F>(spec: PythonWorkerSpec<'_>, emit: &F) -> Result<(), String>
where
    F: Fn(JobEvent) + Send + Sync,
{
    let mut cmd = Command::new(spec.python);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.arg("-u").arg(spec.script.to_string_lossy().as_ref());
    cmd.args(spec.args);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start worker {}: {e}", spec.script.display()))?;
    if let Some(pid) = child.id() {
        ACTIVE_SVFI_PID
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(spec.job_id.to_string(), pid);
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
            if CANCELLED_SVFI
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(spec.job_id)
            {
                let _ = cancel_svfi_job(spec.job_id).await;
                return Err("Cancelled by user.".into());
            }
            if let Some(rest) = line.strip_prefix("[PROGRESS]") {
                let parts: Vec<&str> = rest.splitn(3, '|').collect();
                let sub_pct = parts
                    .first()
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .unwrap_or(0.0);
                let stage_txt = parts.get(1).map(|s| s.trim()).unwrap_or(spec.default_stage);
                let msg_txt = parts.get(2).map(|s| s.trim()).unwrap_or("");
                let mapped_pct =
                    spec.base_pct + (sub_pct.clamp(0.0, 100.0) / 100.0) * spec.span_pct;
                emit(make_event(
                    spec.job_id,
                    "running",
                    Some(mapped_pct),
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
    ACTIVE_SVFI_PID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(spec.job_id);
    let err_lines = err_fut.await.unwrap_or_default();
    if CANCELLED_SVFI
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(spec.job_id)
    {
        return Err("Cancelled by user.".into());
    }
    if !status.success() {
        let tail = err_lines
            .into_iter()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .join(" | ");
        return Err(if tail.is_empty() {
            format!("{} failed.", spec.default_stage)
        } else {
            tail
        });
    }
    Ok(())
}

pub fn enqueue_svfi_job<F>(req: SvfiRequest, settings: AppSettings, emit: F)
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    let emit_arc: SvfiEmitter = Arc::new(emit);
    (emit_arc)(make_event(
        &req.id,
        "queued",
        Some(0.0),
        Some("Queued"),
        Some("Queued in Interpolation FIFO...".into()),
    ));

    {
        let mut q = SVFI_FIFO_QUEUE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        q.push_back(QueuedSvfiJob {
            req,
            settings,
            emit: emit_arc,
        });
    }

    let should_spawn = {
        let mut active = SVFI_DRAINER_ACTIVE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *active {
            false
        } else {
            *active = true;
            true
        }
    };

    if should_spawn {
        tauri::async_runtime::spawn(async move {
            drain_svfi_queue().await;
        });
    }
}

async fn drain_svfi_queue() {
    loop {
        let next = {
            let mut q = SVFI_FIFO_QUEUE
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            q.pop_front()
        };

        let Some(job) = next else {
            let mut active = SVFI_DRAINER_ACTIVE
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let q = SVFI_FIFO_QUEUE
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if q.is_empty() {
                *active = false;
                return;
            }
            continue;
        };

        if CANCELLED_SVFI
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&job.req.id)
        {
            (job.emit)(make_event(
                &job.req.id,
                "cancelled",
                None,
                Some("Cancelled"),
                Some("Cancelled before start.".into()),
            ));
            continue;
        }

        let emit_arc = Arc::clone(&job.emit);
        let emit_cb = move |ev: JobEvent| (emit_arc)(ev);
        let result = run_svfi_inner(&job.req, &job.settings, &emit_cb).await;
        CANCELLED_SVFI
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&job.req.id);
        ACTIVE_SVFI_PID
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&job.req.id);

        if let Err(err_msg) = result {
            if err_msg.contains("Cancelled by user") {
                (job.emit)(make_event(
                    &job.req.id,
                    "cancelled",
                    None,
                    Some("Cancelled"),
                    Some("Interpolation job cancelled.".into()),
                ));
            } else {
                (job.emit)(JobEvent {
                    id: job.req.id.clone(),
                    kind: "svfi".into(),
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
                    error: Some(err_msg.clone()),
                    log_line: Some(format!("ERROR: {err_msg}")),
                    ..Default::default()
                });
            }
        }
    }
}

fn cleanup_stale_svfi_temp_dirs() {
    let cutoff = std::time::Duration::from_secs(3600);
    if let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("requiem_svfi_") {
                        let old = p
                            .metadata()
                            .ok()
                            .and_then(|m| m.modified().ok())
                            .and_then(|t| t.elapsed().ok())
                            .map(|age| age > cutoff)
                            .unwrap_or(false);
                        if old {
                            let _ = std::fs::remove_dir_all(&p);
                        }
                    }
                }
            }
        }
    }
}

async fn run_svfi_inner<F>(
    req: &SvfiRequest,
    settings: &AppSettings,
    emit: &F,
) -> Result<(), String>
where
    F: Fn(JobEvent) + Send + Sync + 'static,
{
    cleanup_stale_svfi_temp_dirs();
    let bins = resolve_binaries().await;
    let ffmpeg = bins
        .ffmpeg
        .ok_or_else(|| "FFmpeg binary not found.".to_string())?;
    let resolve_model_dir = |name: &str| -> Option<PathBuf> {
        bins.rife_model_dirs
            .iter()
            .map(|d| d.join(name))
            .find(|p| p.join("flownet.param").exists() && p.join("flownet.bin").exists())
    };

    let pt_supported_model = matches!(
        req.model.as_str(),
        "rife-v4.26" | "rife-v4.26-heavy" | "rife-v4.22" | "rife-v4.18" | "rife-v4.6"
    );
    let can_try_cuda_rife =
        pt_supported_model && bins.python.is_some() && bins.rife_script.exists();

    let ncnn_model = if let Some(p) = resolve_model_dir(&req.model) {
        Some((req.model.clone(), p))
    } else if let Some(p) = resolve_model_dir("rife-v4.26") {
        Some(("rife-v4.26".to_string(), p))
    } else {
        resolve_model_dir("rife-v4.22").map(|p| ("rife-v4.22".to_string(), p))
    };

    if !can_try_cuda_rife && (bins.flow_exe.is_none() || ncnn_model.is_none()) {
        return Err(format!(
            "RIFE runtime or model '{}' missing (neither PyTorch CUDA worker nor NCNN binary found).",
            req.model
        ));
    }
    let chosen_model_name = if can_try_cuda_rife {
        req.model.clone()
    } else {
        ncnn_model
            .as_ref()
            .map(|(n, _)| n.clone())
            .unwrap_or_else(|| req.model.clone())
    };

    let out_dir_str = req
        .output_dir
        .clone()
        .unwrap_or_else(|| settings.svfi_dir.clone());
    let out_dir = PathBuf::from(&out_dir_str);
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let temp_root = std::env::temp_dir().join(format!("requiem_svfi_{}", req.id));
    let _temp_guard = TempGuard(temp_root.clone());
    let src_raw_dir = temp_root.join("src_raw");
    let src_enh_dir = temp_root.join("src_enh");
    let src_8bit_dir = temp_root.join("src_8bit");
    let rife_in_dir = temp_root.join("rife_in");
    let rife_out_dir = temp_root.join("rife_out");
    let final_seq_dir = temp_root.join("final_seq");

    for d in [
        &src_raw_dir,
        &src_enh_dir,
        &src_8bit_dir,
        &rife_in_dir,
        &rife_out_dir,
        &final_seq_dir,
    ] {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }

    emit(make_event(
        &req.id,
        "running",
        Some(2.0),
        Some("Probing source"),
        Some(format!("Probing {}...", req.input_path)),
    ));

    let probe = probe_media_file(req.input_path.clone()).await?;
    let src_fps = probe.fps.filter(|f| *f > 0.1).unwrap_or(30.0);
    let width = probe.width.unwrap_or(1920);
    let height = probe.height.unwrap_or(1080);

    let (factor, fps_rational, target_fps, target_fps_filter) =
        compute_effective_factor_and_fps(src_fps, req);

    let use_uhd_flag = match req.flow_scale.as_str() {
        "half" => true,
        "full" => false,
        _ => width > 1920 || height > 1080,
    };

    let (ext, is_seq) = match req.encoder.as_str() {
        "prores_422_hq" | "mov" | "prores_4444_xq" | "lossless_rgb" => ("mov", false),
        "avi_lossless" => ("avi", false),
        "png_seq" => ("png", true),
        "jpg_seq" => ("jpg", true),
        _ => ("mp4", false),
    };

    let clip_stem = sanitize_filename(&req.clip_name);
    let fps_str = format_fps_label(target_fps);
    let file_stem = format!("{clip_stem}-{factor}x-SVFI-{fps_str}fps");

    let mut trim_lookahead_used = false;
    let mut trim_target_count: usize = 0;
    let mut trim_start_sec_for_audio: f64 = 0.0;
    let mut trim_span_for_audio: f64 = 0.0;

    let mut dec_in_args: Vec<String> = Vec::new();
    let input_ext = Path::new(&req.input_path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_lowercase()))
        .unwrap_or_default();
    let container_seekable = matches!(
        input_ext.as_str(),
        ".mp4" | ".m4v" | ".mov" | ".mkv" | ".webm" | ".avi"
    );

    if req.trim_enabled {
        let s_sec = parse_ts(&req.trim_start);
        let e_sec = parse_ts(&req.trim_end);
        let first_frame = (s_sec * src_fps).floor() as usize;
        let last_frame = (e_sec * src_fps).ceil() as usize;
        let count = last_frame.saturating_sub(first_frame).max(2);
        trim_target_count = count;
        trim_start_sec_for_audio = s_sec;
        trim_span_for_audio = if e_sec > s_sec {
            e_sec - s_sec
        } else {
            (count as f64) / src_fps
        };

        if first_frame >= 240 && container_seekable {
            emit(make_event(
                &req.id,
                "running",
                Some(6.0),
                Some("Fast PTS seek"),
                Some(format!(
                    "Seeking directly to frame {first_frame}..."
                )),
            ));
            if let Some(rel_sec) =
                fast_pts_seek_seconds(&req.id, &ffmpeg, &req.input_path, first_frame, count).await
            {
                dec_in_args.extend(["-ss".into(), format!("{rel_sec:.6}")]);
                dec_in_args.extend(["-i".into(), req.input_path.clone()]);
                dec_in_args.extend(["-frames:v".into(), (count + 1).to_string()]);
                trim_lookahead_used = true;
            } else {
                dec_in_args.extend(["-ss".into(), format!("{s_sec:.6}")]);
                dec_in_args.extend(["-i".into(), req.input_path.clone()]);
                dec_in_args.extend(["-frames:v".into(), (count + 1).to_string()]);
                trim_lookahead_used = true;
            }
        } else {
            if s_sec > 0.0 {
                dec_in_args.extend(["-ss".into(), format!("{s_sec:.6}")]);
            }
            dec_in_args.extend(["-i".into(), req.input_path.clone()]);
            dec_in_args.extend(["-frames:v".into(), (count + 1).to_string()]);
            trim_lookahead_used = true;
        }
    } else {
        dec_in_args.extend(["-i".into(), req.input_path.clone()]);
    }

    let use_enhance = req.detail_enhance || req.deblock || req.cas_sharpen;
    let src_is_high_bit = check_source_high_bitdepth(bins.ffprobe.as_deref(), &req.input_path).await;
    let can_stream_pipe = can_try_cuda_rife
        && !req.remove_captions
        && !is_seq
        && !req.dedup_enabled
        && !req.ten_bit
        && !src_is_high_bit;

    if can_stream_pipe {
        if let Some(python) = bins.python.clone() {
            let even_w = width.max(2).div_ceil(2) * 2;
            let even_h = height.max(2).div_ceil(2) * 2;
            let attempts = build_svfi_encoder_attempts(&req.encoder, false, false);
            if let Some((enc_name, v_args)) =
                probe_working_encoder(&ffmpeg, even_w, even_h, attempts).await
            {
                let staged_target = out_dir.join(format!(".requiem_tmp_{}.{ext}", req.id));
                let _ = std::fs::remove_file(&staged_target);
                let mut stage_guard = StagedOutputGuard::new(staged_target.clone());

                let mut dec_args = dec_in_args.clone();
                dec_args.extend([
                    "-sws_flags".into(),
                    "spline+accurate_rnd+full_chroma_int".into(),
                    "-vf".into(),
                    format!("scale={even_w}:{even_h}:flags=spline+accurate_rnd+full_chroma_int,format=rgb24"),
                    "-f".into(),
                    "rawvideo".into(),
                    "-pix_fmt".into(),
                    "rgb24".into(),
                    "pipe:1".into(),
                ]);

                let mut enc_args: Vec<String> = vec![
                    "-y".into(),
                    "-f".into(),
                    "rawvideo".into(),
                    "-pix_fmt".into(),
                    "rgb24".into(),
                    "-s".into(),
                    format!("{even_w}x{even_h}"),
                    "-framerate".into(),
                    fps_rational.clone(),
                    "-i".into(),
                    "pipe:0".into(),
                ];

                let has_audio = req.keep_audio;
                if has_audio {
                    if req.trim_enabled && trim_start_sec_for_audio > 0.0 {
                        enc_args.extend(["-ss".into(), format!("{trim_start_sec_for_audio:.6}")]);
                    }
                    if req.trim_enabled && trim_span_for_audio > 0.0 {
                        enc_args.extend(["-t".into(), format!("{trim_span_for_audio:.6}")]);
                    }
                    enc_args.extend(["-i".into(), req.input_path.clone()]);
                    enc_args.extend(["-map".into(), "0:v:0".into(), "-map".into(), "1:a:0?".into()]);
                }

                let mut vf_parts: Vec<String> = Vec::new();
                vf_parts.push(
                    "scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=spline+accurate_rnd+full_chroma_int,format=yuv420p"
                        .into(),
                );
                if let Some(ref tf) = target_fps_filter {
                    vf_parts.push(tf.clone());
                }

                if matches!(req.encoder.as_str(), "h264_hw" | "hevc_hw" | "mov") {
                    enc_args.extend([
                        "-sws_flags".into(),
                        "spline+accurate_rnd+full_chroma_int".into(),
                        "-vf".into(),
                        vf_parts.join(","),
                        "-r".into(),
                        fps_rational.clone(),
                        "-fps_mode".into(),
                        "cfr".into(),
                        "-bf".into(),
                        "0".into(),
                        "-g".into(),
                        "48".into(),
                        "-colorspace".into(),
                        "bt709".into(),
                        "-color_primaries".into(),
                        "bt709".into(),
                        "-color_trc".into(),
                        "bt709".into(),
                        "-color_range".into(),
                        "tv".into(),
                        "-movflags".into(),
                        "+faststart".into(),
                    ]);
                } else if req.encoder == "prores_422_hq" {
                    enc_args.extend([
                        "-sws_flags".into(),
                        "spline+accurate_rnd+full_chroma_int".into(),
                        "-vf".into(),
                        "scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=spline+accurate_rnd+full_chroma_int".into(),
                        "-r".into(),
                        fps_rational.clone(),
                        "-fps_mode".into(),
                        "cfr".into(),
                    ]);
                } else {
                    enc_args.extend([
                        "-r".into(),
                        fps_rational.clone(),
                        "-fps_mode".into(),
                        "cfr".into(),
                    ]);
                }

                enc_args.extend(v_args);

                if has_audio {
                    if req.trim_enabled && trim_span_for_audio > 0.0 {
                        let out_est = trim_span_for_audio;
                        enc_args.extend(["-af".into(), "apad=pad_dur=0.1".into(), "-t".into(), format!("{out_est:.6}")]);
                    } else {
                        enc_args.extend(["-af".into(), "apad=pad_dur=0.1".into(), "-shortest".into()]);
                    }
                    if ext == "mov" || ext == "avi" {
                        enc_args.extend(["-c:a".into(), "pcm_s16le".into()]);
                    } else {
                        enc_args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "320k".into()]);
                    }
                }

                enc_args.push(staged_target.to_string_lossy().to_string());

                let est_src_frames = if trim_lookahead_used {
                    trim_target_count + 1
                } else {
                    ((probe.duration.max(0.5) * src_fps).round() as usize).max(2)
                };

                let pipe_cfg_path = temp_root.join("pipe_cfg.json");
                let pipe_cfg = serde_json::json!({
                    "ffmpegBin": ffmpeg.to_string_lossy(),
                    "decodeArgs": dec_args,
                    "encodeArgs": enc_args,
                    "width": even_w,
                    "height": even_h,
                    "factor": factor,
                    "estimatedSourceFrames": est_src_frames,
                    "sceneGuard": req.scene_guard,
                    "sceneSensitivity": req.scene_sensitivity,
                    "dropFinalAnchor": trim_lookahead_used,
                });
                std::fs::write(
                    &pipe_cfg_path,
                    serde_json::to_string(&pipe_cfg).map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;

                emit(make_event(
                    &req.id,
                    "running",
                    Some(8.0),
                    Some(&format!("RIFE {} ({}x)", chosen_model_name, factor)),
                    Some(format!(
                        "Streaming CUDA {} ({enc_name}, enhance={})",
                        chosen_model_name,
                        use_enhance
                    )),
                ));

                let scale_val = if use_uhd_flag { "0.5" } else { "1.0" };
                let factor_s = factor.to_string();
                let cfg_s = pipe_cfg_path.to_string_lossy().to_string();
                let mut pt_args: Vec<&str> = vec![
                    "--pipe-config",
                    &cfg_s,
                    "--model",
                    &chosen_model_name,
                    "--factor",
                    &factor_s,
                    "--scale",
                    scale_val,
                ];
                if req.temporal_tta {
                    pt_args.push("--tta");
                }
                if use_enhance {
                    pt_args.push("--enhance");
                }
                if trim_lookahead_used {
                    pt_args.push("--drop-final-anchor");
                }

                run_python_progress_worker(
                    PythonWorkerSpec {
                        job_id: &req.id,
                        python: &python,
                        script: &bins.rife_script,
                        args: &pt_args,
                        default_stage: "Interpolating",
                        base_pct: 8.0,
                        span_pct: 90.0,
                    },
                    emit,
                )
                .await?;

                let output_target = unique_output_path(&out_dir, &file_stem, ext, false);
                stage_guard.commit(&output_target)?;
                let out_str = output_target.to_string_lossy().to_string();
                emit(JobEvent {
                    id: req.id.clone(),
                    kind: "svfi".into(),
                    status: "completed".into(),
                    progress: Some(100.0),
                    stage: Some("Completed".into()),
                    output_path: Some(out_str.clone()),
                    output_dir: Some(out_dir.to_string_lossy().to_string()),
                    log_line: Some(format!("Saved -> {out_str}")),
                    ..Default::default()
                });
                return Ok(());
            }
        }
    }

    // Standard PNG extraction pipeline (Caption Removal / 16-bit / PNG Seq / NCNN fallback)
    emit(make_event(
        &req.id,
        "running",
        Some(5.0),
        Some("Extracting frames"),
        Some(format!(
            "Extracting lossless RGB PNG frames ({src_fps:.3} fps -> {factor}x)..."
        )),
    ));

    let mut ext_args = dec_in_args;
    ext_args.extend([
        "-sws_flags".into(),
        "spline+accurate_rnd+full_chroma_int".into(),
        "-vf".into(),
        "format=pix_fmts=rgb24|rgb48be".into(),
        "-c:v".into(),
        "png".into(),
        "-fps_mode".into(),
        "passthrough".into(),
        "-compression_level".into(),
        "0".into(),
        src_raw_dir
            .join("frame_%08d.png")
            .to_string_lossy()
            .to_string(),
    ]);

    let (ok, err) = run_command_tracked(&req.id, &ffmpeg, &ext_args).await?;
    if !ok {
        return Err(if err.is_empty() {
            "Frame extraction failed.".into()
        } else {
            err
        });
    }

    let collect_raw_frames = |dir: &Path| -> Vec<PathBuf> {
        let mut pairs: Vec<(u64, PathBuf)> = std::fs::read_dir(dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                let name = p.file_name()?.to_str()?;
                let num_s = name.strip_prefix("frame_")?.strip_suffix(".png")?;
                let n = num_s.parse::<u64>().ok()?;
                Some((n, p))
            })
            .collect();
        pairs.sort_by_key(|(n, _)| *n);
        pairs.into_iter().map(|(_, p)| p).collect()
    };

    let mut active_raw_dir = src_raw_dir.clone();
    let mut raw_frames = collect_raw_frames(&active_raw_dir);

    if raw_frames.len() < 2 {
        return Err("Source video has fewer than 2 frames to interpolate.".into());
    }

    let source_count = raw_frames.len();
    let has_exact_lookahead = trim_lookahead_used && source_count == trim_target_count + 1;

    // 1b. Optional AI Caption & Watermark Removal (before enhancement & RIFE interpolation)
    if req.remove_captions {
        let python = bins
            .python
            .clone()
            .ok_or_else(|| "Python AI environment not found for caption removal.".to_string())?;
        if !bins.text_remove_script.exists() {
            return Err("worker_text_remove.py missing in engine folder.".into());
        }

        emit(make_event(
            &req.id,
            "running",
            Some(8.0),
            Some("Scanning captions"),
            Some("Detecting and removing captions/text overlays before interpolation...".into()),
        ));

        let in_dir_str = active_raw_dir.to_string_lossy().to_string();
        run_python_progress_worker(
            PythonWorkerSpec {
                job_id: &req.id,
                python: &python,
                script: &bins.text_remove_script,
                args: &["--input-dir", &in_dir_str],
                default_stage: "Removing captions",
                base_pct: 8.0,
                span_pct: 7.0,
            },
            emit,
        )
        .await?;
    }

    // Optional OpenProteus pre-pass for NCNN fallback (already computed in GPU in CUDA path)
    let mut neural_enhanced = false;
    if use_enhance && !can_try_cuda_rife {
        if let Some(python) = bins.python.clone().filter(|_| bins.enhance_script.exists()) {
            emit(make_event(
                &req.id,
                "running",
                Some(15.0),
                Some("Enhancing details"),
                Some("Running OpenProteus neural detail restoration before RIFE...".into()),
            ));

            let in_dir_str = active_raw_dir.to_string_lossy().to_string();
            let enh_dir_str = src_enh_dir.to_string_lossy().to_string();
            run_python_progress_worker(
                PythonWorkerSpec {
                    job_id: &req.id,
                    python: &python,
                    script: &bins.enhance_script,
                    args: &["--input-dir", &in_dir_str, "--output-dir", &enh_dir_str],
                    default_stage: "Enhance Details",
                    base_pct: 15.0,
                    span_pct: 7.0,
                },
                emit,
            )
            .await?;

            let enhanced_list = collect_raw_frames(&src_enh_dir);
            if enhanced_list.len() == source_count {
                raw_frames = enhanced_list;
                active_raw_dir = src_enh_dir.clone();
                neural_enhanced = true;
            }
        } else {
            emit(make_event(
                &req.id,
                "running",
                Some(16.0),
                Some("Enhancing details"),
                Some("Python AI runtime unavailable; applying adaptive CAS detail polish on encode.".into()),
            ));
        }
    }

    // 2. 16-bit PNG Detection -> 8-bit working copy for NCNN (CUDA worker handles 16-bit directly)
    let is_16bit = is_16bit_png(&raw_frames[0]);
    let work_frames: Vec<PathBuf> = if is_16bit && !can_try_cuda_rife {
        emit(make_event(
            &req.id,
            "running",
            Some(22.0),
            Some("Converting 16-bit working copy"),
            Some("16-bit rgb48be source detected; preserving 16-bit anchors and creating 8-bit working frames for RIFE...".into()),
        ));
        let conv_args = vec![
            "-i".into(),
            active_raw_dir
                .join("frame_%08d.png")
                .to_string_lossy()
                .to_string(),
            "-pix_fmt".into(),
            "rgb24".into(),
            "-compression_level".into(),
            "0".into(),
            src_8bit_dir
                .join("frame_%08d.png")
                .to_string_lossy()
                .to_string(),
        ];
        let (c_ok, c_err) = run_command_tracked(&req.id, &ffmpeg, &conv_args).await?;
        if !c_ok {
            return Err(if c_err.is_empty() {
                "16-bit to 8-bit conversion failed.".into()
            } else {
                c_err
            });
        }
        (1..=source_count)
            .map(|idx| src_8bit_dir.join(format!("frame_{idx:08}.png")))
            .collect()
    } else {
        raw_frames.clone()
    };

    // 3. Scene-Cut Detection & Duplicate Frame Smoothness Mapping
    emit(make_event(
        &req.id,
        "running",
        Some(23.0),
        Some("Scanning scene cuts"),
        Some(format!(
            "Scanning 64x40 RGB rawvideo (cut sensitivity: {})...",
            req.scene_sensitivity
        )),
    ));

    let scan_dir = if is_16bit && !can_try_cuda_rife {
        &src_8bit_dir
    } else {
        &active_raw_dir
    };
    let scan_metrics =
        scan_frames_64x40(&req.id, &ffmpeg, scan_dir, &req.scene_sensitivity).await?;
    let cut_count = scan_metrics.iter().filter(|m| m.is_cut).count();

    if cut_count > 0 {
        emit(make_event(
            &req.id,
            "running",
            Some(18.0),
            Some("Scene cuts mapped"),
            Some(format!(
                "Detected {cut_count} hard scene cut(s). Cut-guard enabled: {}.",
                req.scene_guard
            )),
        ));
    }

    struct SpanMap {
        raw_anchor_idx: usize,
        is_cut_after: bool,
        span_frames: usize,
    }

    let mut span_maps: Vec<SpanMap> = Vec::new();
    if req.dedup_enabled && !scan_metrics.is_empty() {
        let mut i = 0usize;
        let mut dedup_dropped = 0usize;
        while i < source_count {
            let anchor_idx = i;
            let mut run_len = 1usize;
            while i + run_len < source_count - 1 {
                let m = &scan_metrics[i + run_len - 1];
                if !m.is_cut && m.mad <= req.dedup_threshold {
                    run_len += 1;
                    dedup_dropped += 1;
                } else {
                    break;
                }
            }
            let next_idx = i + run_len;
            let is_cut_after = if next_idx > 0 && next_idx - 1 < scan_metrics.len() {
                scan_metrics[next_idx - 1].is_cut
            } else {
                false
            };
            span_maps.push(SpanMap {
                raw_anchor_idx: anchor_idx,
                is_cut_after,
                span_frames: if i + run_len < source_count {
                    run_len * (factor as usize)
                } else {
                    1
                },
            });
            i += run_len;
        }
        if dedup_dropped > 0 {
            emit(make_event(
                &req.id,
                "running",
                Some(20.0),
                Some("Deduplicated frames"),
                Some(format!(
                    "Collapsed {dedup_dropped} duplicate frame(s) (MAD ≤ {:.2}) for true multi-span smooth flow.",
                    req.dedup_threshold
                )),
            ));
        }
    } else {
        for i in 0..source_count {
            let is_cut_after = if i < scan_metrics.len() {
                scan_metrics[i].is_cut
            } else {
                false
            };
            span_maps.push(SpanMap {
                raw_anchor_idx: i,
                is_cut_after,
                span_frames: if i + 1 < source_count {
                    factor as usize
                } else {
                    1
                },
            });
        }
    }

    // Prepare contiguous input folder of deduplicated/unique anchors
    let rife_input_count = span_maps.len();
    for (k, sm) in span_maps.iter().enumerate() {
        let dst = rife_in_dir.join(format!("{:08}.png", k + 1));
        copy_or_link(&work_frames[sm.raw_anchor_idx], &dst).map_err(|e| e.to_string())?;
    }

    let total_rife_spans = rife_input_count - 1;
    let final_frame_count: usize = span_maps[..total_rife_spans]
        .iter()
        .map(|sm| sm.span_frames)
        .sum::<usize>()
        + if has_exact_lookahead { 0 } else { 1 };
    if final_frame_count == 0 {
        return Err("No frames produced for encoding.".into());
    }

    let raw_seq_path = temp_root.join("final_seq.rgb");
    let use_raw_stream = can_try_cuda_rife && !is_seq && !is_16bit;

    if can_try_cuda_rife {
        let python = bins
            .python
            .clone()
            .ok_or_else(|| "Python AI environment not found.".to_string())?;
        let scale_val = if use_uhd_flag { "0.5" } else { "1.0" };
        let cuts_arg: String = span_maps[..total_rife_spans]
            .iter()
            .enumerate()
            .filter_map(|(k, sm)| {
                if req.scene_guard && sm.is_cut_after {
                    Some(k.to_string())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(",");
        let spans_arg: String = span_maps[..total_rife_spans]
            .iter()
            .map(|sm| sm.span_frames.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let in_dir_s = rife_in_dir.to_string_lossy().to_string();
        let out_arg_s = if use_raw_stream {
            raw_seq_path.to_string_lossy().to_string()
        } else {
            final_seq_dir.to_string_lossy().to_string()
        };
        let factor_s = factor.to_string();

        let mut pt_args: Vec<&str> = vec![
            "--input-dir",
            &in_dir_s,
            if use_raw_stream { "--raw-out" } else { "--output-dir" },
            &out_arg_s,
            "--model",
            &chosen_model_name,
            "--factor",
            &factor_s,
            "--scale",
            scale_val,
        ];
        if req.temporal_tta {
            pt_args.push("--tta");
        }
        if use_enhance {
            pt_args.push("--enhance");
            neural_enhanced = true;
        }
        if !cuts_arg.is_empty() {
            pt_args.extend(["--cuts", &cuts_arg]);
        }
        if req.dedup_enabled {
            pt_args.extend(["--spans", &spans_arg]);
        }
        if has_exact_lookahead {
            pt_args.push("--drop-final-anchor");
        }

        emit(make_event(
            &req.id,
            "running",
            Some(24.0),
            Some(&format!("RIFE {} ({}x)", chosen_model_name, factor)),
            Some(format!(
                "Running CUDA {} ({} source anchors -> {} exact zero-stutter frames, enhance={}, TTA={})...",
                chosen_model_name, rife_input_count, final_frame_count, use_enhance, req.temporal_tta
            )),
        ));

        run_python_progress_worker(
            PythonWorkerSpec {
                job_id: &req.id,
                python: &python,
                script: &bins.rife_script,
                args: &pt_args,
                default_stage: "Interpolating",
                base_pct: 24.0,
                span_pct: 62.0,
            },
            emit,
        )
        .await?;
    } else {
        // NCNN Fallback (used for rife-v4.13 or offline without .pkl weights)
        let flow_exe = bins
            .flow_exe
            .clone()
            .ok_or_else(|| "rife-ncnn-vulkan binary not found for fallback.".to_string())?;
        let (_, model_dir) = ncnn_model
            .ok_or_else(|| format!("RIFE model '{}' missing flownet.param/bin.", req.model))?;

        let mut cur_dir = rife_in_dir.clone();
        let mut cur_count = rife_input_count;
        if factor.is_power_of_two() && !req.dedup_enabled {
            // Recursive clean 2x passes (t=0.5) completely avoid NCNN -n timestep drift/tail freeze!
            let passes = factor.trailing_zeros();
            for p in 0..passes {
                let pass_out = if p + 1 == passes {
                    rife_out_dir.clone()
                } else {
                    temp_root.join(format!("ncnn_p{p}"))
                };
                let _ = std::fs::create_dir_all(&pass_out);
                let mut r_args = vec![
                    "-i".into(),
                    cur_dir.to_string_lossy().to_string(),
                    "-o".into(),
                    pass_out.to_string_lossy().to_string(),
                    "-m".into(),
                    model_dir.to_string_lossy().to_string(),
                    "-j".into(),
                    "2:2:2".into(),
                    "-f".into(),
                    "%08d.png".into(),
                ];
                if req.temporal_tta {
                    r_args.push("-z".into());
                }
                if req.spatial_tta {
                    r_args.push("-x".into());
                }
                if use_uhd_flag {
                    r_args.push("-u".into());
                }
                emit(make_event(
                    &req.id,
                    "running",
                    Some(24.0 + ((p as f64) / (passes as f64)) * 56.0),
                    Some(&format!("RIFE NCNN pass {}/{passes}", p + 1)),
                    Some(format!("Running clean 2x optical-flow pass {}/{passes}...", p + 1)),
                ));
                let (r_ok, r_err) = run_command_tracked(&req.id, &flow_exe, &r_args).await?;
                if !r_ok {
                    return Err(if r_err.is_empty() {
                        "RIFE NCNN pass failed.".into()
                    } else {
                        r_err
                    });
                }
                let expected_clean = (cur_count - 1) * 2 + 1;
                // Trim the 1 duplicate tail clone produced by rife-ncnn-vulkan 2x mode before next pass
                let trim_dup = pass_out.join(format!("{:08}.png", expected_clean + 1));
                if trim_dup.exists() {
                    let _ = std::fs::remove_file(&trim_dup);
                }
                cur_dir = pass_out;
                cur_count = expected_clean;
            }
        } else {
            let expected_ncnn = rife_input_count * (factor as usize);
            let mut rife_args = vec![
                "-i".into(),
                rife_in_dir.to_string_lossy().to_string(),
                "-o".into(),
                rife_out_dir.to_string_lossy().to_string(),
                "-m".into(),
                model_dir.to_string_lossy().to_string(),
                "-n".into(),
                expected_ncnn.to_string(),
                "-j".into(),
                "2:2:2".into(),
                "-f".into(),
                "%08d.png".into(),
            ];
            if req.temporal_tta {
                rife_args.push("-z".into());
            }
            if req.spatial_tta {
                rife_args.push("-x".into());
            }
            if use_uhd_flag {
                rife_args.push("-u".into());
            }
            emit(make_event(
                &req.id,
                "running",
                Some(24.0),
                Some(&format!("RIFE {} ({}x)", chosen_model_name, factor)),
                Some(format!(
                    "Running NCNN {} on {} frames -> {} frames...",
                    chosen_model_name, rife_input_count, final_frame_count
                )),
            ));
            let (r_ok, r_err) = run_command_tracked(&req.id, &flow_exe, &rife_args).await?;
            if !r_ok {
                return Err(if r_err.is_empty() {
                    "RIFE NCNN failed.".into()
                } else {
                    r_err
                });
            }
        }

        let mut out_seq_idx = 0usize;
        for (k, sm) in span_maps.iter().enumerate().take(total_rife_spans) {
            let raw_anchor = &raw_frames[sm.raw_anchor_idx];
            let rife_base = k * (factor as usize);

            out_seq_idx += 1;
            let anchor_dst = final_seq_dir.join(format!("{out_seq_idx:08}.png"));
            copy_or_link(raw_anchor, &anchor_dst).map_err(|e| e.to_string())?;

            let span_interp_count = sm.span_frames.saturating_sub(1);
            if req.scene_guard && sm.is_cut_after {
                for _ in 0..span_interp_count {
                    out_seq_idx += 1;
                    let dst = final_seq_dir.join(format!("{out_seq_idx:08}.png"));
                    copy_or_link(raw_anchor, &dst).map_err(|e| e.to_string())?;
                }
            } else {
                for s in 1..=span_interp_count {
                    out_seq_idx += 1;
                    let frac = (s as f64) / ((span_interp_count + 1) as f64);
                    let sub = (frac * (factor as f64)).round() as usize;
                    let sub_clamped = sub.clamp(1, (factor as usize).saturating_sub(1));
                    let rife_src =
                        rife_out_dir.join(format!("{:08}.png", rife_base + sub_clamped + 1));
                    let dst = final_seq_dir.join(format!("{out_seq_idx:08}.png"));
                    copy_or_link(&rife_src, &dst).map_err(|e| e.to_string())?;
                }
            }
        }

        if !has_exact_lookahead {
            out_seq_idx += 1;
            let last_span = span_maps
                .last()
                .ok_or_else(|| "Missing anchor frame mapping.".to_string())?;
            let last_raw = &raw_frames[last_span.raw_anchor_idx];
            let dst = final_seq_dir.join(format!("{out_seq_idx:08}.png"));
            copy_or_link(last_raw, &dst).map_err(|e| e.to_string())?;
        }
    }

    // 6. Output Naming & After Effects-Ready CFR Encoding
    let clip_stem = sanitize_filename(&req.clip_name);
    let fps_str = format_fps_label(target_fps);
    let file_stem = format!("{clip_stem}-{factor}x-SVFI-{fps_str}fps");

    let staged_target = if is_seq {
        out_dir.join(format!(".requiem_tmp_{}_seq", req.id))
    } else {
        out_dir.join(format!(".requiem_tmp_{}.{ext}", req.id))
    };
    if is_seq {
        let _ = std::fs::remove_dir_all(&staged_target);
        std::fs::create_dir_all(&staged_target).map_err(|e| e.to_string())?;
    } else {
        let _ = std::fs::remove_file(&staged_target);
    }
    let mut stage_guard = StagedOutputGuard::new(staged_target.clone());

    emit(make_event(
        &req.id,
        "running",
        Some(88.0),
        Some("Encoding final output"),
        Some(format!(
            "Encoding {final_frame_count} CFR frames @ {fps_str} fps ({chosen_model_name})..."
        )),
    ));

    let seq_input = final_seq_dir.join("%08d.png").to_string_lossy().to_string();

    let mut vf_parts: Vec<String> = Vec::new();
    if use_enhance && !neural_enhanced {
        vf_parts.push("cas=strength=0.14".into());
    }
    vf_parts.push("pad=ceil(iw/2)*2:ceil(ih/2)*2".into());
    vf_parts.push(
        "scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=spline+accurate_rnd+full_chroma_int".into(),
    );
    if let Some(ref tf) = target_fps_filter {
        vf_parts.push(tf.clone());
    }
    let vf_mp4 = vf_parts.join(",");
    let vf_avi = if use_enhance && !neural_enhanced {
        "cas=strength=0.18,pad=ceil(iw/2)*2:ceil(ih/2)*2".to_string()
    } else if use_enhance {
        "cas=strength=0.14,pad=ceil(iw/2)*2:ceil(ih/2)*2".to_string()
    } else {
        "pad=ceil(iw/2)*2:ceil(ih/2)*2".to_string()
    };
    let vf_prores = if use_enhance && !neural_enhanced {
        "cas=strength=0.18,pad=ceil(iw/2)*2:ceil(ih/2)*2,scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=spline+accurate_rnd+full_chroma_int".to_string()
    } else if use_enhance {
        "cas=strength=0.14,pad=ceil(iw/2)*2:ceil(ih/2)*2,scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=spline+accurate_rnd+full_chroma_int".to_string()
    } else {
        "pad=ceil(iw/2)*2:ceil(ih/2)*2,scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=spline+accurate_rnd+full_chroma_int".to_string()
    };

    let attempts = build_svfi_encoder_attempts(&req.encoder, req.ten_bit, is_16bit);
    let mut encoded_ok = false;
    let mut last_enc_err = String::new();
    let exact_video_dur = (final_frame_count as f64) / target_fps.max(1.0);

    for (enc_name, v_args) in attempts {
        let mut args: Vec<String> = vec!["-y".into()];
        if use_raw_stream {
            args.extend([
                "-f".into(),
                "rawvideo".into(),
                "-pix_fmt".into(),
                "rgb24".into(),
                "-s".into(),
                format!("{width}x{height}"),
                "-framerate".into(),
                fps_rational.clone(),
                "-i".into(),
                raw_seq_path.to_string_lossy().to_string(),
            ]);
        } else {
            args.extend([
                "-framerate".into(),
                fps_rational.clone(),
                "-i".into(),
                seq_input.clone(),
            ]);
        }

        let attach_audio = req.keep_audio && !is_seq;
        if attach_audio {
            if req.trim_enabled && trim_start_sec_for_audio > 0.0 {
                args.extend(["-ss".into(), format!("{trim_start_sec_for_audio:.6}")]);
            }
            if req.trim_enabled && trim_span_for_audio > 0.0 {
                args.extend(["-t".into(), format!("{trim_span_for_audio:.6}")]);
            }
            args.extend(["-i".into(), req.input_path.clone()]);
            args.extend(["-map".into(), "0:v:0".into(), "-map".into(), "1:a:0?".into()]);
        }

        if !is_seq && matches!(req.encoder.as_str(), "h264_hw" | "hevc_hw" | "mov") {
            args.extend([
                "-sws_flags".into(),
                "spline+accurate_rnd+full_chroma_int".into(),
                "-vf".into(),
                vf_mp4.clone(),
                "-r".into(),
                fps_rational.clone(),
                "-fps_mode".into(),
                "cfr".into(),
                "-bf".into(),
                "0".into(),
                "-g".into(),
                "48".into(),
                "-colorspace".into(),
                "bt709".into(),
                "-color_primaries".into(),
                "bt709".into(),
                "-color_trc".into(),
                "bt709".into(),
                "-color_range".into(),
                "tv".into(),
                "-movflags".into(),
                "+faststart".into(),
            ]);
        } else if !is_seq && req.encoder == "prores_422_hq" {
            args.extend([
                "-sws_flags".into(),
                "spline+accurate_rnd+full_chroma_int".into(),
                "-vf".into(),
                vf_prores.clone(),
                "-r".into(),
                fps_rational.clone(),
                "-fps_mode".into(),
                "cfr".into(),
            ]);
        } else if !is_seq {
            args.extend([
                "-vf".into(),
                vf_avi.clone(),
                "-r".into(),
                fps_rational.clone(),
                "-fps_mode".into(),
                "cfr".into(),
            ]);
        }

        args.extend(v_args);

        if attach_audio {
            args.extend(["-af".into(), "apad".into(), "-t".into(), format!("{exact_video_dur:.6}")]);
            if ext == "mov" || ext == "avi" {
                args.extend(["-c:a".into(), "pcm_s16le".into()]);
            } else {
                args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "320k".into()]);
            }
        }

        if is_seq {
            args.push(
                staged_target
                    .join(format!("%08d.{ext}"))
                    .to_string_lossy()
                    .to_string(),
            );
        } else {
            args.push(staged_target.to_string_lossy().to_string());
        }

        let (ok_enc, err_enc) = run_command_tracked(&req.id, &ffmpeg, &args).await?;
        if ok_enc {
            encoded_ok = true;
            emit(make_event(
                &req.id,
                "running",
                Some(97.0),
                Some("Finalizing"),
                Some(format!("Encoded cleanly with {enc_name}.")),
            ));
            break;
        }
        last_enc_err = format!("{enc_name}: {err_enc}");
        emit(make_event(
            &req.id,
            "running",
            Some(90.0),
            Some("Trying fallback encoder"),
            Some(format!("{enc_name} unavailable, falling back...")),
        ));
    }

    if !encoded_ok {
        return Err(if last_enc_err.is_empty() {
            "All video encoders failed.".into()
        } else {
            last_enc_err
        });
    }

    let output_target = unique_output_path(&out_dir, &file_stem, ext, is_seq);
    stage_guard.commit(&output_target)?;
    let out_str = output_target.to_string_lossy().to_string();
    emit(JobEvent {
        id: req.id.clone(),
        kind: "svfi".into(),
        status: "completed".into(),
        progress: Some(100.0),
        stage: Some("Completed".into()),
        speed: None,
        eta: None,
        size_text: None,
        output_path: Some(out_str.clone()),
        output_dir: Some(out_dir.to_string_lossy().to_string()),
        vocals_path: None,
        instrumental_path: None,
        extra_json: None,
        error: None,
        log_line: Some(format!("Saved -> {out_str}")),
        ..Default::default()
    });

    Ok(())
}

pub async fn cancel_svfi_job(id: &str) -> bool {
    CANCELLED_SVFI
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.to_string());
    let pid = ACTIVE_SVFI_PID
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

    fn sample_req() -> SvfiRequest {
        SvfiRequest {
            id: "test".into(),
            input_path: "input.mp4".into(),
            clip_name: "clip".into(),
            model: "rife-v4.26".into(),
            fps_mode: "multiplier".into(),
            factor: 4,
            target_fps: 240.0,
            encoder: "h264_hw".into(),
            ten_bit: false,
            scene_guard: true,
            scene_sensitivity: "balanced".into(),
            dedup_enabled: false,
            dedup_threshold: 1.5,
            flow_scale: "auto".into(),
            temporal_tta: true,
            spatial_tta: false,
            deblock: true,
            cas_sharpen: true,
            detail_enhance: true,
            remove_captions: false,
            keep_audio: true,
            safe_fps_cap: false,
            trim_enabled: false,
            trim_start: "00:00".into(),
            trim_end: "00:10".into(),
            output_dir: None,
        }
    }

    #[test]
    fn sanitize_filename_strips_invalid_windows_chars() {
        assert_eq!(sanitize_filename(" ..clip<1>:test*?. "), "clip_1__test__");
        assert_eq!(sanitize_filename("   ...  "), "clip");
    }

    #[test]
    fn format_fps_label_rounds_cleanly_to_three_decimals() {
        assert_eq!(format_fps_label(240.0), "240");
        assert_eq!(format_fps_label(239.760239), "239.76");
        assert_eq!(format_fps_label(95.904096), "95.904");
    }

    #[test]
    fn normalize_ntsc_preserves_exact_1001_denominator_without_corrupting_integers() {
        let (rat_24, fps_24) = normalize_ntsc_fps(23.9760239, 4, false);
        assert_eq!(rat_24, "96000/1001");
        assert!((fps_24 - 95.904096).abs() < 0.001);

        let (_rat_exact24, fps_exact24) = normalize_ntsc_fps(24.0, 4, false);
        assert!((fps_exact24 - 96.0).abs() < 0.001);

        let (rat_60, fps_60) = normalize_ntsc_fps(59.9400599, 8, false);
        assert_eq!(rat_60, "480000/1001");
        assert!((fps_60 - 479.52048).abs() < 0.001);
    }

    #[test]
    fn parse_ts_supports_seconds_mmss_and_hhmmss() {
        assert_eq!(parse_ts("12.5"), 12.5);
        assert_eq!(parse_ts("02:15"), 135.0);
        assert_eq!(parse_ts("01:02:03"), 3723.0);
    }

    #[test]
    fn compute_effective_factor_clamps_to_multiplier_range() {
        let mut req = sample_req();
        req.factor = 8;
        let (factor, rat, fps, filter) = compute_effective_factor_and_fps(60.0, &req);
        assert_eq!(factor, 8);
        assert!(filter.is_none());
        assert!((fps - 480.0).abs() < 0.01);
        assert!(rat.starts_with("480"));

        req.factor = 10;
        req.safe_fps_cap = true;
        let (capped_f, _, capped_fps, _) = compute_effective_factor_and_fps(60.0, &req);
        assert_eq!(capped_f, 8);
        assert!((capped_fps - 480.0).abs() < 0.01);

        req.safe_fps_cap = false;
        let (uncapped_f, _, uncapped_fps, _) = compute_effective_factor_and_fps(60.0, &req);
        assert_eq!(uncapped_f, 10);
        assert!((uncapped_fps - 600.0).abs() < 0.01);
    }

    #[test]
    fn staged_output_guard_cleans_up_on_failure_and_commits_on_success() {
        let tmp = std::env::temp_dir().join("rq_stage_guard_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create test temp dir");

        let staged_fail = tmp.join(".requiem_tmp_fail.mp4");
        std::fs::write(&staged_fail, vec![1u8; 8192]).expect("write staged fail");
        {
            let _g = StagedOutputGuard::new(staged_fail.clone());
        }
        assert!(!staged_fail.exists(), "staged partial file must be removed on drop");

        let staged_ok = tmp.join(".requiem_tmp_ok.mp4");
        let final_ok = tmp.join("a13-10x-SVFI-600fps.mp4");
        std::fs::write(&staged_ok, vec![2u8; 8192]).expect("write staged ok");
        {
            let mut g = StagedOutputGuard::new(staged_ok.clone());
            g.commit(&final_ok).expect("commit staged file");
        }
        assert!(!staged_ok.exists());
        assert!(final_ok.exists());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
