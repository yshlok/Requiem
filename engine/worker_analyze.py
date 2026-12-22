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


def fmt_tc(sec: float) -> str:
    ms = max(0, int(round(sec * 1000)))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms_rem = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}.{ms_rem:03d}"


def fmt_edl_tc(sec: float, fps: float = 30.0) -> str:
    total_frames = max(0, int(round(sec * fps)))
    fps_int = max(1, int(round(fps)))
    frames = total_frames % fps_int
    total_sec = total_frames // fps_int
    h, rem = divmod(total_sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h:02d}:{m:02d}:{s:02d}:{frames:02d}"


def analyze_scenes(
    in_path: Path,
    out_dir: Path,
    detector_kind: str,
    threshold: float,
    min_scene_len: float,
    split_clips: bool,
    clip_mode: str,
) -> dict:
    from scenedetect import AdaptiveDetector, ContentDetector, SceneManager, ThresholdDetector, open_video

    emit({"type": "progress", "percent": 15, "stage": "Scanning video", "message": f"Opening {in_path.name} with PySceneDetect ({detector_kind})..."})
    video = open_video(str(in_path))
    fps = float(video.frame_rate or 30.0)
    min_frames = max(1, int(round(min_scene_len * fps)))

    sm = SceneManager()
    if detector_kind == "content":
        sm.add_detector(ContentDetector(threshold=threshold, min_scene_len=min_frames))
    elif detector_kind == "threshold":
        sm.add_detector(ThresholdDetector(threshold=min(255.0, max(1.0, threshold)), min_scene_len=min_frames))
    else:
        sm.add_detector(AdaptiveDetector(adaptive_threshold=max(1.2, threshold / 9.0), min_scene_len=min_frames))

    sm.detect_scenes(video, show_progress=False)
    scene_list = sm.get_scene_list()

    if not scene_list:
        dur = float(video.duration.seconds)
        scenes = [{
            "index": 1,
            "start": 0.0,
            "end": round(dur, 3),
            "duration": round(dur, 3),
            "startTc": fmt_tc(0.0),
            "endTc": fmt_tc(dur),
        }]
    else:
        scenes = []
        for idx, (s, e) in enumerate(scene_list, start=1):
            st = float(s.seconds)
            en = float(e.seconds)
            scenes.append({
                "index": idx,
                "start": round(st, 3),
                "end": round(en, 3),
                "duration": round(max(0.0, en - st), 3),
                "startTc": fmt_tc(st),
                "endTc": fmt_tc(en),
            })

    emit({"type": "progress", "percent": 60, "stage": "Exporting markers", "message": f"Detected {len(scenes)} scene cuts."})

    # Export CMX 3600 EDL
    edl_path = out_dir / f"{in_path.stem} [Scenes].edl"
    edl_lines = [f"TITLE: {in_path.stem}", "FCM: NON-DROP FRAME", ""]
    for sc in scenes:
        src_in = fmt_edl_tc(sc["start"], fps)
        src_out = fmt_edl_tc(sc["end"], fps)
        edl_lines.append(f"{sc['index']:03d}  AX       V     C        {src_in} {src_out} {src_in} {src_out}")
        edl_lines.append(f"* FROM CLIP NAME: {in_path.name}")
    edl_path.write_text("\n".join(edl_lines) + "\n", encoding="utf-8")

    # Export CSV for DaVinci Resolve / Premiere
    csv_path = out_dir / f"{in_path.stem} [Scenes].csv"
    csv_lines = ["Index,Start,End,Duration,StartTC,EndTC"]
    for sc in scenes:
        csv_lines.append(f"{sc['index']},{sc['start']},{sc['end']},{sc['duration']},{sc['startTc']},{sc['endTc']}")
    csv_path.write_text("\n".join(csv_lines) + "\n", encoding="utf-8")

    clips_dir: str | None = None
    if split_clips:
        sdir = out_dir / f"{in_path.stem}_scenes"
        sdir.mkdir(parents=True, exist_ok=True)
        clips_dir = str(sdir)
        total_sc = len(scenes)
        for i, sc in enumerate(scenes):
            pct = 62.0 + (i / max(1, total_sc)) * 35.0
            emit({"type": "progress", "percent": pct, "stage": "Splitting scenes", "message": f"Exporting scene {i + 1}/{total_sc}..."})
            clip_out = sdir / f"scene_{sc['index']:03d}.mp4"
            dur = max(0.05, sc["duration"])
            if clip_mode == "lossless":
                run_ffmpeg([
                    "ffmpeg", "-y", "-ss", f"{sc['start']:.3f}", "-i", str(in_path),
                    "-t", f"{dur:.3f}", "-c", "copy", "-movflags", "+faststart", str(clip_out),
                ])
            else:
                run_ffmpeg([
                    "ffmpeg", "-y", "-ss", f"{sc['start']:.3f}", "-i", str(in_path),
                    "-t", f"{dur:.3f}", "-c:v", "libx264", "-crf", "17", "-preset", "fast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart",
                    str(clip_out),
                ])

    return {
        "fps": round(fps, 3),
        "scenes": scenes,
        "edlPath": str(edl_path),
        "csvPath": str(csv_path),
        "clipsDir": clips_dir,
    }


def analyze_beats(in_path: Path, out_dir: Path, sensitivity: float) -> dict:
    import librosa
    import numpy as np

    with tempfile.TemporaryDirectory(prefix="requiem_beats_") as tmp_str:
        wav_path = Path(tmp_str) / "audio_22k.wav"
        emit({"type": "progress", "percent": 20, "stage": "Decoding audio", "message": f"Extracting waveform from {in_path.name}..."})
        run_ffmpeg([
            "ffmpeg", "-y", "-i", str(in_path),
            "-vn", "-ac", "1", "-ar", "22050", "-c:a", "pcm_s16le",
            str(wav_path),
        ])

        emit({"type": "progress", "percent": 45, "stage": "Tracking BPM & peaks", "message": "Computing tempo, beat grid, and onset peaks..."})
        y, sr = librosa.load(str(wav_path), sr=22050, mono=True)
        duration = float(len(y) / sr)

        tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
        bpm = float(np.atleast_1d(tempo)[0])
        beat_times = [round(float(t), 3) for t in librosa.frames_to_time(beat_frames, sr=sr)]

        onset_env = librosa.onset.onset_strength(y=y, sr=sr)
        delta = max(0.02, 0.28 * (1.05 - min(1.0, max(0.05, sensitivity))))
        onset_frames = librosa.onset.onset_detect(onset_envelope=onset_env, sr=sr, delta=delta, wait=4)
        onset_times = [round(float(t), 3) for t in librosa.frames_to_time(onset_frames, sr=sr)]

        # Downsample onset envelope to 160 bars for crisp monochrome visualization
        if len(onset_env) > 0:
            bins = np.array_split(onset_env, min(160, len(onset_env)))
            env_vals = [float(np.max(b)) for b in bins]
            peak = max(env_vals) or 1.0
            envelope = [round(v / peak, 3) for v in env_vals]
        else:
            envelope = []

        emit({"type": "progress", "percent": 82, "stage": "Exporting beat markers", "message": f"Detected {bpm:.1f} BPM · {len(beat_times)} beats · {len(onset_times)} impact peaks."})

        # Audacity / Reaper Label TXT
        labels_path = out_dir / f"{in_path.stem} [Beats].txt"
        label_lines = [f"{t:.3f}\t{t:.3f}\tBeat {i+1}" for i, t in enumerate(beat_times)]
        labels_path.write_text("\n".join(label_lines) + "\n", encoding="utf-8")

        # After Effects ExtendScript JSX for 1-click Layer Markers!
        jsx_path = out_dir / f"{in_path.stem} [Beats AE].jsx"
        beats_js = json.dumps(beat_times)
        onsets_js = json.dumps(onset_times)
        jsx_script = f"""// Requiem Beat & Impact Marker Importer for After Effects
// Select your audio or edit layer in a composition and run: File -> Scripts -> Run Script File
(function() {{
  var comp = app.project.activeItem;
  if (!(comp instanceof CompItem)) {{ alert("Open a composition first."); return; }}
  var layer = comp.selectedLayers[0];
  if (!layer) {{ alert("Select your audio/video layer first."); return; }}
  app.beginUndoGroup("Requiem Beat Markers");
  var beats = {beats_js};
  var onsets = {onsets_js};
  var prop = layer.property("Marker");
  var offset = layer.startTime;
  for (var i = 0; i < beats.length; i++) {{
    var m = new MarkerValue("Beat " + (i + 1));
    m.label = 9;
    prop.setValueAtTime(offset + beats[i], m);
  }}
  for (var j = 0; j < onsets.length; j++) {{
    var om = new MarkerValue("Peak");
    om.label = 1;
    prop.setValueAtTime(offset + onsets[j], om);
  }}
  app.endUndoGroup();
  alert("Added " + beats.length + " beats and " + onsets.length + " peak markers!");
}})();
"""
        jsx_path.write_text(jsx_script, encoding="utf-8")

        return {
            "bpm": round(bpm, 2),
            "duration": round(duration, 3),
            "beats": beat_times,
            "onsets": onset_times,
            "envelope": envelope,
            "labelsPath": str(labels_path),
            "jsxPath": str(jsx_path),
        }


def main() -> int:
    parser = argparse.ArgumentParser(description="Requiem Scene Cut & Beat Sync Analyzer")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--mode", default="scenes", choices=["scenes", "beats", "both"])
    parser.add_argument("--detector", default="adaptive", choices=["adaptive", "content", "threshold"])
    parser.add_argument("--threshold", type=float, default=27.0)
    parser.add_argument("--min-scene-len", type=float, default=0.4)
    parser.add_argument("--split-clips", action="store_true")
    parser.add_argument("--clip-mode", default="lossless", choices=["lossless", "accurate"])
    parser.add_argument("--sensitivity", type=float, default=0.6)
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

    result: dict = {
        "inputPath": str(in_path),
        "fileName": in_path.name,
        "mode": args.mode,
    }

    if args.mode in ("scenes", "both"):
        result["sceneData"] = analyze_scenes(
            in_path,
            out_dir,
            args.detector,
            args.threshold,
            args.min_scene_len,
            args.split_clips,
            args.clip_mode,
        )

    if args.mode in ("beats", "both"):
        result["beatData"] = analyze_beats(in_path, out_dir, args.sensitivity)

    analysis_json = out_dir / f"{in_path.stem} [Analysis].json"
    analysis_json.write_text(json.dumps(result, indent=2), encoding="utf-8")

    primary_out = str(analysis_json)
    if args.mode == "scenes" and "sceneData" in result:
        primary_out = result["sceneData"]["edlPath"]
    elif args.mode == "beats" and "beatData" in result:
        primary_out = result["beatData"]["jsxPath"]

    emit({
        "type": "done",
        "output": primary_out,
        "analysis_json": str(analysis_json),
    })
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)
