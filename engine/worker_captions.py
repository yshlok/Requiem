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


def hex_to_ass_bgr(hex_color: str, alpha: str = "00") -> str:
    clean = hex_color.strip().lstrip("#")
    if len(clean) != 6:
        clean = "FFFFFF"
    r, g, b = clean[0:2], clean[2:4], clean[4:6]
    return f"&H{alpha}{b}{g}{r}".upper()


def fmt_srt(sec: float) -> str:
    ms = max(0, int(round(sec * 1000)))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms_rem = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms_rem:03d}"


def fmt_vtt(sec: float) -> str:
    return fmt_srt(sec).replace(",", ".")


def fmt_ass(sec: float) -> str:
    cs = max(0, int(round(sec * 100)))
    h, rem = divmod(cs, 360000)
    m, rem = divmod(rem, 6000)
    s, cs_rem = divmod(rem, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs_rem:02d}"


def escape_ass_filter_path(p: Path) -> str:
    # FFmpeg libass filter on Windows needs forward slashes and escaped drive colon
    s = str(p.resolve()).replace("\\", "/")
    if len(s) >= 2 and s[1] == ":":
        s = s[0] + "\\:" + s[2:]
    s = s.replace("'", "\\'")
    return s


def build_chunks(words: list[dict], words_per_line: int) -> list[list[dict]]:
    chunks: list[list[dict]] = []
    cur: list[dict] = []
    for w in words:
        cur.append(w)
        ends_sentence = w["word"].rstrip().endswith((".", "!", "?"))
        if len(cur) >= words_per_line or (ends_sentence and len(cur) >= 1):
            chunks.append(cur)
            cur = []
    if cur:
        chunks.append(cur)
    return chunks


def write_outputs(
    chunks: list[list[dict]],
    base_stem: str,
    out_dir: Path,
    style: str,
    accent_hex: str,
    font_size: int,
) -> dict[str, str]:
    srt_path = out_dir / f"{base_stem}.srt"
    vtt_path = out_dir / f"{base_stem}.vtt"
    txt_path = out_dir / f"{base_stem}.txt"
    ass_path = out_dir / f"{base_stem}.ass"
    cues_path = out_dir / f"{base_stem}.cues.json"

    srt_lines: list[str] = []
    vtt_lines: list[str] = ["WEBVTT", ""]
    txt_lines: list[str] = []
    cues_export: list[dict] = []

    for idx, ch in enumerate(chunks, start=1):
        start_s = ch[0]["start"]
        end_s = ch[-1]["end"]
        line_text = " ".join(w["word"] for w in ch).strip()
        txt_lines.append(line_text)
        cues_export.append({
            "index": idx,
            "start": round(start_s, 3),
            "end": round(end_s, 3),
            "text": line_text,
            "words": ch,
        })
        srt_lines.append(f"{idx}\n{fmt_srt(start_s)} --> {fmt_srt(end_s)}\n{line_text}\n")
        vtt_lines.append(f"{fmt_vtt(start_s)} --> {fmt_vtt(end_s)}\n{line_text}\n")

    srt_path.write_text("\n".join(srt_lines), encoding="utf-8")
    vtt_path.write_text("\n".join(vtt_lines), encoding="utf-8")
    txt_path.write_text(" ".join(txt_lines), encoding="utf-8")
    cues_path.write_text(json.dumps(cues_export, ensure_ascii=False, indent=2), encoding="utf-8")

    accent_ass = hex_to_ass_bgr(accent_hex)
    white_ass = "&H00FFFFFF"
    dim_ass = "&H00A8A8A8"
    outline_ass = "&H00000000"

    if style == "cinema_sub":
        font_name, bold_flag, align, margin_v, outline_w, shadow_d = "Inter", 0, 2, 110, 2, 2
    elif style == "minimal_mono":
        font_name, bold_flag, align, margin_v, outline_w, shadow_d = "JetBrains Mono", -1, 2, 240, 3, 0
    else:
        font_name, bold_flag, align, margin_v, outline_w, shadow_d = "Montserrat", -1, 2, 280, 5, 0

    ass_header = (
        "[Script Info]\n"
        "ScriptType: v4.00+\n"
        "PlayResX: 1080\n"
        "PlayResY: 1920\n"
        "ScaledBorderAndShadow: yes\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: RequiemSub,{font_name},{font_size},{accent_ass},{white_ass},{outline_ass},&H80000000,"
        f"{bold_flag},0,0,0,100,100,0,0,1,{outline_w},{shadow_d},{align},40,40,{margin_v},1\n\n"
        "[Events]\n"
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )

    events: list[str] = []
    for ch in chunks:
        if style == "karaoke_wipe":
            parts: list[str] = []
            for i, w in enumerate(ch):
                nxt = ch[i + 1]["start"] if i + 1 < len(ch) else w["end"]
                dur_cs = max(1, int(round((nxt - w["start"]) * 100)))
                parts.append(f"{{\\kf{dur_cs}}}{w['word']}")
            text_ev = " ".join(parts)
            events.append(f"Dialogue: 0,{fmt_ass(ch[0]['start'])},{fmt_ass(ch[-1]['end'])},RequiemSub,,0,0,0,,{text_ev}")
        elif style == "tiktok_pop":
            for i, active_w in enumerate(ch):
                seg_start = active_w["start"]
                seg_end = ch[i + 1]["start"] if i + 1 < len(ch) else active_w["end"]
                if seg_end <= seg_start:
                    seg_end = seg_start + 0.05
                rendered = []
                for j, w in enumerate(ch):
                    if j == i:
                        rendered.append(f"{{\\c{accent_ass}\\fscx110\\fscy110}}{w['word']}{{\\r}}")
                    else:
                        rendered.append(f"{{\\c{dim_ass}}}{w['word']}{{\\r}}")
                events.append(f"Dialogue: 0,{fmt_ass(seg_start)},{fmt_ass(seg_end)},RequiemSub,,0,0,0,,{' '.join(rendered)}")
        else:
            line_txt = " ".join(w["word"] for w in ch).strip()
            events.append(f"Dialogue: 0,{fmt_ass(ch[0]['start'])},{fmt_ass(ch[-1]['end'])},RequiemSub,,0,0,0,,{line_txt}")

    ass_path.write_text(ass_header + "\n".join(events) + "\n", encoding="utf-8")

    return {
        "srt": str(srt_path),
        "vtt": str(vtt_path),
        "txt": str(txt_path),
        "ass": str(ass_path),
        "cues": str(cues_path),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Requiem Auto Captions Worker")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--model", default="small", choices=["tiny", "base", "small", "medium", "large-v3-turbo"])
    parser.add_argument("--language", default="auto")
    parser.add_argument("--format", default="ass", choices=["ass", "srt", "vtt", "txt"])
    parser.add_argument("--style", default="tiktok_pop", choices=["tiktok_pop", "karaoke_wipe", "minimal_mono", "cinema_sub"])
    parser.add_argument("--words-per-line", type=int, default=3)
    parser.add_argument("--font-size", type=int, default=68)
    parser.add_argument("--accent-color", default="#FFFFFF")
    parser.add_argument("--burn-video", action="store_true")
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
    models_dir = Path(args.models_dir).resolve()
    whisper_dir = models_dir / "whisper"
    whisper_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="requiem_cap_") as tmp_str:
        tmp_dir = Path(tmp_str)
        audio_16k = tmp_dir / "speech_16k.wav"

        emit({"type": "progress", "percent": 10, "stage": "Extracting audio", "message": f"Decoding audio from {in_path.name}..."})
        run_ffmpeg([
            "ffmpeg", "-y", "-i", str(in_path),
            "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
            str(audio_16k),
        ])

        import torch
        torch_lib = Path(torch.__file__).parent / "lib"
        if torch_lib.exists():
            os.environ["PATH"] = f"{torch_lib}{os.pathsep}{os.environ.get('PATH', '')}"
            if hasattr(os, "add_dll_directory"):
                os.add_dll_directory(str(torch_lib))

        import ctranslate2
        import soundfile as sf
        from faster_whisper import WhisperModel

        device = "cpu"
        compute_type = "int8"
        if args.gpu_mode != "cpu":
            try:
                if ctranslate2.get_cuda_device_count() > 0:
                    device = "cuda"
                    compute_type = "float16"
            except Exception:
                pass

        emit({"type": "progress", "percent": 22, "stage": "Loading Whisper", "message": f"Loading Whisper '{args.model}' ({device}/{compute_type})..."})
        try:
            model = WhisperModel(args.model, device=device, compute_type=compute_type, download_root=str(whisper_dir))
        except Exception as exc:
            if device == "cuda":
                emit({"type": "log", "message": f"CUDA Whisper fallback to CPU int8 ({exc})"})
                device, compute_type = "cpu", "int8"
                model = WhisperModel(args.model, device=device, compute_type=compute_type, download_root=str(whisper_dir))
            else:
                raise

        emit({"type": "progress", "percent": 35, "stage": "Transcribing", "message": "Transcribing with word-level alignment..."})
        lang = None if args.language == "auto" else args.language
        audio_np, _ = sf.read(str(audio_16k), dtype="float32")

        def run_transcribe(m: WhisperModel):
            segs, inf = m.transcribe(audio_np, language=lang, word_timestamps=True, vad_filter=True)
            collected: list[dict] = []
            tot_dur = getattr(inf, "duration", 0.0) or 0.0
            for seg in segs:
                if tot_dur > 0:
                    pct = min(80.0, 35.0 + (seg.end / tot_dur) * 45.0)
                    emit({"type": "progress", "percent": pct, "stage": "Transcribing", "message": f"[{fmt_srt(seg.start)}] {seg.text.strip()}"})
                if seg.words:
                    for w in seg.words:
                        txt = w.word.strip()
                        if txt:
                            collected.append({
                                "word": txt,
                                "start": round(float(w.start), 3),
                                "end": round(float(w.end), 3),
                            })
                else:
                    txt = seg.text.strip()
                    if txt:
                        collected.append({
                            "word": txt,
                            "start": round(float(seg.start), 3),
                            "end": round(float(seg.end), 3),
                        })
            return collected, inf

        try:
            words, info = run_transcribe(model)
        except Exception as exc:
            if device == "cuda":
                emit({"type": "log", "message": f"CUDA Whisper runtime fallback to CPU int8 ({exc})"})
                model = WhisperModel(args.model, device="cpu", compute_type="int8", download_root=str(whisper_dir))
                words, info = run_transcribe(model)
            else:
                raise

        if not words:
            emit({"type": "error", "message": "No speech detected in the selected media."})
            return 1

        emit({"type": "progress", "percent": 84, "stage": "Generating subtitles", "message": f"Formatting {len(words)} words ({args.style})..."})
        chunks = build_chunks(words, max(1, min(10, args.words_per_line)))
        files = write_outputs(chunks, in_path.stem, out_dir, args.style, args.accent_color, args.font_size)

        burned_video: str | None = None
        is_video = in_path.suffix.lower() in {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"}
        if args.burn_video and is_video:
            emit({"type": "progress", "percent": 90, "stage": "Burning captions", "message": "Hardcoding styled ASS captions onto video..."})
            burn_dest = out_dir / f"{in_path.stem} [Captioned].mp4"
            ass_escaped = escape_ass_filter_path(Path(files["ass"]))
            # Try NVENC first if GPU enabled
            enc_args = ["-c:v", "libx264", "-crf", "17", "-preset", "medium"]
            if args.gpu_mode != "cpu":
                probe_enc = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                if "h264_nvenc" in probe_enc.stdout:
                    enc_args = ["-c:v", "h264_nvenc", "-preset", "p5", "-cq", "18"]
            run_ffmpeg([
                "ffmpeg", "-y", "-i", str(in_path),
                "-vf", f"ass='{ass_escaped}'",
                *enc_args,
                "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart",
                str(burn_dest),
            ])
            burned_video = str(burn_dest)

        emit({
            "type": "done",
            "output": burned_video or files[args.format],
            "ass_path": files["ass"],
            "srt_path": files["srt"],
            "vtt_path": files["vtt"],
            "txt_path": files["txt"],
            "cues_path": files["cues"],
            "burned_video": burned_video,
            "language": getattr(info, "language", args.language),
            "word_count": len(words),
        })

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)
