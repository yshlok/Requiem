import argparse
import asyncio
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def run_ffmpeg(cmd: list[str]) -> None:
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"FFmpeg exited with code {proc.returncode}")


def slugify(text: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9_-]+", "_", text.strip()).strip("_")
    return clean[:48] or f"voice_{int(time.time())}"


async def run_edge_tts(text: str, voice: str, speed: float, out_mp3: Path) -> None:
    import edge_tts

    pct = int(round((speed - 1.0) * 100))
    rate_str = f"+{pct}%" if pct >= 0 else f"{pct}%"
    communicate = edge_tts.Communicate(text, voice=voice, rate=rate_str)
    await communicate.save(str(out_mp3))


def transcribe_ref_audio(ref_wav: Path, models_dir: Path) -> str:
    import soundfile as sf
    from faster_whisper import WhisperModel

    whisper_dir = models_dir / "whisper"
    whisper_dir.mkdir(parents=True, exist_ok=True)
    emit({"type": "log", "message": "Auto-transcribing reference audio for high-fidelity cloning..."})
    model = WhisperModel("base", device="cpu", compute_type="int8", download_root=str(whisper_dir))
    audio_np, _ = sf.read(str(ref_wav), dtype="float32")
    segments, _ = model.transcribe(audio_np, vad_filter=True)
    text = " ".join(seg.text.strip() for seg in segments if seg.text).strip()
    return text


def main() -> int:
    parser = argparse.ArgumentParser(description="Requiem Voice Studio Worker")
    parser.add_argument("--text", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--mode", default="clone", choices=["clone", "design", "auto", "neural"])
    parser.add_argument("--ref-audio", default="")
    parser.add_argument("--ref-text", default="")
    parser.add_argument("--instruct", default="")
    parser.add_argument("--neural-voice", default="en-US-AndrewMultilingualNeural")
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--steps", type=int, default=24)
    parser.add_argument("--format", default="wav", choices=["wav", "mp3"])
    parser.add_argument("--gpu-mode", default="auto", choices=["auto", "cuda", "directml", "cpu"])
    parser.add_argument("--models-dir", required=True)
    parser.add_argument("--ffmpeg-dir", default="")
    parser.add_argument("--voices-dir", default="")
    parser.add_argument("--save-voice-name", default="")
    parser.add_argument("--mux-video", default="")
    parser.add_argument("--mux-mode", default="replace", choices=["replace", "mix"])
    parser.add_argument("--out-name", default="")
    args = parser.parse_args()

    if args.ffmpeg_dir:
        os.environ["PATH"] = f"{args.ffmpeg_dir}{os.pathsep}{os.environ.get('PATH', '')}"

    out_dir = Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    models_dir = Path(args.models_dir).resolve()
    models_dir.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("HF_HOME", str(models_dir / "hf"))

    text = args.text.strip()
    if not text:
        emit({"type": "error", "message": "Input text cannot be empty."})
        return 1

    stamp = time.strftime("%Y%m%d_%H%M%S")
    stem = slugify(args.out_name) if args.out_name.strip() else f"voice_{args.mode}_{stamp}"
    final_audio = out_dir / f"{stem}.{args.format}"
    saved_profile: dict | None = None
    muxed_video_out: str | None = None

    with tempfile.TemporaryDirectory(prefix="requiem_voice_") as tmp_str:
        tmp_dir = Path(tmp_str)
        raw_wav = tmp_dir / "raw_synth.wav"

        if args.mode == "neural":
            emit({"type": "progress", "percent": 20, "stage": "Synthesizing neural voice", "message": f"Generating speech with {args.neural_voice}..."})
            edge_mp3 = tmp_dir / "edge.mp3"
            asyncio.run(run_edge_tts(text, args.neural_voice, args.speed, edge_mp3))
            emit({"type": "progress", "percent": 75, "stage": "Encoding audio", "message": f"Exporting {args.format.upper()}..."})
            if args.format == "mp3":
                run_ffmpeg(["ffmpeg", "-y", "-i", str(edge_mp3), "-c:a", "libmp3lame", "-b:a", "320k", str(final_audio)])
            else:
                run_ffmpeg(["ffmpeg", "-y", "-i", str(edge_mp3), "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", str(final_audio)])
        else:
            import soundfile as sf
            import torch

            ref_wav_clean: Path | None = None
            ref_text_clean = args.ref_text.strip()

            if args.mode == "clone":
                if not args.ref_audio or not Path(args.ref_audio).exists():
                    emit({"type": "error", "message": "Reference audio/video file is required for Voice Clone mode."})
                    return 1
                emit({"type": "progress", "percent": 10, "stage": "Preparing reference", "message": "Extracting clean 24kHz mono reference sample..."})
                ref_wav_clean = tmp_dir / "ref_24k.wav"
                # Limit to 15s max for optimal cloning fidelity & speed
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", str(args.ref_audio),
                    "-vn", "-t", "15", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le",
                    str(ref_wav_clean),
                ])
                if not ref_text_clean:
                    try:
                        ref_text_clean = transcribe_ref_audio(ref_wav_clean, models_dir)
                        emit({"type": "log", "message": f"Detected ref transcript: {ref_text_clean[:80]}"})
                    except Exception as exc:
                        emit({"type": "log", "message": f"Auto-transcribe skipped ({exc}); continuing with audio prompt."})

                if args.save_voice_name.strip() and args.voices_dir:
                    vdir = Path(args.voices_dir).resolve()
                    vdir.mkdir(parents=True, exist_ok=True)
                    vslug = slugify(args.save_voice_name)
                    saved_wav = vdir / f"{vslug}.wav"
                    saved_json = vdir / f"{vslug}.json"
                    run_ffmpeg(["ffmpeg", "-y", "-i", str(ref_wav_clean), "-c:a", "pcm_s16le", str(saved_wav)])
                    profile_data = {
                        "id": vslug,
                        "name": args.save_voice_name.strip(),
                        "audioPath": str(saved_wav),
                        "refText": ref_text_clean,
                        "createdAt": int(time.time() * 1000),
                    }
                    saved_json.write_text(json.dumps(profile_data, indent=2), encoding="utf-8")
                    saved_profile = profile_data
                    emit({"type": "log", "message": f"Saved cloned voice profile '{profile_data['name']}' to Voice Library."})

            use_cuda = args.gpu_mode != "cpu" and torch.cuda.is_available()
            device = "cuda:0" if use_cuda else "cpu"
            dtype = torch.float16 if use_cuda else torch.float32

            emit({"type": "progress", "percent": 25, "stage": "Loading OmniVoice", "message": f"Loading k2-fsa/OmniVoice on {device} (first run downloads weights)..."})
            from omnivoice import OmniVoice

            model = OmniVoice.from_pretrained(
                "k2-fsa/OmniVoice",
                device_map=device,
                dtype=dtype,
                load_asr=False,
            )

            emit({"type": "progress", "percent": 55, "stage": "Generating speech", "message": f"Running diffusion speech synthesis ({args.steps} steps)..."})
            gen_kwargs: dict = {
                "text": text,
                "speed": max(0.5, min(2.0, args.speed)),
                "num_step": max(8, min(48, args.steps)),
            }
            if args.mode == "clone" and ref_wav_clean is not None:
                gen_kwargs["ref_audio"] = str(ref_wav_clean)
                if ref_text_clean:
                    gen_kwargs["ref_text"] = ref_text_clean
            elif args.mode == "design" and args.instruct.strip():
                gen_kwargs["instruct"] = args.instruct.strip()

            audio_out = model.generate(**gen_kwargs)
            wav_arr = audio_out[0] if isinstance(audio_out, (list, tuple)) else audio_out
            if hasattr(wav_arr, "detach"):
                wav_arr = wav_arr.detach().cpu().numpy()
            wav_arr = wav_arr.squeeze()
            sf.write(str(raw_wav), wav_arr, 24000)

            emit({"type": "progress", "percent": 82, "stage": "Mastering output", "message": f"Mastering {args.format.upper()} output..."})
            if args.format == "mp3":
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", str(raw_wav),
                    "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
                    "-ar", "48000", "-c:a", "libmp3lame", "-b:a", "320k",
                    str(final_audio),
                ])
            else:
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", str(raw_wav),
                    "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
                    "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le",
                    str(final_audio),
                ])

        if args.mux_video and Path(args.mux_video).exists():
            emit({"type": "progress", "percent": 92, "stage": "Dubbing video", "message": "Muxing generated voiceover onto target video..."})
            vid_path = Path(args.mux_video)
            dub_dest = out_dir / f"{vid_path.stem} [Dubbed].mp4"
            if args.mux_mode == "mix":
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", str(vid_path), "-i", str(final_audio),
                    "-filter_complex", "[0:a]volume=0.22[bg];[1:a]volume=1.0[fg];[bg][fg]amix=inputs=2:duration=longest:normalize=0[aout]",
                    "-map", "0:v:0", "-map", "[aout]",
                    "-c:v", "copy", "-c:a", "aac", "-b:a", "320k", "-movflags", "+faststart",
                    str(dub_dest),
                ])
            else:
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", str(vid_path), "-i", str(final_audio),
                    "-map", "0:v:0", "-map", "1:a:0",
                    "-c:v", "copy", "-c:a", "aac", "-b:a", "320k", "-shortest", "-movflags", "+faststart",
                    str(dub_dest),
                ])
            muxed_video_out = str(dub_dest)

        emit({
            "type": "done",
            "output": str(final_audio),
            "muxed_video": muxed_video_out,
            "saved_voice": saved_profile,
        })

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)
