import argparse
import os
import sys
from pathlib import Path
from typing import List, Tuple

import cv2
import numpy as np
import torch
from rapidocr_onnxruntime import RapidOCR


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Requiem AI Caption & Text Remover (RapidOCR + Big-LaMa)")
    p.add_argument("--input-dir", help="Directory containing extracted PNG frames")
    p.add_argument("--output-dir", help="Directory to write cleaned frames (defaults to in-place)")
    p.add_argument("--single-in", help="Single image test input")
    p.add_argument("--single-out", help="Single image test output")
    p.add_argument(
        "--lama-model",
        default=str(Path(__file__).resolve().parent / "models" / "lama" / "big-lama.pt"),
        help="Path to big-lama.pt TorchScript model",
    )
    return p.parse_args()


def clamp_box(pts: np.ndarray, w: int, h: int) -> Tuple[int, int, int, int]:
    xs = pts[:, 0]
    ys = pts[:, 1]
    x1 = max(0, int(np.floor(xs.min())))
    y1 = max(0, int(np.floor(ys.min())))
    x2 = min(w, int(np.ceil(xs.max())))
    y2 = min(h, int(np.ceil(ys.max())))
    return x1, y1, x2, y2


def detect_text_polys(ocr_full: RapidOCR, ocr_roi: RapidOCR, bgr: np.ndarray) -> List[np.ndarray]:
    h, w = bgr.shape[:2]
    polys: List[np.ndarray] = []

    # 1. Full-frame detection + recognition (filters random non-text background clutter)
    res_full, _ = ocr_full(bgr)
    if res_full:
        for item in res_full:
            pts = np.array(item[0], dtype=np.float32)
            txt = str(item[1] or "").strip()
            score = float(item[2] or 0.0)
            if len(txt) >= 1 and score >= 0.42:
                polys.append(pts)

    # 2. High-contrast bottom & corner strips for faint watermarks / UIDs / white-on-bright subs
    strips = [
        (0, int(h * 0.72), w, h),                   # Lower subtitle + bottom corners strip
        (0, 0, int(w * 0.35), int(h * 0.16)),       # Top-left watermark corner
        (int(w * 0.65), 0, w, int(h * 0.16)),       # Top-right watermark corner
    ]
    lab_clahe = cv2.createCLAHE(clipLimit=2.4, tileGridSize=(8, 8))

    for sx1, sy1, sx2, sy2 in strips:
        if sx2 - sx1 < 32 or sy2 - sy1 < 24:
            continue
        crop = bgr[sy1:sy2, sx1:sx2]
        # Enhance local contrast gently so low-opacity watermarks & thin drop-shadow subs pop for OCR
        lab = cv2.cvtColor(crop, cv2.COLOR_BGR2LAB)
        l, a, b = cv2.split(lab)
        l2 = lab_clahe.apply(l)
        enhanced = cv2.cvtColor(cv2.merge([l2, a, b]), cv2.COLOR_LAB2BGR)

        res_strip, _ = ocr_roi(enhanced)
        if res_strip:
            for item in res_strip:
                pts = np.array(item[0], dtype=np.float32)
                txt = str(item[1] or "").strip()
                score = float(item[2] or 0.0)
                if len(txt) >= 2 and score >= 0.48:
                    pts[:, 0] += sx1
                    pts[:, 1] += sy1
                    polys.append(pts)

    # 3. Subtle low-opacity corner watermark heuristic ONLY in extreme bottom corners.
    #    Returns corner candidates separately so video mode only keeps persistent overlays (>=35% frames).
    return polys


def detect_corner_watermark_polys(ocr_corner: RapidOCR, bgr: np.ndarray) -> List[np.ndarray]:
    h, w = bgr.shape[:2]
    polys: List[np.ndarray] = []
    lab_clahe = cv2.createCLAHE(clipLimit=4.8, tileGridSize=(4, 4))
    corner_boxes = [
        (0, int(h * 0.85), int(w * 0.24), h),
        (int(w * 0.76), int(h * 0.85), w, h),
        (0, 0, int(w * 0.22), int(h * 0.14)),
        (int(w * 0.78), 0, w, int(h * 0.14)),
    ]
    for cx1, cy1, cx2, cy2 in corner_boxes:
        if cx2 - cx1 < 32 or cy2 - cy1 < 24:
            continue
        crop = bgr[cy1:cy2, cx1:cx2]
        lab = cv2.cvtColor(crop, cv2.COLOR_BGR2LAB)
        l, a, b = cv2.split(lab)
        l2 = lab_clahe.apply(l)
        enh = cv2.cvtColor(cv2.merge([l2, a, b]), cv2.COLOR_LAB2BGR)
        up = cv2.resize(enh, None, fx=2.4, fy=2.4, interpolation=cv2.INTER_CUBIC)
        res_c, _ = ocr_corner(up, use_det=True, use_cls=False, use_rec=False)
        if res_c:
            for item in res_c:
                pts = np.array(item, dtype=np.float32) / 2.4
                pts[:, 0] += cx1
                pts[:, 1] += cy1
                polys.append(pts)
    return polys


def build_mask_from_polys(polys: List[np.ndarray], w: int, h: int) -> np.ndarray:
    mask = np.zeros((h, w), dtype=np.uint8)
    if not polys:
        return mask

    # Expand every polygon box slightly around edges to engulf drop shadows / dark outlines
    pad_x = max(8, int(w * 0.008))
    pad_y = max(7, int(h * 0.011))
    for pts in polys:
        x1, y1, x2, y2 = clamp_box(pts, w, h)
        if x2 <= x1 or y2 <= y1:
            continue
        # Ignore giant boxes covering >45% of screen (never a subtitle/watermark)
        if (x2 - x1) * (y2 - y1) > 0.45 * w * h:
            continue
        px1 = max(0, x1 - pad_x)
        py1 = max(0, y1 - pad_y)
        px2 = min(w, x2 + pad_x)
        py2 = min(h, y2 + pad_y)
        cv2.rectangle(mask, (px1, py1), (px2, py2), 255, -1)

    return mask


def inpaint_frame_lama(
    model: torch.jit.ScriptModule,
    device: torch.device,
    bgr: np.ndarray,
    mask: np.ndarray,
) -> np.ndarray:
    if mask.max() == 0:
        return bgr

    h, w = bgr.shape[:2]
    # Merge close mask components so subtitle words form one clean contextual rectangle
    merge_k = cv2.getStructuringElement(cv2.MORPH_RECT, (28, 12))
    grouped = cv2.dilate(mask, merge_k, iterations=1)
    num_labels, _, stats, _ = cv2.connectedComponentsWithStats(grouped, connectivity=8)

    result = bgr.copy()
    ctx_pad = max(80, int(min(w, h) * 0.10))

    with torch.inference_mode():
        for lbl in range(1, num_labels):
            rx, ry, rw, rh, area = stats[lbl]
            if area <= 0:
                continue

            # Crop region + generous context, aligned to multiple of 8 for LaMa FFC layers
            x1 = max(0, int(rx - ctx_pad))
            y1 = max(0, int(ry - ctx_pad))
            x2 = min(w, int(rx + rw + ctx_pad))
            y2 = min(h, int(ry + rh + ctx_pad))

            cw = ((x2 - x1 + 7) // 8) * 8
            ch = ((y2 - y1 + 7) // 8) * 8
            x2 = min(w, x1 + cw)
            y2 = min(h, y1 + ch)
            if x2 - x1 < cw:
                x1 = max(0, x2 - cw)
            if y2 - y1 < ch:
                y1 = max(0, y2 - ch)

            crop_bgr = result[y1:y2, x1:x2]
            crop_mask = mask[y1:y2, x1:x2]
            if crop_mask.max() == 0:
                continue

            ch_actual, cw_actual = crop_bgr.shape[:2]
            # Pad right/bottom to multiple of 8 if frame itself is smaller
            pad_r = (8 - (cw_actual % 8)) % 8
            pad_b = (8 - (ch_actual % 8)) % 8

            crop_rgb = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2RGB)
            if pad_r or pad_b:
                crop_rgb = cv2.copyMakeBorder(crop_rgb, 0, pad_b, 0, pad_r, cv2.BORDER_REFLECT_101)
                crop_m = cv2.copyMakeBorder(crop_mask, 0, pad_b, 0, pad_r, cv2.BORDER_CONSTANT, value=0)
            else:
                crop_m = crop_mask

            img_t = (
                torch.from_numpy(crop_rgb)
                .to(device=device, dtype=torch.float32)
                .permute(2, 0, 1)
                .unsqueeze(0)
                / 255.0
            )
            msk_t = (
                (torch.from_numpy(crop_m).to(device=device, dtype=torch.float32) > 127.0)
                .float()
                .unsqueeze(0)
                .unsqueeze(0)
            )

            out_t = model(img_t, msk_t)
            out_np = (
                out_t[0, :, :ch_actual, :cw_actual]
                .permute(1, 2, 0)
                .clamp(0.0, 1.0)
                .mul(255.0)
                .byte()
                .cpu()
                .numpy()
            )
            inpainted_bgr = cv2.cvtColor(out_np, cv2.COLOR_RGB2BGR)

            # Soft-feather ONLY inside a 2px mask margin so pixels outside mask stay 100% original
            alpha = (crop_mask.astype(np.float32) / 255.0)
            alpha = cv2.GaussianBlur(alpha, (5, 5), 0)[..., None]
            # Keep hard inner core at 1.0 where original mask is solid
            inner = cv2.erode(crop_mask, np.ones((3, 3), np.uint8), iterations=1) > 127
            alpha[inner] = 1.0

            blended = (
                inpainted_bgr.astype(np.float32) * alpha
                + crop_bgr.astype(np.float32) * (1.0 - alpha)
            ).astype(np.uint8)
            result[y1:y2, x1:x2] = blended

    return result


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    args = parse_args()
    if not Path(args.lama_model).exists():
        print(f"ERROR: LaMa model not found: {args.lama_model}", file=sys.stderr)
        return 2

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    # RapidOCR uses CPU ONNX cleanly (~15ms/frame) without VRAM fragmentation against PyTorch/Vulkan
    ocr_full = RapidOCR(det_limit_side_len=1440, det_thresh=0.22, det_box_thresh=0.35, det_unclip_ratio=1.7)
    ocr_roi = RapidOCR(det_limit_side_len=960, det_thresh=0.18, det_box_thresh=0.28, det_unclip_ratio=1.8)
    ocr_corner = RapidOCR(det_limit_side_len=960, det_thresh=0.12, det_box_thresh=0.20, det_unclip_ratio=1.85)

    if args.single_in and args.single_out:
        bgr = cv2.imread(args.single_in, cv2.IMREAD_COLOR)
        if bgr is None:
            print(f"ERROR: Could not read image {args.single_in}", file=sys.stderr)
            return 1
        h, w = bgr.shape[:2]
        polys = detect_text_polys(ocr_full, ocr_roi, bgr) + detect_corner_watermark_polys(ocr_corner, bgr)
        mask = build_mask_from_polys(polys, w, h)
        if mask.max() > 0:
            lama = torch.jit.load(args.lama_model, map_location=device)
            lama.eval()
            out = inpaint_frame_lama(lama, device, bgr, mask)
        else:
            out = bgr
        cv2.imwrite(args.single_out, out)
        print(f"Single frame cleaned: boxes={len(polys)}, mask_px={int((mask > 0).sum())}", flush=True)
        if device.type == "cuda":
            torch.cuda.empty_cache()

        return 0

    if not args.input_dir:
        print("ERROR: --input-dir is required.", file=sys.stderr)
        return 1

    in_dir = Path(args.input_dir)
    out_dir = Path(args.output_dir) if args.output_dir else in_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    frames = sorted([p for p in in_dir.iterdir() if p.suffix.lower() == ".png"])
    total = len(frames)
    if total == 0:
        print("ERROR: No PNG frames found.", file=sys.stderr)
        return 1

    print(f"[PROGRESS] 2 | Scanning captions | Scanning {total} frame(s) for captions & text overlays...", flush=True)

    # Pass 1: Detect per-frame masks + persistent corner watermark candidates (skip OCR on near-identical frames)
    raw_masks: List[np.ndarray] = []
    corner_masks: List[np.ndarray] = []
    frame_shape = None
    any_text = False
    prev_thumb: np.ndarray | None = None
    prev_m: np.ndarray | None = None
    prev_cm: np.ndarray | None = None

    for idx, fpath in enumerate(frames):
        bgr = cv2.imread(str(fpath), cv2.IMREAD_COLOR)
        if bgr is None:
            if frame_shape is None:
                continue
            raw_masks.append(np.zeros(frame_shape[:2], dtype=np.uint8))
            corner_masks.append(np.zeros(frame_shape[:2], dtype=np.uint8))
            continue
        if frame_shape is None:
            frame_shape = bgr.shape
        h, w = bgr.shape[:2]

        thumb = cv2.resize(cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY), (160, 90), interpolation=cv2.INTER_AREA)
        if prev_thumb is not None and prev_m is not None and prev_cm is not None:
            diff = float(np.abs(thumb.astype(np.int16) - prev_thumb.astype(np.int16)).mean())
            if diff < 1.35:
                m = prev_m.copy()
                cm = prev_cm.copy()
            else:
                polys = detect_text_polys(ocr_full, ocr_roi, bgr)
                cpolys = detect_corner_watermark_polys(ocr_corner, bgr)
                m = build_mask_from_polys(polys, w, h)
                cm = build_mask_from_polys(cpolys, w, h)
        else:
            polys = detect_text_polys(ocr_full, ocr_roi, bgr)
            cpolys = detect_corner_watermark_polys(ocr_corner, bgr)
            m = build_mask_from_polys(polys, w, h)
            cm = build_mask_from_polys(cpolys, w, h)

        prev_thumb, prev_m, prev_cm = thumb, m, cm
        if m.max() > 0 or cm.max() > 0:
            any_text = True
        raw_masks.append(m)
        corner_masks.append(cm)

        if idx == 0 or (idx + 1) % 8 == 0 or idx + 1 == total:
            pct = 2 + int(((idx + 1) / total) * 38)
            print(f"[PROGRESS] {pct} | Scanning captions | Scanned {idx + 1}/{total} frames", flush=True)

    if not any_text:
        print("[PROGRESS] 100 | Captions clean | No captions or text overlays detected; skipping inpaint.", flush=True)
        if out_dir != in_dir:
            for fpath in frames:
                dst = out_dir / fpath.name
                if not dst.exists():
                    dst.write_bytes(fpath.read_bytes())
        return 0

    # Temporal smoothing:
    # 1) Lock persistent static watermarks/corner text (>= 35% of frames) across all frames
    # 2) Only promote sensitive corner_det boxes if persistent (>= 35% frames, or single-frame clip)
    h, w = frame_shape[:2]
    freq_acc = np.zeros((h, w), dtype=np.float32)
    corner_acc = np.zeros((h, w), dtype=np.float32)
    for m, cm in zip(raw_masks, corner_masks):
        freq_acc += (m > 127).astype(np.float32)
        corner_acc += (cm > 127).astype(np.float32)
    min_ratio = 0.35 if len(raw_masks) > 2 else 0.50
    static_mask = ((freq_acc / max(1, len(raw_masks))) >= min_ratio).astype(np.uint8) * 255
    static_corner_mask = ((corner_acc / max(1, len(corner_masks))) >= min_ratio).astype(np.uint8) * 255
    static_mask = cv2.bitwise_or(static_mask, static_corner_mask)

    smooth_masks: List[np.ndarray] = []
    n_masks = len(raw_masks)
    for i in range(n_masks):
        m = raw_masks[i].copy()
        if static_mask.max() > 0:
            m = cv2.bitwise_or(m, static_mask)
        # Bridge 1-frame subtitle detection dropout cleanly
        if i > 0 and i + 1 < n_masks:
            inter = cv2.bitwise_and(raw_masks[i - 1], raw_masks[i + 1])
            m = cv2.bitwise_or(m, inter)
        smooth_masks.append(m)

    text_frames = sum(1 for m in smooth_masks if m.max() > 0)
    if text_frames == 0:
        print("[PROGRESS] 100 | Captions clean | No persistent captions or watermarks found; skipping inpaint.", flush=True)
        if out_dir != in_dir:
            for fpath in frames:
                dst = out_dir / fpath.name
                if not dst.exists():
                    dst.write_bytes(fpath.read_bytes())
        return 0
    print(
        f"[PROGRESS] 42 | Removing text overlays | Inpainting {text_frames}/{total} frame(s) on {device.type.upper()}...",
        flush=True,
    )

    lama = torch.jit.load(args.lama_model, map_location=device)
    lama.eval()

    for idx, fpath in enumerate(frames):
        mask = smooth_masks[idx]
        dst = out_dir / fpath.name
        if mask.max() == 0:
            if out_dir != in_dir:
                dst.write_bytes(fpath.read_bytes())
        else:
            bgr = cv2.imread(str(fpath), cv2.IMREAD_COLOR)
            if bgr is not None:
                cleaned = inpaint_frame_lama(lama, device, bgr, mask)
                cv2.imwrite(str(dst), cleaned, [cv2.IMWRITE_PNG_COMPRESSION, 1])

        if idx == 0 or (idx + 1) % 4 == 0 or idx + 1 == total:
            pct = 42 + int(((idx + 1) / total) * 58)
            print(f"[PROGRESS] {pct} | Removing text overlays | Cleaned {idx + 1}/{total} frames", flush=True)

    if device.type == "cuda":
        torch.cuda.empty_cache()

    return 0


if __name__ == "__main__":
    sys.exit(main())
