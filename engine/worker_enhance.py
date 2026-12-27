import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import sys
from typing import List, Optional, Tuple
import urllib.request

import cv2
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

OPENPROTEUS_URL = (
    "https://github.com/Sirosky/Upscale-Hub/releases/download/OpenProteus/"
    "2x_OpenProteus_Compact_i2_70K.pth"
)
OPENPROTEUS_FILENAME = "2x_OpenProteus_Compact_i2_70K.pth"


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Requiem Neural Detail Restoration Worker (OpenProteus Compact CUDA)"
    )
    p.add_argument("--input-dir", required=True, help="Directory of input PNG frames")
    p.add_argument("--output-dir", required=True, help="Directory for enhanced PNG frames")
    p.add_argument("--model-path", default="", help="Optional path to OpenProteus .pth weights")
    p.add_argument("--blend", type=float, default=0.92, help="Restored-to-original blend (0..1)")
    p.add_argument("--batch-size", type=int, default=2, help="GPU batch size for <=1080p")
    return p.parse_args()


class SRVGGNetCompact(nn.Module):
    """25-line standalone SRVGGNetCompact (Real-ESRGAN / OpenProteus Compact 2x)."""

    def __init__(
        self,
        num_in_ch: int = 3,
        num_out_ch: int = 3,
        num_feat: int = 64,
        num_conv: int = 16,
        upscale: int = 2,
    ) -> None:
        super().__init__()
        self.upscale = upscale
        self.body = nn.ModuleList()
        self.body.append(nn.Conv2d(num_in_ch, num_feat, 3, 1, 1))
        self.body.append(nn.PReLU(num_parameters=num_feat))
        for _ in range(num_conv):
            self.body.append(nn.Conv2d(num_feat, num_feat, 3, 1, 1))
            self.body.append(nn.PReLU(num_parameters=num_feat))
        self.body.append(nn.Conv2d(num_feat, num_out_ch * upscale * upscale, 3, 1, 1))
        self.upsampler = nn.PixelShuffle(upscale)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = x
        for layer in self.body:
            out = layer(out)
        out = self.upsampler(out)
        base = F.interpolate(x, scale_factor=self.upscale, mode="nearest")
        return out + base


def resolve_or_download_model(explicit_path: str) -> Optional[Path]:
    default_path = Path(__file__).resolve().parent / "models" / "enhance" / OPENPROTEUS_FILENAME
    target = Path(explicit_path) if explicit_path.strip() else default_path
    if target.is_file() and target.stat().st_size > 500_000:
        return target

    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_part = target.with_suffix(".pth.part")
        print(
            "[PROGRESS] 3|Enhancing details|Fetching OpenProteus Compact model (2.4 MB)...",
            flush=True,
        )
        req = urllib.request.Request(OPENPROTEUS_URL, headers={"User-Agent": "Requiem/2.0"})
        with urllib.request.urlopen(req, timeout=25) as resp, open(tmp_part, "wb") as fh:
            fh.write(resp.read())
        if tmp_part.stat().st_size > 500_000:
            os.replace(tmp_part, target)
            return target
        tmp_part.unlink(missing_ok=True)
    except Exception:
        pass
    return None


def load_proteus_model(
    weights_path: Path, device: torch.device, use_fp16: bool
) -> SRVGGNetCompact:
    sd = torch.load(str(weights_path), map_location="cpu", weights_only=True)
    if isinstance(sd, dict):
        if "params_ema" in sd:
            sd = sd["params_ema"]
        elif "params" in sd:
            sd = sd["params"]
    model = SRVGGNetCompact(num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=16, upscale=2)
    model.load_state_dict(sd, strict=True)
    model.eval().to(device)
    if use_fp16:
        model.half()
    if device.type == "cuda":
        model.to(memory_format=torch.channels_last)
    return model


def infer_2x_then_1x(
    model: SRVGGNetCompact, x: torch.Tensor, tile_size: int = 1280, tile_pad: int = 24
) -> torch.Tensor:
    """Runs 2x OpenProteus neural restoration (tiled on >2.8MP frames) -> crisp area 1x + edge micro-contrast."""
    n, c, h, w = x.shape
    if h * w <= 2600 * 1500:
        up = model(x)
        down = F.interpolate(up, size=(h, w), mode="area").clamp_(0.0, 1.0)
    else:
        # Spatial tiled inference with clean overlap crop for 4K/UHD VRAM safety
        down = torch.zeros_like(x)
        tiles_y = (h + tile_size - 1) // tile_size
        tiles_x = (w + tile_size - 1) // tile_size
        for ty in range(tiles_y):
            for tx in range(tiles_x):
                ofs_x = tx * tile_size
                ofs_y = ty * tile_size
                in_x1 = max(ofs_x - tile_pad, 0)
                in_x2 = min(ofs_x + tile_size + tile_pad, w)
                in_y1 = max(ofs_y - tile_pad, 0)
                in_y2 = min(ofs_y + tile_size + tile_pad, h)

                tile = x[:, :, in_y1:in_y2, in_x1:in_x2]
                up_tile = model(tile)
                restored = F.interpolate(
                    up_tile,
                    size=(in_y2 - in_y1, in_x2 - in_x1),
                    mode="area",
                ).clamp_(0.0, 1.0)

                crop_x1 = ofs_x - in_x1
                crop_y1 = ofs_y - in_y1
                crop_x2 = crop_x1 + min(tile_size, w - ofs_x)
                crop_y2 = crop_y1 + min(tile_size, h - ofs_y)
                down[:, :, ofs_y : min(ofs_y + tile_size, h), ofs_x : min(ofs_x + tile_size, w)] = (
                    restored[:, :, crop_y1:crop_y2, crop_x1:crop_x2]
                )

    # Recover crisp edge micro-contrast in float32 (area 2x->1x avoids bicubic softening)
    d32 = down.float()
    blurred = F.avg_pool2d(F.pad(d32, (1, 1, 1, 1), mode="reflect"), 3, 1)
    detail = d32 - blurred
    crisp = (d32 + torch.clamp(detail * 0.28, -0.06, 0.06)).clamp_(0.0, 1.0)
    return crisp.to(x.dtype)


class PerceptualFallbackRestorer:
    """Zero-download Rec.709 Luma edge-preserving restorer (offline fallback only)."""

    def __init__(self, device: torch.device) -> None:
        self.device = device

    @torch.inference_mode()
    def process_batch(self, x: torch.Tensor) -> torch.Tensor:
        r, g, b = x[:, 0:1], x[:, 1:2], x[:, 2:3]
        y = 0.2126 * r + 0.7152 * g + 0.0722 * b
        cb = (b - y) / 1.8556
        cr = (r - y) / 1.5748

        coords = torch.arange(-2, 3, dtype=torch.float32, device=self.device)
        k1 = torch.exp(-(coords * coords) / (2.0 * 0.9 * 0.9))
        k1 /= k1.sum()
        kh = k1.view(1, 1, 1, -1)
        kv = k1.view(1, 1, -1, 1)
        blur = F.conv2d(F.pad(F.conv2d(F.pad(y, (2, 2, 0, 0), mode="reflect"), kh), (0, 0, 2, 2), mode="reflect"), kv)

        detail = y - blur
        mag = torch.abs(detail)
        excess = torch.clamp(mag - 0.004, min=0.0)
        taper = 1.0 / (1.0 + (mag / 0.07) ** 2)
        y_cand = y + torch.sign(detail) * excess * taper * 0.85

        yp = F.pad(y, (1, 1, 1, 1), mode="reflect")
        lmax = F.max_pool2d(yp, 3, 1)
        lmin = -F.max_pool2d(-yp, 3, 1)
        y_out = torch.clamp(y_cand, lmin - 0.015, lmax + 0.015).clamp_(0.0, 1.0)

        r_out = (y_out + 1.5748 * cr).clamp_(0.0, 1.0)
        b_out = (y_out + 1.8556 * cb).clamp_(0.0, 1.0)
        g_out = ((y_out - 0.2126 * r_out - 0.0722 * b_out) / 0.7152).clamp_(0.0, 1.0)
        return torch.cat([r_out, g_out, b_out], dim=1)


def load_frame(path: Path) -> Tuple[Path, np.ndarray, bool]:
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise RuntimeError(f"Failed to read frame: {path}")
    is_16bit = img.dtype == np.uint16
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
    elif img.shape[2] == 4:
        img = cv2.cvtColor(img, cv2.COLOR_BGRA2RGB)
    else:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    scale = 65535.0 if is_16bit else 255.0
    arr = np.ascontiguousarray(img.astype(np.float32) / scale)
    return path, arr, is_16bit


def save_frame(args: Tuple[Path, np.ndarray, bool]) -> None:
    dst_path, rgb_float, is_16bit = args
    if is_16bit:
        out_rgb = np.clip(rgb_float * 65535.0 + 0.5, 0, 65535).astype(np.uint16)
    else:
        out_rgb = np.clip(rgb_float * 255.0 + 0.5, 0, 255).astype(np.uint8)
    out_bgr = cv2.cvtColor(out_rgb, cv2.COLOR_RGB2BGR)
    # Level 0 writes fast uncompressed intermediate PNG for zero CPU encode bottleneck before RIFE/FFmpeg
    ok = cv2.imwrite(str(dst_path), out_bgr, [cv2.IMWRITE_PNG_COMPRESSION, 0])
    if not ok:
        raise RuntimeError(f"Failed to write frame: {dst_path}")


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    args = parse_args()
    in_dir = Path(args.input_dir)
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    frames = sorted(in_dir.glob("*.png"))
    if not frames:
        print("[PROGRESS] 100|Enhance Details|No frames to process", flush=True)
        return 0

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    if device.type == "cuda":
        torch.backends.cudnn.benchmark = True

    use_fp16 = device.type == "cuda"
    weights_path = resolve_or_download_model(args.model_path)
    proteus: Optional[SRVGGNetCompact] = None
    fallback: Optional[PerceptualFallbackRestorer] = None

    if weights_path is not None:
        proteus = load_proteus_model(weights_path, device, use_fp16)
        mode_desc = f"OpenProteus Compact CUDA ({torch.cuda.get_device_name(0)})" if device.type == "cuda" else "OpenProteus CPU"
    else:
        fallback = PerceptualFallbackRestorer(device)
        mode_desc = "Perceptual Detail Restorer (offline fallback)"

    print(f"[PROGRESS] 5|Enhancing details|{mode_desc}", flush=True)

    total = len(frames)
    blend = max(0.0, min(1.0, float(args.blend)))
    # Peek first frame dimensions to set safe GPU batch size (VRAM guard for 8GB GPUs)
    first_meta = cv2.imread(str(frames[0]), cv2.IMREAD_UNCHANGED)
    fh, fw = first_meta.shape[:2] if first_meta is not None else (1080, 1920)
    if proteus is None:
        batch_size = max(1, min(args.batch_size, 4))
    elif fh * fw > 2000 * 1150:
        batch_size = 1
    else:
        batch_size = max(1, min(args.batch_size, 2 if device.type == "cuda" else 1))

    processed = 0
    with ThreadPoolExecutor(max_workers=4) as read_pool, ThreadPoolExecutor(max_workers=4) as write_pool:
        pending_writes = []
        for start in range(0, total, batch_size):
            chunk = frames[start : start + batch_size]
            loaded: List[Tuple[Path, np.ndarray, bool]] = list(read_pool.map(load_frame, chunk))

            np_batch = np.stack([item[1] for item in loaded], axis=0)
            t_in = torch.from_numpy(np_batch).permute(0, 3, 1, 2).contiguous()
            if device.type == "cuda":
                t_in = t_in.to(device, non_blocking=True)

            with torch.inference_mode():
                if proteus is not None:
                    t_work = t_in.half() if use_fp16 else t_in
                    if device.type == "cuda":
                        t_work = t_work.to(memory_format=torch.channels_last)
                    t_restored = infer_2x_then_1x(proteus, t_work).float()
                    t_out = torch.lerp(t_in, t_restored, blend) if blend < 0.999 else t_restored
                else:
                    assert fallback is not None
                    t_out = fallback.process_batch(t_in)

            out_np = t_out.permute(0, 2, 3, 1).contiguous().cpu().numpy()

            while len(pending_writes) > 8:
                pending_writes.pop(0).result()

            for idx, (src_p, _, is_16) in enumerate(loaded):
                dst_p = out_dir / src_p.name
                pending_writes.append(
                    write_pool.submit(save_frame, (dst_p, out_np[idx], is_16))
                )

            processed += len(chunk)
            pct = 5.0 + (processed * 95.0) / total
            print(
                f"[PROGRESS] {pct:.1f}|Enhancing details|Restored {processed}/{total} frames",
                flush=True,
            )

        for fut in pending_writes:
            fut.result()

    if device.type == "cuda":
        torch.cuda.empty_cache()

    print(
        f"[PROGRESS] 100|Enhance Details|Enhanced {total} frames cleanly",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
