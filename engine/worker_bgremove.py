import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def run_ffmpeg(cmd: list[str]) -> None:
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"FFmpeg exited with code {proc.returncode}")


def parse_ts(raw: str) -> float:
    clean = raw.strip()
    if not clean:
        return 0.0
    try:
        return max(0.0, float(clean))
    except ValueError:
        parts = clean.split(":")
        try:
            nums = [float(p) for p in parts]
        except ValueError:
            return 0.0
        if len(nums) == 2:
            return max(0.0, nums[0] * 60.0 + nums[1])
        if len(nums) == 3:
            return max(0.0, nums[0] * 3600.0 + nums[1] * 60.0 + nums[2])
        return 0.0


def main() -> int:
    parser = argparse.ArgumentParser(description="Requiem AI Background Remover & Video Matting Worker")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--model", default="isnet-anime", choices=["isnet-anime", "birefnet-general", "u2net_human_seg", "u2net"])
    parser.add_argument("--output-format", default="prores_4444", choices=["prores_4444", "webm_alpha", "green_screen", "alpha_matte", "png_seq"])
    parser.add_argument("--trim-start", default="")
    parser.add_argument("--trim-end", default="")
    parser.add_argument("--gpu-mode", default="auto", choices=["auto", "cuda", "directml", "cpu"])
    parser.add_argument("--models-dir", required=True)
    parser.add_argument("--ffmpeg-dir", default="")
    args = parser.parse_args()

    if args.ffmpeg_dir:
        os.environ["PATH"] = f"{args.ffmpeg_dir}{os.pathsep}{os.environ.get('PATH', '')}"

    in_path = Path(args.input).resolve()
    if not in_path.exists():
        emit({"type": "error", "message": f"Input file not found: {in_path}"})
        return 1

    out_dir = Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    rembg_home = Path(args.models_dir).resolve() / "rembg"
    rembg_home.mkdir(parents=True, exist_ok=True)
    os.environ["U2NET_HOME"] = str(rembg_home)

    import cv2
    import numpy as np
    import onnxruntime as ort
    from PIL import Image
    from rembg import new_session, remove

    providers = ["CPUExecutionProvider"]
    if args.gpu_mode != "cpu" and "DmlExecutionProvider" in ort.get_available_providers():
        providers = ["DmlExecutionProvider", "CPUExecutionProvider"]

    emit({"type": "progress", "percent": 10, "stage": "Loading matting model", "message": f"Preparing {args.model} on {providers[0]}..."})
    session = new_session(args.model, providers=providers)

    is_image = in_path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
    if is_image:
        emit({"type": "progress", "percent": 45, "stage": "Matting image", "message": f"Removing background from {in_path.name}..."})
        img = Image.open(in_path).convert("RGBA")
        out_img = remove(img, session=session)
        out_file = out_dir / f"{in_path.stem} [Cutout].png"
        out_img.save(str(out_file), "PNG")
        emit({"type": "done", "output": str(out_file)})
        return 0

    with tempfile.TemporaryDirectory(prefix="requiem_bg_") as tmp_str:
        tmp_dir = Path(tmp_str)
        work_video = in_path

        t_start = parse_ts(args.trim_start) if args.trim_start.strip() else 0.0
        t_end = parse_ts(args.trim_end) if args.trim_end.strip() else 0.0
        if t_end > t_start:
            emit({"type": "progress", "percent": 15, "stage": "Trimming range", "message": f"Trimming {t_start:.2f}s - {t_end:.2f}s before matting..."})
            trimmed = tmp_dir / "trimmed.mp4"
            run_ffmpeg([
                "ffmpeg", "-y", "-ss", f"{t_start:.3f}", "-i", str(in_path),
                "-t", f"{(t_end - t_start):.3f}",
                "-c:v", "libx264", "-crf", "14", "-preset", "ultrafast",
                "-c:a", "aac", "-b:a", "320k", str(trimmed),
            ])
            work_video = trimmed

        cap = cv2.VideoCapture(str(work_video))
        if not cap.isOpened():
            emit({"type": "error", "message": "Could not open video stream."})
            return 1

        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)

        ext_map = {
            "prores_4444": "mov",
            "webm_alpha": "webm",
            "green_screen": "mp4",
            "alpha_matte": "mp4",
        }

        if args.output_format == "png_seq":
            seq_dir = out_dir / f"{in_path.stem}_cutout_seq"
            seq_dir.mkdir(parents=True, exist_ok=True)
            idx = 0
            while True:
                ok, frame_bgr = cap.read()
                if not ok:
                    break
                idx += 1
                rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
                rgba = remove(Image.fromarray(rgb), session=session)
                rgba.save(str(seq_dir / f"frame_{idx:05d}.png"), "PNG")
                if total_frames > 0 and idx % 3 == 0:
                    pct = min(98.0, 18.0 + (idx / total_frames) * 80.0)
                    emit({"type": "progress", "percent": pct, "stage": "Matting frames", "message": f"Frame {idx}/{total_frames}"})
            cap.release()
            emit({"type": "done", "output": str(seq_dir)})
            return 0

        raw_video = tmp_dir / f"matte_video.{ext_map[args.output_format]}"
        ff_cmd = [
            "ffmpeg", "-y", "-f", "rawvideo",
            "-pix_fmt", "rgba" if args.output_format in ("prores_4444", "webm_alpha") else "rgb24",
            "-s", f"{width}x{height}", "-r", f"{fps:.4f}", "-i", "-",
        ]
        if args.output_format == "prores_4444":
            ff_cmd.extend(["-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le"])
        elif args.output_format == "webm_alpha":
            ff_cmd.extend(["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "24", "-auto-alt-ref", "0"])
        else:
            ff_cmd.extend(["-c:v", "libx264", "-crf", "16", "-preset", "medium", "-pix_fmt", "yuv420p"])
        ff_cmd.append(str(raw_video))

        proc = subprocess.Popen(ff_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert proc.stdin is not None

        idx = 0
        green_bg = np.array([0, 255, 0], dtype=np.float32)
        while True:
            ok, frame_bgr = cap.read()
            if not ok:
                break
            idx += 1
            rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
            rgba_pil = remove(Image.fromarray(rgb), session=session).convert("RGBA")
            rgba_np = np.asarray(rgba_pil, dtype=np.uint8)

            if args.output_format in ("prores_4444", "webm_alpha"):
                proc.stdin.write(rgba_np.tobytes())
            elif args.output_format == "alpha_matte":
                alpha = rgba_np[:, :, 3:4]
                matte_rgb = np.repeat(alpha, 3, axis=2)
                proc.stdin.write(matte_rgb.tobytes())
            else:
                alpha_f = rgba_np[:, :, 3:4].astype(np.float32) / 255.0
                fg_f = rgba_np[:, :, :3].astype(np.float32)
                comp = (fg_f * alpha_f + green_bg * (1.0 - alpha_f)).clip(0, 255).astype(np.uint8)
                proc.stdin.write(comp.tobytes())

            if total_frames > 0 and idx % 3 == 0:
                pct = min(90.0, 18.0 + (idx / total_frames) * 72.0)
                emit({"type": "progress", "percent": pct, "stage": "Matting frames", "message": f"Processed frame {idx}/{total_frames}"})

        cap.release()
        proc.stdin.close()
        _, stderr_bytes = proc.communicate()
        if proc.returncode != 0:
            raise RuntimeError(stderr_bytes.decode(errors="ignore") or "FFmpeg matte encode failed")

        tag_map = {
            "prores_4444": "Alpha ProRes",
            "webm_alpha": "Alpha WebM",
            "green_screen": "GreenScreen",
            "alpha_matte": "AlphaMatte",
        }
        final_out = out_dir / f"{in_path.stem} [{tag_map[args.output_format]}].{ext_map[args.output_format]}"

        emit({"type": "progress", "percent": 94, "stage": "Muxing audio", "message": "Attaching original audio track..."})
        has_audio = subprocess.run(
            ["ffprobe", "-v", "quiet", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(work_video)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
        ).stdout.strip()

        if has_audio:
            acodec = "pcm_s24le" if args.output_format == "prores_4444" else ("libopus" if args.output_format == "webm_alpha" else "aac")
            run_ffmpeg([
                "ffmpeg", "-y", "-i", str(raw_video), "-i", str(work_video),
                "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "copy", "-c:a", acodec, "-shortest",
                str(final_out),
            ])
        else:
            os.replace(raw_video, final_out)

        emit({"type": "done", "output": str(final_out)})
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)
