use crate::models::{AiEngineInfo, BinaryInfo, EngineStatus, MediaProbeResult};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tokio::process::Command;

pub const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Reads a single `\n`-delimited line from a child pipe without aborting on non-UTF-8 bytes.
pub async fn read_lossy_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
) -> Option<String> {
    use tokio::io::AsyncBufReadExt;
    buf.clear();
    match reader.read_until(b'\n', buf).await {
        Ok(0) | Err(_) => None,
        Ok(_) => {
            while matches!(buf.last(), Some(b'\n' | b'\r')) {
                buf.pop();
            }
            Some(String::from_utf8_lossy(buf).into_owned())
        }
    }
}

/// Natural Explorer-style case-insensitive comparator (e.g. `a1` < `a2` < `a10` < `a56`).
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let (mut i, mut j) = (0usize, 0usize);
    while i < ab.len() && j < bb.len() {
        if ab[i].is_ascii_digit() && bb[j].is_ascii_digit() {
            let mut ni = i;
            while ni < ab.len() && ab[ni].is_ascii_digit() {
                ni += 1;
            }
            let mut nj = j;
            while nj < bb.len() && bb[nj].is_ascii_digit() {
                nj += 1;
            }
            let sa = &a[i..ni];
            let sb = &b[j..nj];
            let ta = sa.trim_start_matches('0');
            let tb = sb.trim_start_matches('0');
            let ord = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb)).then_with(|| sa.len().cmp(&sb.len()));
            if ord != Ordering::Equal {
                return ord;
            }
            i = ni;
            j = nj;
        } else {
            let ca = ab[i].to_ascii_lowercase();
            let cb = bb[j].to_ascii_lowercase();
            if ca != cb {
                return ca.cmp(&cb);
            }
            i += 1;
            j += 1;
        }
    }
    ab.len().cmp(&bb.len())
}

#[derive(Debug, Clone)]
pub struct BinaryPaths {
    pub yt_dlp: Option<PathBuf>,
    pub ffmpeg: Option<PathBuf>,
    pub ffprobe: Option<PathBuf>,
    pub python: Option<PathBuf>,
    pub node: Option<PathBuf>,
    pub flow_exe: Option<PathBuf>,
    pub rife_model_dirs: Vec<PathBuf>,
    pub text_remove_script: PathBuf,
    pub enhance_script: PathBuf,
    pub rife_script: PathBuf,
    pub worker_script: PathBuf,
    pub models_dir: PathBuf,
    pub bin_dir: PathBuf,
}

pub fn get_engine_root() -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("engine"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("engine"));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("engine"));
            if let Some(p1) = dir.parent() {
                candidates.push(p1.join("engine"));
                if let Some(p2) = p1.parent() {
                    candidates.push(p2.join("engine"));
                    if let Some(p3) = p2.parent() {
                        candidates.push(p3.join("engine"));
                    }
                }
            }
        }
    }
    for c in candidates {
        if c.exists() {
            return c;
        }
    }
    PathBuf::from("engine")
}

async fn which_binary(name: &str) -> Option<PathBuf> {
    let out = Command::new("where.exe")
        .arg(name)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    s.lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && Path::new(l).exists())
        .map(PathBuf::from)
}

pub async fn resolve_binaries() -> BinaryPaths {
    let engine_root = get_engine_root();
    let bin_dir = engine_root.join("bin");
    let models_dir = engine_root.join("models");
    let _ = std::fs::create_dir_all(&models_dir);

    let yt_local = bin_dir.join("yt-dlp.exe");
    let yt_dlp = if yt_local.exists() {
        Some(yt_local)
    } else {
        which_binary("yt-dlp.exe").await
    };

    let ff_local = bin_dir.join("ffmpeg.exe");
    let ff_fourthwall = PathBuf::from(r"C:\Users\4real\Desktop\Scripts\FourthWall\bin\ffmpeg.exe");
    let ffmpeg = if ff_local.exists() {
        Some(ff_local)
    } else if ff_fourthwall.exists() {
        Some(ff_fourthwall)
    } else {
        which_binary("ffmpeg.exe").await
    };

    let fp_local = bin_dir.join("ffprobe.exe");
    let ffprobe = if fp_local.exists() {
        Some(fp_local)
    } else {
        which_binary("ffprobe.exe").await
    };

    let py_local = engine_root.join(".venv").join("Scripts").join("python.exe");
    let python = if py_local.exists() {
        Some(py_local)
    } else {
        None
    };

    let node_local = PathBuf::from(r"C:\Program Files\nodejs\node.exe");
    let node = if node_local.exists() {
        Some(node_local)
    } else {
        which_binary("node.exe").await
    };

    let flow_candidates = [
        engine_root.join("rife").join("rife-ncnn-vulkan.exe"),
        PathBuf::from(r"C:\Users\4real\Desktop\Scripts\Requiem-RIFE-Assets\flow.exe"),
        engine_root.join("rife").join("flow.exe"),
    ];
    let flow_exe = flow_candidates.into_iter().find(|p| p.exists());

    let rife_model_dirs: Vec<PathBuf> = [
        engine_root.join("rife").join("model"),
        PathBuf::from(r"C:\Users\4real\Desktop\Scripts\Requiem-RIFE-Assets\model"),
    ]
    .into_iter()
    .filter(|p| p.exists())
    .collect();

    let text_remove_script = engine_root.join("worker_text_remove.py");
    let enhance_script = engine_root.join("worker_enhance.py");
    let rife_script = engine_root.join("worker_rife.py");
    let worker_script = engine_root.join("worker_separate.py");

    BinaryPaths {
        yt_dlp,
        ffmpeg,
        ffprobe,
        python,
        node,
        flow_exe,
        rife_model_dirs,
        text_remove_script,
        enhance_script,
        rife_script,
        worker_script,
        models_dir,
        bin_dir,
    }
}

pub async fn get_engine_status() -> EngineStatus {
    let bins = resolve_binaries().await;

    let yt_fut = async {
        match &bins.yt_dlp {
            Some(p) => {
                let out = Command::new(p)
                    .arg("--version")
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                    .await;
                match out {
                    Ok(o) if o.status.success() => BinaryInfo {
                        ready: true,
                        version: String::from_utf8_lossy(&o.stdout).trim().to_string(),
                        path: p.to_string_lossy().to_string(),
                    },
                    _ => BinaryInfo {
                        ready: false,
                        version: "error".into(),
                        path: p.to_string_lossy().to_string(),
                    },
                }
            }
            None => BinaryInfo {
                ready: false,
                version: "missing".into(),
                path: String::new(),
            },
        }
    };

    let ff_fut = async {
        match &bins.ffmpeg {
            Some(p) => {
                let out = Command::new(p)
                    .arg("-version")
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                    .await;
                match out {
                    Ok(o) if o.status.success() => {
                        let txt = String::from_utf8_lossy(&o.stdout);
                        let ver = txt
                            .split_whitespace()
                            .nth(2)
                            .unwrap_or("ready")
                            .to_string();
                        BinaryInfo {
                            ready: true,
                            version: ver,
                            path: p.to_string_lossy().to_string(),
                        }
                    }
                    _ => BinaryInfo {
                        ready: false,
                        version: "error".into(),
                        path: p.to_string_lossy().to_string(),
                    },
                }
            }
            None => BinaryInfo {
                ready: false,
                version: "missing".into(),
                path: String::new(),
            },
        }
    };

    let nvenc_fut = async {
        match &bins.ffmpeg {
            Some(p) => {
                let out = Command::new(p)
                    .args(["-hide_banner", "-encoders"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                    .await;
                match out {
                    Ok(o) if o.status.success() => {
                        String::from_utf8_lossy(&o.stdout).contains("h264_nvenc")
                    }
                    _ => false,
                }
            }
            None => false,
        }
    };

    let ai_fut = async {
        match &bins.python {
            Some(p) => {
                let script = concat!(
                    "import json, importlib.metadata as m; ",
                    "ver = m.version('audio-separator'); ",
                    "import torch, onnxruntime as ort; ",
                    "prov = ort.get_available_providers(); ",
                    "backend = 'CUDA' if torch.cuda.is_available() else ('DirectML' if 'DmlExecutionProvider' in prov else 'CPU'); ",
                    "print(json.dumps({'version': ver, 'backend': backend}))"
                );
                let out = Command::new(p)
                    .args(["-c", script])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                    .await;
                match out {
                    Ok(o) if o.status.success() => {
                        if let Ok(v) = serde_json::from_slice::<Value>(&o.stdout) {
                            AiEngineInfo {
                                ready: true,
                                version: v["version"].as_str().unwrap_or("ready").to_string(),
                                backend: v["backend"].as_str().unwrap_or("CPU").to_string(),
                                python_path: p.to_string_lossy().to_string(),
                            }
                        } else {
                            AiEngineInfo {
                                ready: false,
                                version: "error".into(),
                                backend: "Unavailable".into(),
                                python_path: p.to_string_lossy().to_string(),
                            }
                        }
                    }
                    _ => AiEngineInfo {
                        ready: false,
                        version: "not installed".into(),
                        backend: "Unavailable".into(),
                        python_path: p.to_string_lossy().to_string(),
                    },
                }
            }
            None => AiEngineInfo {
                ready: false,
                version: "not installed".into(),
                backend: "Unavailable".into(),
                python_path: String::new(),
            },
        }
    };

    let gpu_fut = async {
        let out = Command::new("nvidia-smi")
            .args(["--query-gpu=name", "--format=csv,noheader"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .await;
        match out {
            Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout)
                .lines()
                .next()
                .unwrap_or("CPU")
                .trim()
                .to_string(),
            _ => "Integrated / CPU".to_string(),
        }
    };

    let (yt_dlp, ffmpeg, nvenc_ready, ai_engine, gpu_name) =
        tokio::join!(yt_fut, ff_fut, nvenc_fut, ai_fut, gpu_fut);

    let mut cached_models = HashMap::new();
    cached_models.insert(
        "mel_band_roformer".to_string(),
        bins.models_dir
            .join("model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt")
            .exists(),
    );
    cached_models.insert(
        "mdx_inst_hq".to_string(),
        bins.models_dir.join("UVR-MDX-NET-Inst_HQ_3.onnx").exists(),
    );
    cached_models.insert(
        "htdemucs_ft".to_string(),
        bins.models_dir.join("htdemucs_ft.yaml").exists(),
    );
    cached_models.insert(
        "enhance".to_string(),
        bins.models_dir
            .join("enhance")
            .join("2x_OpenProteus_Compact_i2_70K.pth")
            .exists(),
    );

    let mut rife_models = Vec::new();
    for rm_dir in &bins.rife_model_dirs {
        if let Ok(entries) = std::fs::read_dir(rm_dir) {
            for ent in entries.flatten() {
                let p = ent.path();
                if p.is_dir() && p.join("flownet.param").exists() && p.join("flownet.bin").exists() {
                    if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                        let s = name.to_string();
                        if !rife_models.contains(&s) {
                            rife_models.push(s);
                        }
                    }
                }
            }
        }
    }
    rife_models.sort();
    let rife_ready = (bins.python.is_some() && bins.rife_script.exists())
        || (bins.flow_exe.is_some() && !rife_models.is_empty());

    EngineStatus {
        yt_dlp,
        ffmpeg,
        ai_engine,
        gpu_name,
        nvenc_ready,
        rife_ready,
        rife_models,
        cached_models,
    }
}

pub async fn probe_media_file(file_path: String) -> Result<MediaProbeResult, String> {
    let bins = resolve_binaries().await;
    let p = Path::new(&file_path);
    let meta = std::fs::metadata(p).map_err(|e| e.to_string())?;
    let file_name = p
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| file_path.clone());
    let ext = p
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    let is_video_ext = matches!(
        ext.as_str(),
        ".mp4" | ".mkv" | ".mov" | ".avi" | ".webm" | ".m4v"
    );

    let Some(ffprobe) = bins.ffprobe else {
        return Ok(MediaProbeResult {
            path: file_path,
            file_name,
            is_video: is_video_ext,
            duration: 0.0,
            sample_rate: 48000,
            channels: 2,
            width: None,
            height: None,
            fps: None,
            codec: ext.trim_start_matches('.').to_uppercase(),
            size_bytes: meta.len(),
        });
    };

    let out = Command::new(ffprobe)
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            &file_path,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .await;

    if let Ok(o) = out {
        if o.status.success() {
            if let Ok(v) = serde_json::from_slice::<Value>(&o.stdout) {
                let streams = v["streams"].as_array();
                let video_s = streams.and_then(|arr| {
                    arr.iter()
                        .find(|s| s["codec_type"].as_str() == Some("video"))
                });
                let audio_s = streams.and_then(|arr| {
                    arr.iter()
                        .find(|s| s["codec_type"].as_str() == Some("audio"))
                });

                let duration = v["format"]["duration"]
                    .as_str()
                    .and_then(|d| d.parse::<f64>().ok())
                    .unwrap_or(0.0);
                let sample_rate = audio_s
                    .and_then(|s| s["sample_rate"].as_str())
                    .and_then(|r| r.parse::<u32>().ok())
                    .unwrap_or(48000);
                let channels = audio_s
                    .and_then(|s| s["channels"].as_u64())
                    .map(|c| c as u32)
                    .unwrap_or(2);
                let width = video_s.and_then(|s| s["width"].as_u64()).map(|n| n as u32);
                let height = video_s.and_then(|s| s["height"].as_u64()).map(|n| n as u32);
                let fps = video_s
                    .and_then(|s| s["r_frame_rate"].as_str())
                    .and_then(|r| {
                        let mut parts = r.split('/');
                        let num = parts.next()?.parse::<f64>().ok()?;
                        let den = parts.next()?.parse::<f64>().ok()?;
                        if den > 0.0 {
                            Some((num / den * 100.0).round() / 100.0)
                        } else {
                            None
                        }
                    });
                let codec = video_s
                    .or(audio_s)
                    .and_then(|s| s["codec_name"].as_str())
                    .unwrap_or(ext.trim_start_matches('.'))
                    .to_uppercase();

                return Ok(MediaProbeResult {
                    path: file_path,
                    file_name,
                    is_video: video_s.is_some() || is_video_ext,
                    duration,
                    sample_rate,
                    channels,
                    width,
                    height,
                    fps,
                    codec,
                    size_bytes: meta.len(),
                });
            }
        }
    }

    Ok(MediaProbeResult {
        path: file_path,
        file_name,
        is_video: is_video_ext,
        duration: 0.0,
        sample_rate: 48000,
        channels: 2,
        width: None,
        height: None,
        fps: None,
        codec: ext.trim_start_matches('.').to_uppercase(),
        size_bytes: meta.len(),
    })
}

/// Generates or returns a cached fast-seek WebView2-compatible H.264 MP4 preview proxy
/// in `%TEMP%/requiem_previews` so AVI / MKV / ProRes / 10-bit clips preview smoothly.
pub async fn prepare_video_preview(file_path: String) -> Result<String, String> {
    let bins = resolve_binaries().await;
    let ffmpeg = bins
        .ffmpeg
        .ok_or_else(|| "FFmpeg binary not found for preview generation.".to_string())?;
    let src = Path::new(&file_path);
    let meta = std::fs::metadata(src).map_err(|e| e.to_string())?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let mut hash: u64 = 0xcbf29ce484222325;
    for b in file_path.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash ^= mtime ^ meta.len();

    let preview_dir = std::env::temp_dir().join("requiem_previews");
    let _ = std::fs::create_dir_all(&preview_dir);
    let proxy_path = preview_dir.join(format!("preview_{hash:016x}.mp4"));

    if proxy_path.exists() && std::fs::metadata(&proxy_path).map(|m| m.len() > 1024).unwrap_or(false) {
        return Ok(proxy_path.to_string_lossy().to_string());
    }

    // Prune older preview proxies so %TEMP% stays bounded (< 8 cached proxies)
    if let Ok(entries) = std::fs::read_dir(&preview_dir) {
        let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.is_file() {
                    let mod_t = e.metadata().ok()?.modified().ok()?;
                    Some((mod_t, p))
                } else {
                    None
                }
            })
            .collect();
        if files.len() >= 8 {
            files.sort_by_key(|(t, _)| *t);
            for (_, old_p) in files.iter().take(files.len() - 6) {
                let _ = std::fs::remove_file(old_p);
            }
        }
    }

    let tmp_out = preview_dir.join(format!("preview_{hash:016x}.tmp.mp4"));
    let _ = std::fs::remove_file(&tmp_out);
    let vf = "scale=w='min(iw,1280)':h=-2:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p";

    let attempts: Vec<Vec<&str>> = vec![
        vec!["-c:v", "h264_nvenc", "-preset", "p1", "-rc", "constqp", "-qp", "22"],
        vec!["-c:v", "libx264", "-preset", "ultrafast", "-crf", "22"],
    ];

    for codec_args in attempts {
        let mut args = vec![
            "-y",
            "-i",
            &file_path,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-vf",
            vf,
            "-bf",
            "0",
            "-g",
            "12",
            "-pix_fmt",
            "yuv420p",
        ];
        args.extend(codec_args);
        args.extend([
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            tmp_out.to_str().unwrap_or(""),
        ]);

        let out = Command::new(&ffmpeg)
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .await;

        if matches!(out, Ok(o) if o.status.success())
            && tmp_out.exists()
            && std::fs::rename(&tmp_out, &proxy_path).is_ok()
        {
            return Ok(proxy_path.to_string_lossy().to_string());
        }
        let _ = std::fs::remove_file(&tmp_out);
    }

    Err("Could not generate video preview proxy.".into())
}

/// Terminates a spawned process and all of its child processes on Windows.
pub async fn kill_process_tree(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/pid", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_cmp_orders_numeric_stems_like_explorer() {
        let mut names = vec!["a10.avi", "a2.avi", "a1.avi", "a56.avi", "a13.avi", "a9.avi"];
        names.sort_by(|x, y| natural_cmp(x, y));
        assert_eq!(names, vec!["a1.avi", "a2.avi", "a9.avi", "a10.avi", "a13.avi", "a56.avi"]);
    }

    #[tokio::test]
    async fn read_lossy_line_survives_invalid_utf8_bytes() {
        let data = b"[PROGRESS] 3|RIFE|RTX 5060 \xb7 scale=1\n[PROGRESS] 6.3|Interpolating|Frame 10/291\r\n";
        let mut reader = tokio::io::BufReader::new(&data[..]);
        let mut buf = Vec::new();
        let line1 = read_lossy_line(&mut reader, &mut buf).await.expect("first line");
        let line2 = read_lossy_line(&mut reader, &mut buf).await.expect("second line");
        let eof = read_lossy_line(&mut reader, &mut buf).await;
        assert!(line1.starts_with("[PROGRESS] 3|RIFE|RTX 5060"));
        assert_eq!(line2, "[PROGRESS] 6.3|Interpolating|Frame 10/291");
        assert!(eof.is_none());
    }
}
