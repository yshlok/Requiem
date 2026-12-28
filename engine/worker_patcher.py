#!/usr/bin/env python3
"""
Requiem Patcher Worker (ShoreUploader-compatible TikTok Bypass Engine)

Modes:
  - no_compression: Lossless video remux + encoder SEI/metadata scrub + two-track
                    AAC LFE-tail sample-description switch via engine/aac_lfe_switch.py
                    (up to 4K 3840x2160, <= 120 fps).
  - hdr:            Inverse tone-mapped SDR (BT.709) -> HDR10 (BT.2020 PQ 10-bit libx265)
                    using a 65^3 tetrahedral LUT + Shore MP4 scrub & LFE switch patcher
                    (up to 1080p / 2400x1080, <= 90 fps; presets: natural | vivid).

Modular structure mirrors C:\\Users\\4real\\Downloads\\Shore-Backend-Code so upstream
Shore updates (engine/shore_patch_video.py and engine/aac_lfe_switch.py) drop in cleanly.
"""

import argparse
import json
import math
import os
from pathlib import Path
import random
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from typing import Dict, List, Optional, Tuple

ENGINE_DIR = Path(__file__).resolve().parent
SHORE_PATCHER_PY = ENGINE_DIR / "shore_patch_video.py"

NO_WINDOWS_FLAGS = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0

# --- Limits (mirrors lib/modes.ts) ---
MAX_LONG_EDGE = 3840
MAX_SHORT_EDGE = 2160
FPS_LIMIT = 120.01

HDR_MAX_SHORT_EDGE = 1080
HDR_MAX_LONG_EDGE = 2400
HDR_FPS_LIMIT = 90.01
MIN_PATCHABLE_FRAME = 15

# --- HDR LUT constants (mirrors lib/hdr-lut.ts) ---
HDR_PRESETS = {
    "natural": {"whiteNits": 400, "midLift": 0.78, "knee": 0.65, "peakNits": 800, "saturation": 1.0},
    "vivid": {"whiteNits": 500, "midLift": 0.70, "knee": 0.45, "peakNits": 1000, "saturation": 1.12},
}

PQ_M1 = 2610.0 / 16384.0
PQ_M2 = (2523.0 / 4096.0) * 128.0
PQ_C1 = 3424.0 / 4096.0
PQ_C2 = (2413.0 / 4096.0) * 32.0
PQ_C3 = (2392.0 / 4096.0) * 32.0

M709_2020 = (
    (0.6274040, 0.3292820, 0.0433136),
    (0.0690970, 0.9195400, 0.0113612),
    (0.0163916, 0.0880132, 0.8955950),
)

STANDARD_RATES: List[Tuple[float, str]] = [
    (24000 / 1001, "24000/1001"),
    (24.0, "24"),
    (25.0, "25"),
    (30000 / 1001, "30000/1001"),
    (30.0, "30"),
    (48.0, "48"),
    (50.0, "50"),
    (60000 / 1001, "60000/1001"),
    (60.0, "60"),
    (90.0, "90"),
    (100.0, "100"),
    (120000 / 1001, "120000/1001"),
    (120.0, "120"),
]


def emit_progress(percent: float, stage: str, message: str = "") -> None:
    print(f"[PROGRESS] {percent:.1f}|{stage}|{message}", flush=True)


def run_capture(cmd: List[str], cwd: Optional[str] = None, env: Optional[Dict[str, str]] = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NO_WINDOWS_FLAGS,
    )


def fmt_fps(fps: float) -> str:
    return f"{fps:.0f}" if abs(fps - round(fps)) < 1e-4 else f"{fps:.2f}"


def parse_rate(r: Optional[str]) -> Optional[float]:
    if not r or "/" not in r:
        try:
            v = float(r or "")
            return v if v > 0 else None
        except ValueError:
            return None
    parts = r.split("/", 1)
    try:
        n, d = float(parts[0]), float(parts[1])
        return n / d if n > 0 and d > 0 else None
    except ValueError:
        return None


def pick_rate(avg_r: Optional[str], r_frame: Optional[str]) -> Optional[Tuple[float, str]]:
    fps = parse_rate(avg_r) or parse_rate(r_frame)
    if not fps:
        return None
    best: Optional[Tuple[float, str]] = None
    for std_fps, std_str in STANDARD_RATES:
        if abs(fps - std_fps) / std_fps < 0.0003:
            if best is None or abs(fps - std_fps) < abs(fps - best[0]):
                best = (std_fps, std_str)
    if best is not None:
        return best
    return (fps, str(round(fps * 1000.0) / 1000.0))


def probe_no_compression(ffprobe_bin: str, file_path: str, cwd: str) -> Dict:
    res = run_capture(
        [
            ffprobe_bin,
            "-v", "error",
            "-protocol_whitelist", "file",
            "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm",
            "-select_streams", "V:0",
            "-show_entries",
            "stream=codec_name,color_transfer,color_primaries,color_space,width,height,avg_frame_rate,r_frame_rate"
            ":stream_side_data=side_data_type,dv_profile,dv_level,rpu_present_flag,el_present_flag,bl_present_flag,dv_bl_signal_compatibility_id",
            "-of", "json",
            file_path,
        ],
        cwd=cwd,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or "ffprobe failed reading video track.")
    info = json.loads(res.stdout or "{}")
    streams = info.get("streams") or []
    if not streams:
        raise RuntimeError("No video track found in this file.")
    v = streams[0]
    fps = parse_rate(v.get("avg_frame_rate")) or parse_rate(v.get("r_frame_rate"))
    w, h, codec = v.get("width"), v.get("height"), v.get("codec_name")
    if not fps or not math.isfinite(fps) or fps <= 0 or not w or not h or not codec:
        raise RuntimeError("Invalid or corrupt video stream metadata.")
    dv = next((s for s in (v.get("side_data_list") or []) if s.get("side_data_type") == "DOVI configuration record"), None)
    return {
        "fps": fps,
        "width": int(w),
        "height": int(h),
        "codec": str(codec),
        "transfer": v.get("color_transfer"),
        "primaries": v.get("color_primaries"),
        "space": v.get("color_space"),
        "dolbyVision": json.dumps(dv, sort_keys=True) if dv else None,
    }


def read_source_full(ffprobe_bin: str, file_path: str) -> Dict:
    res = run_capture(
        [ffprobe_bin, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file_path]
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or "Failed to inspect source media.")
    data = json.loads(res.stdout or "{}")
    streams = data.get("streams") or []
    v = next((s for s in streams if s.get("codec_type") == "video"), None)
    if not v:
        raise RuntimeError("No video track found in this file.")
    rate_pick = pick_rate(v.get("avg_frame_rate"), v.get("r_frame_rate"))
    if not rate_pick or not v.get("width") or not v.get("height"):
        raise RuntimeError("Could not determine resolution or frame rate.")
    duration = float(v.get("duration") or 0) or float((data.get("format") or {}).get("duration") or 0)
    if duration <= 0:
        raise RuntimeError("Source video has invalid duration.")
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    return {
        "width": int(v["width"]),
        "height": int(v["height"]),
        "fps": rate_pick[0],
        "rate": rate_pick[1],
        "durationSec": duration,
        "hasAudio": audio is not None,
        "colorTransfer": str(v.get("color_transfer") or ""),
        "audioCodec": audio.get("codec_name") if audio else None,
        "audioProfile": audio.get("profile") if audio else None,
        "audioChannels": int(audio["channels"]) if audio and str(audio.get("channels", "")).isdigit() else None,
        "audioRate": int(audio["sample_rate"]) if audio and str(audio.get("sample_rate", "")).isdigit() else None,
    }


def check_source_limits(w: int, h: int, fps: float) -> Optional[str]:
    long_edge = max(w, h)
    short_edge = min(w, h)
    if long_edge > MAX_LONG_EDGE or short_edge > MAX_SHORT_EDGE:
        return f"This video is {w}x{h}. No Compression only accepts videos up to 4K (3840x2160)."
    if fps >= FPS_LIMIT:
        return f"This video is {fmt_fps(fps)} fps. No Compression only accepts videos up to 120 fps."
    return None


def check_hdr_source(w: int, h: int, fps: float) -> Optional[str]:
    ok_size = min(w, h) <= HDR_MAX_SHORT_EDGE and max(w, h) <= HDR_MAX_LONG_EDGE
    ok_fps = fps < HDR_FPS_LIMIT
    if ok_size and ok_fps:
        return None
    return f"This video is {w}x{h} at {fmt_fps(fps)} fps. SDR -> HDR only accepts videos up to 1080p and 90 fps."


def run_shore_patch_video(input_mp4: str, work_dir: str, extra_env: Dict[str, str]) -> str:
    if not SHORE_PATCHER_PY.is_file():
        raise RuntimeError(f"Missing core patcher script: {SHORE_PATCHER_PY}")
    patched_path = os.path.join(work_dir, "patched.mp4")
    if os.path.exists(patched_path):
        os.remove(patched_path)

    env = dict(extra_env)
    env["TMPDIR"] = work_dir
    env["TEMP"] = work_dir
    env["TMP"] = work_dir
    env["PYTHONIOENCODING"] = "utf-8"

    res = run_capture(
        [sys.executable, "-I", str(SHORE_PATCHER_PY), os.path.basename(input_mp4), "patched.mp4", "--remux-only"],
        cwd=work_dir,
        env=env,
    )
    combined = (res.stdout or "") + "\n" + (res.stderr or "")
    warned = "WARNING: verification failed" in combined
    if res.returncode != 0 or warned or not os.path.isfile(patched_path) or os.path.getsize(patched_path) == 0:
        if "Input file has no video stream" in combined:
            raise RuntimeError("No video track found in this file.")
        m = re.search(r"--remux-only cannot copy (\S+) video into MP4", combined)
        if m:
            if "cannot copy prores video" in combined:
                raise RuntimeError("ProRes exports cannot be losslessly remuxed for web upload. Export H.264 or H.265 first.")
            raise RuntimeError(f"{m.group(1).upper()} cannot be remuxed directly into TikTok MP4. Export H.264 or H.265 first.")
        tail = "\n".join(combined.strip().splitlines()[-8:])
        raise RuntimeError(f"MP4 container patcher failed: {tail}" if tail else "MP4 container patcher failed.")
    return patched_path


def pq_encode(nits: float) -> float:
    y = max(0.0, nits) / 10000.0
    p = y ** PQ_M1
    return ((PQ_C1 + PQ_C2 * p) / (1.0 + PQ_C3 * p)) ** PQ_M2


def build_hdr_cube(strength: str, size: int = 65) -> str:
    preset = HDR_PRESETS[strength]
    white_nits = preset["whiteNits"]
    mid_lift = preset["midLift"]
    knee = preset["knee"]
    peak_nits = preset["peakNits"]
    sat = preset["saturation"]

    toe = 0.005
    toe_gain = toe ** (mid_lift - 1.0)
    black_gain = white_nits * toe_gain

    # Precompute EOTF table for grid points 0..size-1
    n = float(size - 1)
    eotf = [(i / n) ** 2.4 for i in range(size)]
    lines = [
        f'TITLE "ShoreUploader SDR to HDR10 ({strength})"',
        f"LUT_3D_SIZE {size}",
        "DOMAIN_MIN 0 0 0",
        "DOMAIN_MAX 1 1 1",
    ]
    m0, m1, m2 = M709_2020
    k_span = 1.0 - knee
    knee_delta = peak_nits - white_nits

    for bi in range(size):
        b_lin0 = eotf[bi]
        for gi in range(size):
            g_lin0 = eotf[gi]
            for ri in range(size):
                r_lin0 = eotf[ri]
                Y = 0.2126 * r_lin0 + 0.7152 * g_lin0 + 0.0722 * b_lin0
                if sat != 1.0:
                    R = max(0.0, Y + (r_lin0 - Y) * sat)
                    G = max(0.0, Y + (g_lin0 - Y) * sat)
                    B = max(0.0, Y + (b_lin0 - Y) * sat)
                else:
                    R, G, B = r_lin0, g_lin0, b_lin0

                if Y > 1e-6:
                    lifted = Y * toe_gain if Y < toe else (Y ** mid_lift)
                    lum = white_nits * lifted
                    if Y > knee:
                        t = min(1.0, (Y - knee) / k_span)
                        lum += knee_delta * t * t
                    gain = lum / Y
                else:
                    gain = black_gain

                R *= gain
                G *= gain
                B *= gain

                R2 = m0[0] * R + m0[1] * G + m0[2] * B
                G2 = m1[0] * R + m1[1] * G + m1[2] * B
                B2 = m2[0] * R + m2[1] * G + m2[2] * B

                top = max(R2, G2, B2)
                if top > peak_nits:
                    k = peak_nits / top
                    R2 *= k
                    G2 *= k
                    B2 *= k

                lines.append(f"{pq_encode(R2):.6f} {pq_encode(G2):.6f} {pq_encode(B2):.6f}")
    return "\n".join(lines) + "\n"


def hdr10_params(strength: str) -> str:
    preset = HDR_PRESETS[strength]
    return ":".join([
        "hdr10=1",
        "hdr10-opt=1",
        "repeat-headers=1",
        "colorprim=bt2020",
        "transfer=smpte2084",
        "colormatrix=bt2020nc",
        "range=limited",
        "master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)",
        f"max-cll={preset['peakNits']},{preset['whiteNits']}",
    ])


def noise_wav_bytes(samples: int, rate: int, all_noise: bool) -> bytes:
    header = bytearray(44)
    header[0:4] = b"RIFF"
    struct.pack_into("<I", header, 4, 36 + samples * 2)
    header[8:16] = b"WAVEfmt "
    struct.pack_into("<I", header, 16, 16)
    struct.pack_into("<H", header, 20, 1)
    struct.pack_into("<H", header, 22, 1)
    struct.pack_into("<I", header, 24, rate)
    struct.pack_into("<I", header, 28, rate * 2)
    struct.pack_into("<H", header, 32, 2)
    struct.pack_into("<H", header, 34, 16)
    header[36:40] = b"data"
    struct.pack_into("<I", header, 40, samples * 2)

    pcm = bytearray(samples * 2)
    start_idx = 0 if all_noise else max(0, samples - rate)
    for i in range(start_idx, samples):
        struct.pack_into("<h", pcm, i * 2, random.randint(-1, 1))
    return bytes(header) + bytes(pcm)


def audio_tail_sizes(ffprobe_bin: str, file_path: str) -> List[int]:
    res = run_capture([
        ffprobe_bin, "-v", "error", "-select_streams", "a:0",
        "-show_entries", "packet=size", "-of", "csv=p=0", file_path,
    ])
    vals = [int(line.strip()) for line in (res.stdout or "").splitlines() if line.strip().isdigit()]
    return [v for v in vals if v > 0][-4:]


def layout_change_at(ffprobe_bin: str, file_path: str) -> Optional[float]:
    res = run_capture([
        ffprobe_bin, "-v", "error", "-select_streams", "a:0",
        "-show_entries", "frame=pts_time,channel_layout", "-of", "csv=p=0", file_path,
    ])
    first: Optional[str] = None
    for line in (res.stdout or "").splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split(",", 1)
        pts = parts[0]
        layout = parts[1] if len(parts) > 1 else ""
        if first is None:
            first = layout
        elif layout != first:
            try:
                return float(pts)
            except ValueError:
                return None
    return None


def run_no_compression(input_path: Path, output_path: Path, ffprobe_bin: str, env: Dict[str, str]) -> None:
    emit_progress(8, "Probing video stream", f"Inspecting {input_path.name}...")
    with tempfile.TemporaryDirectory(prefix="requiem_patch_nc_") as td:
        src_copy = os.path.join(td, f"input{input_path.suffix or '.mp4'}")
        shutil.copy2(input_path, src_copy)

        before = probe_no_compression(ffprobe_bin, os.path.basename(src_copy), td)
        limit_err = check_source_limits(before["width"], before["height"], before["fps"])
        if limit_err:
            raise RuntimeError(limit_err)

        emit_progress(35, "Patching MP4 & AAC LFE tracks", f"{before['width']}x{before['height']} @ {fmt_fps(before['fps'])} fps (lossless remux)")
        patched = run_shore_patch_video(src_copy, td, env)

        emit_progress(82, "Verifying stream integrity", "Checking bit-exact metadata & color tags...")
        after = probe_no_compression(ffprobe_bin, os.path.basename(patched), td)
        if (
            before["width"] != after["width"]
            or before["height"] != after["height"]
            or before["codec"] != after["codec"]
            or abs(after["fps"] / before["fps"] - 1.0) > 0.0003
            or (before["dolbyVision"] and before["dolbyVision"] != after["dolbyVision"])
            or (before["transfer"] and before["transfer"] != after["transfer"])
            or (before["primaries"] and before["primaries"] != after["primaries"])
            or (before["space"] and before["space"] != after["space"])
        ):
            raise RuntimeError("Output verification failed: video stream properties drifted.")

        output_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(patched, str(output_path))
    emit_progress(100, "Patched", f"Saved -> {output_path.name}")


def run_hdr(input_path: Path, output_path: Path, strength: str, ffmpeg_bin: str, ffprobe_bin: str, env: Dict[str, str]) -> None:
    emit_progress(5, "Inspecting SDR source", f"Checking resolution & transfer tags for {input_path.name}...")
    src = read_source_full(ffprobe_bin, str(input_path))
    if src["colorTransfer"] in ("smpte2084", "arib-std-b67"):
        raise RuntimeError("This video is already HDR. HDR conversion expects an SDR BT.709 source.")
    limit_err = check_hdr_source(src["width"], src["height"], src["fps"])
    if limit_err:
        raise RuntimeError(limit_err)

    with tempfile.TemporaryDirectory(prefix="requiem_patch_hdr_") as td:
        emit_progress(12, "Building 65^3 HDR10 LUT", f"Preset: {strength.title()} (BT.709 -> BT.2020 PQ)")
        cube_path = os.path.join(td, "hdr.cube")
        with open(cube_path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(build_hdr_cube(strength))

        copy_audio = False
        if (
            src["hasAudio"]
            and src["audioCodec"] == "aac"
            and src["audioProfile"] in (None, "LC")
            and src["audioChannels"] == 2
            and layout_change_at(ffprobe_bin, str(input_path)) is None
        ):
            copy_audio = True

        rate = src["audioRate"] if (src["audioRate"] and src["audioRate"] >= 8000) else 48000
        inputs: List[str] = ["-i", str(input_path)]
        maps: List[str] = ["[v]"]
        audio_opts: List[str] = []
        audio_graph = ""

        if copy_audio:
            maps.extend(["-map", "0:a:0"])
            audio_opts.extend(["-c:a", "copy"])
        else:
            end_sample = math.ceil((src["durationSec"] * rate) / 1024.0) * 1024
            wav_path = os.path.join(td, "tail.wav")
            with open(wav_path, "wb") as fh:
                fh.write(noise_wav_bytes(end_sample, rate, not src["hasAudio"]))

            audio_in = "0:a:0"
            if src["hasAudio"]:
                cut = layout_change_at(ffprobe_bin, str(input_path))
                if cut:
                    trimmed_m4a = os.path.join(td, "audio.m4a")
                    tr = run_capture([
                        ffmpeg_bin, "-v", "error", "-y", "-i", str(input_path),
                        "-map", "0:a:0", "-c", "copy", "-t", str(cut), trimmed_m4a,
                    ])
                    if tr.returncode == 0 and os.path.isfile(trimmed_m4a):
                        inputs.extend(["-i", trimmed_m4a])
                        audio_in = "1:a:0"

            wav_idx = len(inputs) // 2
            inputs.extend(["-i", wav_path])
            if src["hasAudio"]:
                audio_graph = (
                    f"[{audio_in}]aresample={rate},aformat=sample_fmts=fltp:channel_layouts=stereo,apad[s];"
                    f"[s][{wav_idx}:a:0]amix=inputs=2:duration=shortest:normalize=0,atrim=end_sample={end_sample}[a]"
                )
            else:
                audio_graph = f"[{wav_idx}:a:0]aformat=channel_layouts=stereo,atrim=end_sample={end_sample}[a]"
            maps.extend(["-map", "[a]"])
            audio_opts.extend(["-c:a", "aac", "-b:a", "192k", "-ar", str(rate), "-ac", "2"])

        escaped_cube = cube_path.replace("\\", "/").replace(":", "\\:")
        even = (src["width"] % 2 == 0) and (src["height"] % 2 == 0)
        scale_even = "" if even else ",scale=trunc(iw/2)*2:trunc(ih/2)*2"
        video_graph = (
            "[0:v:0]scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,"
            "format=gbrp16le,"
            f"lut3d=file='{escaped_cube}':interp=tetrahedral,"
            f"scale=out_color_matrix=bt2020:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p10le{scale_even}[v]"
        )
        full_graph = video_graph + (f";{audio_graph}" if audio_graph else "")

        encoded_mp4 = os.path.join(td, "hdr.mp4")
        ff_cmd = [
            ffmpeg_bin, "-v", "error", "-nostats", "-progress", "pipe:1", "-y",
            *inputs,
            "-filter_complex", full_graph,
            "-map", maps[0],
            *maps[1:],
            "-map_metadata", "-1", "-fps_mode", "passthrough",
            "-c:v", "libx265", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p10le",
            "-x265-params", f"{hdr10_params(strength)}:log-level=error",
            "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv",
            "-tag:v", "hvc1",
            *audio_opts,
            "-movflags", "+faststart",
            encoded_mp4,
        ]

        emit_progress(18, "Encoding HDR10 master", f"Converting SDR -> 10-bit HEVC HDR10 ({strength})...")
        proc = subprocess.Popen(
            ff_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=NO_WINDOWS_FLAGS,
        )
        assert proc.stdout is not None
        for line in proc.stdout:
            m = re.match(r"^out_time_(?:us|ms)=(\d+)", line.strip())
            if m:
                ratio = min(1.0, (int(m.group(1)) / 1e6) / src["durationSec"])
                emit_progress(18.0 + ratio * 66.0, "Encoding HDR10 master", f"{ratio * 100:.0f}% · libx265 10-bit BT.2020")
        err_text = proc.stderr.read() if proc.stderr else ""
        if proc.wait() != 0 or not os.path.isfile(encoded_mp4):
            raise RuntimeError(f"HDR encoding failed: {err_text.strip()[-400:]}")

        emit_progress(86, "Patching HDR10 container", "Scrubbing encoder SEI & applying LFE two-track switch...")
        patched = run_shore_patch_video(encoded_mp4, td, env)

        emit_progress(94, "Verifying HDR10 metadata", "Confirming Mastering Display & MaxCLL boxes...")
        frame_res = run_capture([
            ffprobe_bin, "-v", "error", "-select_streams", "V:0", "-show_frames",
            "-read_intervals", "%+#1", "-show_entries", "frame_side_data=side_data_type",
            "-of", "json", patched,
        ])
        side_list = (json.loads(frame_res.stdout or "{}").get("frames") or [{}])[0].get("side_data_list") or []
        present = {s.get("side_data_type") for s in side_list}
        if "Mastering display metadata" not in present or "Content light level metadata" not in present:
            raise RuntimeError("HDR10 first-frame metadata verification failed.")

        out_info = read_source_full(ffprobe_bin, patched)
        expected_w = src["width"] - (src["width"] % 2)
        expected_h = src["height"] - (src["height"] % 2)
        if (
            out_info["colorTransfer"] != "smpte2084"
            or out_info["width"] != expected_w
            or out_info["height"] != expected_h
            or abs(out_info["fps"] - src["fps"]) / src["fps"] > 0.0003
        ):
            raise RuntimeError("HDR10 output validation failed.")

        output_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(patched, str(output_path))

    emit_progress(100, "HDR Patched", f"Saved -> {output_path.name}")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Requiem TikTok Patcher Worker")
    p.add_argument("--input", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--mode", choices=["no_compression", "hdr"], required=True)
    p.add_argument("--hdr-strength", choices=["natural", "vivid"], default="natural")
    p.add_argument("--ffmpeg-bin", default="ffmpeg")
    p.add_argument("--ffprobe-bin", default="ffprobe")
    return p.parse_args()


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    args = parse_args()
    in_path = Path(args.input).resolve()
    out_path = Path(args.output).resolve()

    if not in_path.is_file():
        print(f"ERROR: Input file not found: {in_path}", file=sys.stderr)
        return 1

    bin_dirs = []
    for tool_path in (args.ffmpeg_bin, args.ffprobe_bin):
        p = Path(tool_path)
        if p.parent.is_dir():
            bin_dirs.append(str(p.parent))

    env = os.environ.copy()
    if bin_dirs:
        env["PATH"] = os.pathsep.join(bin_dirs) + os.pathsep + env.get("PATH", "")

    try:
        if args.mode == "no_compression":
            run_no_compression(in_path, out_path, args.ffprobe_bin, env)
        else:
            run_hdr(in_path, out_path, args.hdr_strength, args.ffmpeg_bin, args.ffprobe_bin, env)
        return 0
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
