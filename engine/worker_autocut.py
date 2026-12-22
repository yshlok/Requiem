import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]")


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Requiem Auto-Cut Silence & Dead-Air Remover Worker")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--threshold", default="4%")
    parser.add_argument("--margin", default="0.2s")
    parser.add_argument("--silent-speed", default="99999")
    parser.add_argument("--export", default="mp4", choices=["mp4", "wav", "premiere", "resolve", "fcpx"])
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

    ext_map = {
        "mp4": "mp4",
        "wav": "wav",
        "premiere": "xml",
        "resolve": "xml",
        "fcpx": "fcpxml",
    }
    tag_map = {
        "mp4": "AutoCut",
        "wav": "AutoCut Audio",
        "premiere": "Premiere",
        "resolve": "Resolve",
        "fcpx": "FCPX",
    }
    out_file = out_dir / f"{in_path.stem} [{tag_map[args.export]}].{ext_map[args.export]}"

    emit({"type": "progress", "percent": 15, "stage": "Analyzing loudness", "message": f"Scanning {in_path.name} for silence (< {args.threshold})..."})

    auto_editor_exe = Path(sys.executable).parent / "auto-editor.exe"
    if not auto_editor_exe.exists():
        auto_editor_exe = Path("auto-editor")

    when_silent = "cut" if args.silent_speed in ("99999", "cut") else f"speed:{args.silent_speed}"
    cmd = [
        str(auto_editor_exe),
        str(in_path),
        "--edit", f"audio:threshold={args.threshold}",
        "--margin", args.margin,
        "--when-silent", when_silent,
        "--output", str(out_file),
        "--no-open",
    ]
    if args.export in ("premiere", "resolve", "fcpx"):
        export_flag = "final-cut-pro" if args.export == "fcpx" else args.export
        cmd.extend(["--export", export_flag])
    elif args.export == "wav":
        cmd.append("-vn")

    emit({"type": "log", "message": f"$ {' '.join(cmd)}"})
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    assert proc.stdout is not None

    pct = 20.0
    for line in proc.stdout:
        clean = ANSI_RE.sub("", line).strip()
        if not clean:
            continue
        pct = min(92.0, pct + 3.0)
        emit({"type": "progress", "percent": pct, "stage": "Cutting dead air", "message": clean})

    rc = proc.wait()
    if rc != 0 or not out_file.exists():
        emit({"type": "error", "message": f"Auto-Editor exited with code {rc}."})
        return 1

    emit({"type": "done", "output": str(out_file)})
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)
