import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import sys
from typing import Dict, List, Optional, Set, Tuple
import urllib.request
import zipfile

import cv2
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

from worker_enhance import (
    infer_2x_then_1x,
    load_proteus_model,
    PerceptualFallbackRestorer,
    resolve_or_download_model as resolve_enhance_model,
)

HF_RIFE_BASE = "https://huggingface.co/anon0077/RIFE-Models/resolve/main"
MODEL_ZIPS = {
    "rife-v4.26": "RIFE_v4.26.zip",
    "rife-v4.26-heavy": "RIFE_v4.26.heavy.zip",
    "rife-v4.25": "RIFE_v4.25.zip",
    "rife-v4.22": "RIFE_v4.22.zip",
    "rife-v4.22_lite": "RIFE_v4.22.lite.zip",
    "rife-v4.18": "RIFE_v4.18.zip",
    "rife-v4.6": "RIFE_v4.6.zip",
}

_BACKWARP_GRID: Dict[Tuple[str, Tuple[int, ...]], torch.Tensor] = {}


def warp(ten_input: torch.Tensor, ten_flow: torch.Tensor) -> torch.Tensor:
    k = (str(ten_flow.device), tuple(ten_flow.shape))
    grid_base = _BACKWARP_GRID.get(k)
    if grid_base is None:
        h, w = ten_flow.shape[2], ten_flow.shape[3]
        ten_h = (
            torch.linspace(-1.0, 1.0, w, device=ten_flow.device, dtype=ten_flow.dtype)
            .view(1, 1, 1, w)
            .expand(ten_flow.shape[0], -1, h, -1)
        )
        ten_v = (
            torch.linspace(-1.0, 1.0, h, device=ten_flow.device, dtype=ten_flow.dtype)
            .view(1, 1, h, 1)
            .expand(ten_flow.shape[0], -1, -1, w)
        )
        grid_base = torch.cat([ten_h, ten_v], 1)
        _BACKWARP_GRID[k] = grid_base

    flow_norm = torch.cat(
        [
            ten_flow[:, 0:1, :, :] / ((ten_input.shape[3] - 1.0) / 2.0),
            ten_flow[:, 1:2, :, :] / ((ten_input.shape[2] - 1.0) / 2.0),
        ],
        1,
    )
    g = (grid_base + flow_norm).permute(0, 2, 3, 1)
    return F.grid_sample(
        input=ten_input,
        grid=g,
        mode="bilinear",
        padding_mode="border",
        align_corners=True,
    )


def conv(
    in_planes: int,
    out_planes: int,
    kernel_size: int = 3,
    stride: int = 1,
    padding: int = 1,
    dilation: int = 1,
) -> nn.Sequential:
    return nn.Sequential(
        nn.Conv2d(
            in_planes,
            out_planes,
            kernel_size=kernel_size,
            stride=stride,
            padding=padding,
            dilation=dilation,
            bias=True,
        ),
        nn.LeakyReLU(0.2, True),
    )


class Head(nn.Module):
    def __init__(self, out_ch: int = 4) -> None:
        super().__init__()
        self.cnn0 = nn.Conv2d(3, 16, 3, 2, 1)
        self.cnn1 = nn.Conv2d(16, 16, 3, 1, 1)
        self.cnn2 = nn.Conv2d(16, 16, 3, 1, 1)
        self.cnn3 = nn.ConvTranspose2d(16, out_ch, 4, 2, 1)
        self.relu = nn.LeakyReLU(0.2, True)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.relu(self.cnn0(x))
        x = self.relu(self.cnn1(x))
        x = self.relu(self.cnn2(x))
        return self.cnn3(x)


class ResConv(nn.Module):
    def __init__(self, c: int, dilation: int = 1) -> None:
        super().__init__()
        self.conv = nn.Conv2d(c, c, 3, 1, dilation, dilation=dilation, groups=1)
        self.beta = nn.Parameter(torch.ones((1, c, 1, 1)), requires_grad=True)
        self.relu = nn.LeakyReLU(0.2, True)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.relu(self.conv(x) * self.beta + x)


class IFBlock(nn.Module):
    def __init__(self, in_planes: int, c: int = 64) -> None:
        super().__init__()
        self.conv0 = nn.Sequential(
            conv(in_planes, c // 2, 3, 2, 1),
            conv(c // 2, c, 3, 2, 1),
        )
        self.convblock = nn.Sequential(*(ResConv(c) for _ in range(8)))
        self.lastconv = nn.Sequential(
            nn.ConvTranspose2d(c, 4 * 13, 4, 2, 1),
            nn.PixelShuffle(2),
        )

    def forward(
        self, x: torch.Tensor, flow: Optional[torch.Tensor] = None, scale: float = 1.0
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        x = F.interpolate(x, scale_factor=1.0 / scale, mode="bilinear", align_corners=False)
        if flow is not None:
            flow = (
                F.interpolate(flow, scale_factor=1.0 / scale, mode="bilinear", align_corners=False)
                * (1.0 / scale)
            )
            x = torch.cat((x, flow), 1)
        feat = self.convblock(self.conv0(x))
        tmp = self.lastconv(feat)
        tmp = F.interpolate(tmp, scale_factor=scale, mode="bilinear", align_corners=False)
        return tmp[:, :4] * scale, tmp[:, 4:5], tmp[:, 5:]


class IFNet(nn.Module):
    def __init__(self, head_ch: int = 4) -> None:
        super().__init__()
        self.block0 = IFBlock(7 + 2 * head_ch, c=192)
        self.block1 = IFBlock(8 + 4 + 2 * head_ch + 8, c=128)
        self.block2 = IFBlock(8 + 4 + 2 * head_ch + 8, c=96)
        self.block3 = IFBlock(8 + 4 + 2 * head_ch + 8, c=64)
        self.block4 = IFBlock(8 + 4 + 2 * head_ch + 8, c=32)
        self.encode = Head(out_ch=head_ch)

    def infer_pair_batch(
        self,
        img0: torch.Tensor,
        img1: torch.Tensor,
        f0: torch.Tensor,
        f1: torch.Tensor,
        timesteps: List[float],
        scale_list: List[float],
    ) -> torch.Tensor:
        """Evaluates multiple timesteps cleanly in one batched GPU call with reused Head features."""
        b = len(timesteps)
        img0_b = img0.expand(b, -1, -1, -1)
        img1_b = img1.expand(b, -1, -1, -1)
        f0_b = f0.expand(b, -1, -1, -1)
        f1_b = f1.expand(b, -1, -1, -1)
        h, w = img0.shape[2], img0.shape[3]
        t_vals = torch.tensor(timesteps, device=img0.device, dtype=img0.dtype).view(b, 1, 1, 1)
        t_tensor = t_vals.expand(b, 1, h, w)

        warped0, warped1 = img0_b, img1_b
        flow = None
        mask = None
        feat = None
        blocks = (self.block0, self.block1, self.block2, self.block3, self.block4)
        for i, blk in enumerate(blocks):
            if flow is None:
                flow, mask, feat = blk(
                    torch.cat((img0_b, img1_b, f0_b, f1_b, t_tensor), 1),
                    None,
                    scale=scale_list[i],
                )
            else:
                wf0 = warp(f0_b, flow[:, :2])
                wf1 = warp(f1_b, flow[:, 2:4])
                fd, mask, feat = blk(
                    torch.cat((warped0, warped1, wf0, wf1, t_tensor, mask, feat), 1),
                    flow,
                    scale=scale_list[i],
                )
                flow = flow + fd
            warped0 = warp(img0_b, flow[:, :2])
            warped1 = warp(img1_b, flow[:, 2:4])
        m = torch.sigmoid(mask)
        return (warped0 * m + warped1 * (1.0 - m)).clamp(0.0, 1.0)


def resolve_or_download_rife(model_name: str) -> Optional[Path]:
    pt_root = Path(__file__).resolve().parent / "models" / "rife_pt"
    chosen = model_name if model_name in MODEL_ZIPS else "rife-v4.26"
    model_dir = pt_root / chosen
    candidates = [
        model_dir / "train_log" / "flownet.pkl",
        model_dir / "flownet.pkl",
    ]
    for c in candidates:
        if c.is_file() and c.stat().st_size > 1_000_000:
            return c

    zip_name = MODEL_ZIPS[chosen]
    zip_path = pt_root / zip_name
    try:
        pt_root.mkdir(parents=True, exist_ok=True)
        model_dir.mkdir(parents=True, exist_ok=True)
        part = zip_path.with_suffix(".zip.part")
        print(f"[PROGRESS] 2|RIFE CUDA|Downloading {chosen} weights...", flush=True)
        req = urllib.request.Request(
            f"{HF_RIFE_BASE}/{zip_name}", headers={"User-Agent": "Requiem/2.0"}
        )
        with urllib.request.urlopen(req, timeout=45) as resp, open(part, "wb") as fh:
            while True:
                buf = resp.read(1024 * 256)
                if not buf:
                    break
                fh.write(buf)
        os.replace(part, zip_path)
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(model_dir)
        zip_path.unlink(missing_ok=True)
        for c in candidates:
            if c.is_file():
                return c
    except Exception:
        zip_path.unlink(missing_ok=True)
    return None


def load_rife_model(pkl_path: Path, device: torch.device, use_fp16: bool) -> IFNet:
    sd = torch.load(str(pkl_path), map_location="cpu")
    clean = {k.replace("module.", ""): v for k, v in sd.items()}
    in_b0 = int(clean["block0.conv0.0.0.weight"].shape[1]) if "block0.conv0.0.0.weight" in clean else 15
    head_ch = max(4, (in_b0 - 7) // 2)
    net = IFNet(head_ch=head_ch)
    net.load_state_dict(clean, strict=False)
    net.eval().to(device)
    if use_fp16:
        net.half()
    return net


def pad_to_multiple(t: torch.Tensor, mult: int) -> Tuple[torch.Tensor, int, int]:
    _, _, h, w = t.shape
    ph = ((h - 1) // mult + 1) * mult
    pw = ((w - 1) // mult + 1) * mult
    if ph == h and pw == w:
        return t, h, w
    return F.pad(t, (0, pw - w, 0, ph - h), mode="replicate"), h, w


def load_png(path: Path) -> Tuple[np.ndarray, bool]:
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise RuntimeError(f"Failed to read frame: {path}")
    is_16 = img.dtype == np.uint16
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
    elif img.shape[2] == 4:
        img = cv2.cvtColor(img, cv2.COLOR_BGRA2RGB)
    else:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    scale = 65535.0 if is_16 else 255.0
    return np.ascontiguousarray(img.astype(np.float32) / scale), is_16


def save_png(args: Tuple[Path, np.ndarray, bool]) -> None:
    dst, arr_rgb, is_16 = args
    if is_16:
        out = np.clip(arr_rgb * 65535.0 + 0.5, 0, 65535).astype(np.uint16)
    else:
        out = np.clip(arr_rgb * 255.0 + 0.5, 0, 255).astype(np.uint8)
    bgr = cv2.cvtColor(out, cv2.COLOR_RGB2BGR)
    if not cv2.imwrite(str(dst), bgr, [cv2.IMWRITE_PNG_COMPRESSION, 1]):
        raise RuntimeError(f"Failed to write frame: {dst}")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Requiem Exact-Timestep CUDA RIFE + Enhance Worker")
    p.add_argument("--input-dir", required=True)
    p.add_argument("--output-dir", default="", help="Optional PNG output directory (for PNG Seq)")
    p.add_argument("--raw-out", default="", help="Optional fast rgb24 rawvideo output file path")
    p.add_argument("--model", default="rife-v4.26")
    p.add_argument("--factor", type=int, default=4)
    p.add_argument("--scale", type=float, default=1.0)
    p.add_argument("--tta", action="store_true", help="Symmetric forward/reverse temporal TTA")
    p.add_argument("--enhance", action="store_true", help="Run OpenProteus detail restoration in-VRAM")
    p.add_argument("--cuts", default="", help="Comma-separated 0-based anchor indices with hard cut after them")
    p.add_argument("--spans", default="", help="Comma-separated factor per interval (for dedup)")
    p.add_argument("--drop-final-anchor", action="store_true", help="Trim lookahead mode: omit last endpoint")
    return p.parse_args()


def main() -> int:
    args = parse_args()
    in_dir = Path(args.input_dir)
    out_dir = Path(args.output_dir) if args.output_dir else None
    raw_out_path = Path(args.raw_out) if args.raw_out else None
    if out_dir is None and raw_out_path is None:
        raise RuntimeError("Specify --output-dir or --raw-out")
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
    if raw_out_path is not None:
        raw_out_path.parent.mkdir(parents=True, exist_ok=True)

    frames = sorted(in_dir.glob("*.png"))
    if len(frames) < 2:
        raise RuntimeError("Need at least 2 input PNG frames")

    pkl_path = resolve_or_download_rife(args.model)
    if pkl_path is None:
        return 2

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_fp16 = device.type == "cuda"
    if use_fp16:
        torch.backends.cudnn.benchmark = True

    net = load_rife_model(pkl_path, device, use_fp16)

    proteus = None
    enh_fallback = None
    if args.enhance:
        enh_weights = resolve_enhance_model("")
        if enh_weights is not None:
            proteus = load_proteus_model(enh_weights, device, use_fp16)
        else:
            enh_fallback = PerceptualFallbackRestorer(device)

    scale = max(0.25, min(2.0, float(args.scale)))
    pad_mult = max(64, int(round(64.0 / scale)))
    scale_list = [16.0 / scale, 8.0 / scale, 4.0 / scale, 2.0 / scale, 1.0 / scale]

    cuts: Set[int] = set()
    if args.cuts.strip():
        cuts = {int(x) for x in args.cuts.split(",") if x.strip().isdigit()}

    n_in = len(frames)
    n_intervals = n_in - 1
    if args.spans.strip():
        spans = [max(1, int(x)) for x in args.spans.split(",") if x.strip()]
        if len(spans) != n_intervals:
            spans = [max(2, args.factor)] * n_intervals
    else:
        spans = [max(2, args.factor)] * n_intervals

    total_out = sum(spans) + (0 if args.drop_final_anchor else 1)
    gpu_name = torch.cuda.get_device_name(0) if device.type == "cuda" else "CPU"
    enh_tag = " + OpenProteus" if args.enhance else ""
    print(
        f"[PROGRESS] 3|RIFE {args.model}{enh_tag}|{gpu_name} · scale={scale:g} · {total_out} frames",
        flush=True,
    )

    raw_fh = open(raw_out_path, "wb", buffering=8 * 1024 * 1024) if raw_out_path is not None else None
    out_idx = 0
    written = 0

    try:
        with ThreadPoolExecutor(max_workers=4) as read_pool, ThreadPoolExecutor(max_workers=6) as write_pool:
            pending_pngs = []

            def write_frame_np(arr_rgb: np.ndarray, is_16: bool) -> None:
                nonlocal out_idx
                out_idx += 1
                if raw_fh is not None:
                    if arr_rgb.dtype == np.uint8:
                        raw_fh.write(arr_rgb.tobytes())
                    else:
                        u8 = np.clip(arr_rgb * 255.0 + 0.5, 0, 255).astype(np.uint8)
                        raw_fh.write(u8.tobytes())
                elif out_dir is not None:
                    dst = out_dir / f"{out_idx:08d}.png"
                    while len(pending_pngs) > 12:
                        pending_pngs.pop(0).result()
                    pending_pngs.append(write_pool.submit(save_png, (dst, arr_rgb, is_16)))

            def save_png(args: Tuple[Path, np.ndarray, bool]) -> None:
                dst, arr_rgb, is_16 = args
                if arr_rgb.dtype == np.uint8:
                    out = arr_rgb
                elif is_16:
                    out = np.clip(arr_rgb * 65535.0 + 0.5, 0, 65535).astype(np.uint16)
                else:
                    out = np.clip(arr_rgb * 255.0 + 0.5, 0, 255).astype(np.uint8)
                bgr = cv2.cvtColor(out, cv2.COLOR_RGB2BGR)
                if not cv2.imwrite(str(dst), bgr, [cv2.IMWRITE_PNG_COMPRESSION, 1]):
                    raise RuntimeError(f"Failed to write frame: {dst}")

            def prepare_gpu_frame(arr_rgb: np.ndarray, is_16: bool) -> Tuple[np.ndarray, torch.Tensor, torch.Tensor, int, int]:
                t_raw = torch.from_numpy(arr_rgb).permute(2, 0, 1).unsqueeze(0)
                if device.type == "cuda":
                    t_raw = t_raw.to(device, non_blocking=True)
                with torch.inference_mode():
                    if proteus is not None:
                        t_w = t_raw.half() if use_fp16 else t_raw
                        if device.type == "cuda":
                            t_w = t_w.to(memory_format=torch.channels_last)
                        t_enh = infer_2x_then_1x(proteus, t_w).float()
                        # Gentle 0.42 restoration preserves fine anime/CG textures without plastic smoothing
                        t_clean = torch.lerp(t_raw, t_enh, 0.42)
                        if not is_16 and raw_fh is not None:
                            arr_out = (t_clean.clamp(0.0, 1.0) * 255.0 + 0.5).to(torch.uint8).squeeze(0).permute(1, 2, 0).contiguous().cpu().numpy()
                        else:
                            arr_out = t_clean.squeeze(0).permute(1, 2, 0).cpu().numpy()
                    elif enh_fallback is not None:
                        t_clean = enh_fallback.process_batch(t_raw)
                        if not is_16 and raw_fh is not None:
                            arr_out = (t_clean.clamp(0.0, 1.0) * 255.0 + 0.5).to(torch.uint8).squeeze(0).permute(1, 2, 0).contiguous().cpu().numpy()
                        else:
                            arr_out = t_clean.squeeze(0).permute(1, 2, 0).cpu().numpy()
                    else:
                        t_clean = t_raw
                        arr_out = arr_rgb

                    t_rife = t_clean.half() if use_fp16 else t_clean
                    t_pad, orig_h, orig_w = pad_to_multiple(t_rife, pad_mult)
                    feat = net.encode(t_pad)
                return arr_out, t_pad, feat, orig_h, orig_w

            raw0, is16_0 = load_png(frames[0])
            prev_arr, prev_t, prev_f, orig_h, orig_w = prepare_gpu_frame(raw0, is16_0)
            prev_16 = is16_0

            next_fut = read_pool.submit(load_png, frames[1])
            step_batch_cap = 3 if (orig_h * orig_w > 2000 * 1150) else 6

            for i in range(n_intervals):
                raw_next, cur_16 = next_fut.result()
                if i + 2 < n_in:
                    next_fut = read_pool.submit(load_png, frames[i + 2])
                cur_arr, cur_t, cur_f, _, _ = prepare_gpu_frame(raw_next, cur_16)

                # Always emit untouched/restored source anchor
                write_frame_np(prev_arr, prev_16)
                written += 1

                span_k = spans[i]
                if i in cuts:
                    for _ in range(1, span_k):
                        write_frame_np(prev_arr, prev_16)
                        written += 1
                else:
                    ts_list = [float(s) / float(span_k) for s in range(1, span_k)]
                    want_u8 = (not prev_16 and not cur_16) and (raw_fh is not None)
                    with torch.inference_mode():
                        for chunk_start in range(0, len(ts_list), step_batch_cap):
                            sub_ts = ts_list[chunk_start : chunk_start + step_batch_cap]
                            preds = net.infer_pair_batch(prev_t, cur_t, prev_f, cur_f, sub_ts, scale_list)
                            if args.tta:
                                rev_ts = [1.0 - t for t in sub_ts]
                                preds_rev = net.infer_pair_batch(cur_t, prev_t, cur_f, prev_f, rev_ts, scale_list)
                                preds = 0.5 * (preds + preds_rev)
                            preds = preds[:, :, :orig_h, :orig_w]
                            if want_u8:
                                batch_np = (preds.clamp(0.0, 1.0) * 255.0 + 0.5).to(torch.uint8).permute(0, 2, 3, 1).contiguous().cpu().numpy()
                            else:
                                batch_np = preds.float().permute(0, 2, 3, 1).cpu().numpy()
                            for b_idx in range(batch_np.shape[0]):
                                write_frame_np(batch_np[b_idx], prev_16 or cur_16)
                                written += 1

                pct = 3.0 + (written * 97.0) / max(1, total_out)
                print(
                    f"[PROGRESS] {pct:.1f}|Interpolating ({written}/{total_out})|Frame {written}/{total_out}",
                    flush=True,
                )

                prev_arr, prev_16, prev_t, prev_f = cur_arr, cur_16, cur_t, cur_f

            if not args.drop_final_anchor:
                write_frame_np(prev_arr, prev_16)
                written += 1

            for fut in pending_pngs:
                fut.result()
    finally:
        if raw_fh is not None:
            raw_fh.close()

    if device.type == "cuda":
        torch.cuda.empty_cache()

    print(
        f"[PROGRESS] 100|RIFE Complete|Generated {written} zero-stutter frames",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
