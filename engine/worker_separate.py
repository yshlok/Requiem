import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

NO_WINDOWS_FLAGS = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0

MODEL_MAP = {
    "mel_band_roformer": "model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt",
    "bs_roformer": "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
    "mdx_inst_hq": "UVR-MDX-NET-Inst_HQ_3.onnx",
    "htdemucs_ft": "htdemucs_ft.yaml",
}


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def run_ffmpeg(cmd: list[str]) -> None:
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=NO_WINDOWS_FLAGS,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"FFmpeg exited with code {proc.returncode}")


def install_tqdm_progress_hook(phase_state: dict) -> None:
    """Forwards audio-separator tqdm download/inference updates as live JSON progress."""
    try:
        import tqdm as tqdm_pkg
        import tqdm.auto as tqdm_auto
        import tqdm.std as tqdm_std
    except Exception:
        return

    base_tqdm = tqdm_std.tqdm

    class RequiemTqdm(base_tqdm):
        def __init__(self, *args, **kwargs):
            self._rq_last_emit = 0.0
            super().__init__(*args, **kwargs)

        def update(self, n=1):
            res = super().update(n)
            self._emit_rq_progress()
            return res

        def _emit_rq_progress(self, force: bool = False) -> None:
            now = time.monotonic()
            if not force and (now - self._rq_last_emit) < 0.35:
                return
            total = self.total or 0
            if total <= 0:
                return
            frac = max(0.0, min(1.0, float(self.n) / float(total)))
            self._rq_last_emit = now
            pct = phase_state["base"] + frac * phase_state["span"]
            if phase_state["mode"] == "download":
                mb_done = self.n / (1024 * 1024)
                mb_tot = total / (1024 * 1024)
                msg = (
                    f"Downloading model weights: {frac * 100:.0f}% ({mb_done:.0f} / {mb_tot:.0f} MB)"
                    if mb_tot >= 2.0
                    else f"Downloading model config ({frac * 100:.0f}%)..."
                )
            else:
                msg = f"Separating chunk {int(self.n)}/{int(total)} ({frac * 100:.0f}%)"
            emit({
                "type": "progress",
                "percent": round(pct, 1),
                "stage": phase_state["stage"],
                "message": msg,
            })

        def close(self):
            try:
                if self.total and self.n >= self.total:
                    self._emit_rq_progress(force=True)
            finally:
                super().close()

    tqdm_pkg.tqdm = RequiemTqdm
    tqdm_auto.tqdm = RequiemTqdm
    tqdm_std.tqdm = RequiemTqdm


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    parser = argparse.ArgumentParser(description="Requiem Ephemeral Vocal Separation Worker")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--model", required=True, choices=list(MODEL_MAP.keys()))
    parser.add_argument("--quality", default="balanced", choices=["fast", "balanced", "max"])
    parser.add_argument("--format", default="wav", choices=["wav", "flac", "mp3", "video_no_vocals"])
    parser.add_argument("--mode", default="both", choices=["both", "instrumental", "vocals"])
    parser.add_argument("--gpu-mode", default="auto", choices=["auto", "cuda", "directml", "cpu"])
    parser.add_argument("--models-dir", required=True)
    parser.add_argument("--ffmpeg-dir", default="")
    parser.add_argument("--normalize", action="store_true")
    args = parser.parse_args()

    if args.ffmpeg_dir:
        os.environ["PATH"] = f"{args.ffmpeg_dir}{os.pathsep}{os.environ.get('PATH', '')}"

    input_path = Path(args.input).resolve()
    out_dir = Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    models_dir = Path(args.models_dir).resolve()
    models_dir.mkdir(parents=True, exist_ok=True)

    if not input_path.exists():
        emit({"type": "error", "message": f"Input file not found: {input_path}"})
        return 1

    base_name = input_path.stem
    stem_ext = "wav" if args.format == "video_no_vocals" else args.format
    model_filename = MODEL_MAP[args.model]

    with tempfile.TemporaryDirectory(prefix="requiem_sep_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        work_input = tmp_dir / "source_48k.wav"

        emit({"type": "progress", "percent": 10, "stage": "Decoding source audio", "message": f"Extracting PCM audio from {input_path.name}..."})
        run_ffmpeg([
            "ffmpeg", "-y", "-i", str(input_path),
            "-vn", "-ac", "2", "-ar", "48000", "-c:a", "pcm_s24le",
            str(work_input),
        ])

        emit({"type": "progress", "percent": 22, "stage": "Loading AI model", "message": f"Preparing {model_filename}..."})

        phase_state = {"mode": "download", "base": 22.0, "span": 21.0, "stage": "Downloading AI model"}
        install_tqdm_progress_hook(phase_state)

        import onnxruntime as ort
        import torch
        from audio_separator.separator import Separator

        overlap_mdxc = 2 if args.quality == "fast" else (4 if args.quality == "balanced" else 8)
        overlap_mdx = 0.25 if args.quality != "max" else 0.5
        seg_mdx = 256 if args.quality != "max" else 512

        want_gpu = args.gpu_mode != "cpu"
        use_cuda = want_gpu and args.gpu_mode in ("auto", "cuda") and torch.cuda.is_available()
        has_dml = "DmlExecutionProvider" in ort.get_available_providers()
        use_dml = want_gpu and args.gpu_mode in ("auto", "directml") and has_dml

        separator = Separator(
            output_dir=str(tmp_dir),
            model_file_dir=str(models_dir),
            output_format="WAV",
            normalization_threshold=0.9 if args.normalize else 1.0,
            use_autocast=use_cuda,
            use_directml=use_dml,
            mdx_params={"hop_length": 1024, "segment_size": seg_mdx, "overlap": overlap_mdx, "batch_size": 1, "enable_denoise": False},
            mdxc_params={"segment_size": 256, "override_model_segment_size": False, "batch_size": 1, "overlap": overlap_mdxc, "pitch_shift": 0},
        )

        # Enforce user GPU preference cleanly (and always give ONNX models DirectML when CUDA EP is absent)
        if args.gpu_mode == "cpu":
            separator.torch_device = torch.device("cpu")
            separator.onnx_execution_provider = ["CPUExecutionProvider"]
        elif has_dml and "CUDAExecutionProvider" not in ort.get_available_providers():
            separator.onnx_execution_provider = ["DmlExecutionProvider", "CPUExecutionProvider"]

        emit({"type": "log", "message": f"Providers -> Torch: {separator.torch_device} (autocast={use_cuda}), ONNX: {separator.onnx_execution_provider}"})
        separator.load_model(model_filename=model_filename)

        phase_state["mode"] = "separate"
        phase_state["base"] = 45.0
        phase_state["span"] = 36.0
        phase_state["stage"] = "Separating stems"
        emit({"type": "progress", "percent": 45, "stage": "Separating stems", "message": "Running neural separation pass..."})
        raw_outputs = separator.separate(str(work_input))
        emit({"type": "progress", "percent": 82, "stage": "Encoding stems", "message": "Finalizing stems..."})

        resolved_outputs = [Path(p) if Path(p).is_absolute() else (tmp_dir / p) for p in raw_outputs]

        vocals_src: Path | None = None
        inst_src: Path | None = None
        other_stems: list[Path] = []

        for p in resolved_outputs:
            lower = p.name.lower()
            if "(vocals)" in lower:
                vocals_src = p
            elif "(instrumental)" in lower:
                inst_src = p
            else:
                other_stems.append(p)

        # Combine multi-stem models (e.g. HTDemucs drums+bass+other) into a single Instrumental stem
        if inst_src is None and other_stems:
            if len(other_stems) == 1:
                inst_src = other_stems[0]
            else:
                combined_inst = tmp_dir / "combined_instrumental.wav"
                cmd = ["ffmpeg", "-y"]
                for s in other_stems:
                    cmd.extend(["-i", str(s)])
                cmd.extend([
                    "-filter_complex",
                    f"amix=inputs={len(other_stems)}:normalize=0:duration=longest",
                    "-c:a", "pcm_s24le",
                    str(combined_inst),
                ])
                run_ffmpeg(cmd)
                inst_src = combined_inst

        def export_stem(src: Path | None, suffix: str) -> str | None:
            if src is None or not src.exists():
                return None
            dest = out_dir / f"{base_name} [{suffix}].{stem_ext}"
            if stem_ext == "wav":
                if args.normalize:
                    run_ffmpeg([
                        "ffmpeg", "-y", "-i", str(src),
                        "-af", "loudnorm=I=-14:TP=-1:LRA=11",
                        "-ar", "48000", "-c:a", "pcm_s24le", str(dest),
                    ])
                else:
                    shutil.copyfile(src, dest)
            elif stem_ext == "flac":
                af = ["-af", "loudnorm=I=-14:TP=-1:LRA=11"] if args.normalize else []
                run_ffmpeg(["ffmpeg", "-y", "-i", str(src), *af, "-ar", "48000", "-c:a", "flac", str(dest)])
            else:
                af = ["-af", "loudnorm=I=-14:TP=-1:LRA=11"] if args.normalize else []
                run_ffmpeg(["ffmpeg", "-y", "-i", str(src), *af, "-ar", "48000", "-c:a", "libmp3lame", "-b:a", "320k", str(dest)])
            return str(dest)

        vocals_out = export_stem(vocals_src, "Vocals") if args.mode in ("both", "vocals") else None
        inst_out = export_stem(inst_src, "Instrumental") if args.mode in ("both", "instrumental") else None

        video_out: str | None = None
        if args.format == "video_no_vocals" and inst_out:
            emit({"type": "progress", "percent": 92, "stage": "Remuxing clean video", "message": "Muxing instrumental track back onto video..."})
            video_dest = out_dir / f"{base_name} [No Vocals].mp4"
            run_ffmpeg([
                "ffmpeg", "-y",
                "-i", str(input_path),
                "-i", inst_out,
                "-map", "0:v:0",
                "-map", "1:a:0",
                "-c:v", "copy",
                "-c:a", "aac",
                "-b:a", "320k",
                "-shortest",
                str(video_dest),
            ])
            video_out = str(video_dest)

        emit({
            "type": "done",
            "vocals": vocals_out,
            "instrumental": inst_out,
            "video_no_vocals": video_out,
        })

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)
