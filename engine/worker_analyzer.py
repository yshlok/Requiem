#!/usr/bin/env python3
"""
Requiem TikTok Analyzer Worker

Fast, TikTok-dedicated extractor for live post telemetry, FYP / shadowban flags,
MP4 atom watermarks (ShoreUploader tags), HDR / stream telemetry, and
multi-connection cached H.264/AAC preview preparation.

Modes:
  - analyze:     Fast telemetry + ffprobe + MP4 signature scan
  - stats-only:  Ultra-fast live counters & shadowban refresh
  - cache-only:  Parallel Range CDN download + WebView-safe preview normalization
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional, Tuple
import urllib.parse
import urllib.request

NO_WINDOWS_FLAGS = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
UA_BROWSER = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
)


def emit_progress(percent: float, stage: str, message: str = "") -> None:
    print(f"[PROGRESS] {percent:.1f}|{stage}|{message}", flush=True)


def run_capture(cmd: List[str], timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=NO_WINDOWS_FLAGS,
    )


def validate_tiktok_url(url: str) -> str:
    trimmed = url.strip()
    if not trimmed or trimmed.startswith("-") or len(trimmed) > 2048:
        raise ValueError("Invalid TikTok URL.")
    parsed = urllib.parse.urlparse(trimmed)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not host:
        raise ValueError("Invalid URL scheme (only http/https supported).")
    if not (host == "tiktok.com" or host.endswith(".tiktok.com")):
        raise ValueError("Analyzer supports TikTok video links only.")
    return trimmed


def safe_int(val: Any) -> Optional[int]:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = int(float(val))
        return n if n >= 0 else None
    except (ValueError, TypeError):
        return None


def safe_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = float(val)
        return n if n >= 0 else None
    except (ValueError, TypeError):
        return None


def parse_fps(rate_str: Optional[str]) -> float:
    if not rate_str:
        return 0.0
    if "/" in rate_str:
        try:
            a, b = rate_str.split("/", 1)
            na, nb = float(a), float(b)
            if nb > 0 and na > 0:
                fps = na / nb
                return round(fps, 2) if fps < 1000 else 0.0
        except ValueError:
            return 0.0
    try:
        v = float(rate_str)
        return round(v, 2) if 0 < v < 1000 else 0.0
    except ValueError:
        return 0.0


def _fetch_range_bytes(video_url: str, rng: str) -> bytes:
    try:
        req = urllib.request.Request(
            video_url,
            headers={
                "User-Agent": UA_BROWSER,
                "Referer": "https://www.tiktok.com/",
                "Range": rng,
            },
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.read(524288)
    except Exception:
        return b""


def inspect_mp4_shore_signature(video_url: str, local_file: Optional[str] = None) -> List[str]:
    """Scan start & end 512KB of a TikTok MP4 in parallel for ShoreUploader / ©ART / ©cmt watermarks."""
    chunks: List[bytes] = []
    if local_file and os.path.isfile(local_file):
        sz = os.path.getsize(local_file)
        with open(local_file, "rb") as fh:
            chunks.append(fh.read(min(sz, 524288)))
            if sz > 524288:
                fh.seek(max(0, sz - 524288))
                chunks.append(fh.read(524288))
    elif video_url and video_url.startswith("https://"):
        with ThreadPoolExecutor(max_workers=2) as pool:
            chunks = list(pool.map(lambda r: _fetch_range_bytes(video_url, r), ("bytes=0-524287", "bytes=-524288")))

    tags: List[str] = []
    for buf in chunks:
        n = len(buf)
        for i in range(4, max(4, n - 16)):
            if buf[i] not in (169, 97):
                continue
            atom_name = buf[i + 1 : i + 4].decode("latin1", errors="ignore")
            if buf[i] == 97 and atom_name != "ART":
                continue
            if buf[i] == 169 and atom_name not in ("cmt", "ART", "art"):
                continue
            box_sz = struct.unpack_from(">I", buf, i - 4)[0]
            end = (i - 4) + box_sz
            if end > n or end < i + 9:
                continue
            boxed = buf[i + 8 : i + 12] == b"data"
            data_len = struct.unpack_from(">I", buf, i + 4)[0] if boxed else struct.unpack_from(">H", buf, i + 4)[0]
            start_off = i + (20 if boxed else 8)
            end_off = (i + 4 + data_len) if boxed else (start_off + data_len)
            if end_off <= start_off or end_off > end or data_len > 4096:
                continue
            raw_txt = buf[start_off:end_off].decode("utf-8", errors="ignore").rstrip("\x00").strip()
            if not raw_txt:
                continue
            if re.match(r"^patched\s+by\s+shore\s*uploader", raw_txt, re.I):
                val = "Shore Patched"
            else:
                val = raw_txt[:60]
            if val not in tags:
                tags.append(val)
    return tags[:4]


def probe_stream_with_ffprobe(ffprobe_bin: str, target: str) -> Dict[str, Any]:
    try:
        cmd = [ffprobe_bin, "-v", "error"]
        if target.startswith("http"):
            cmd.extend([
                "-user_agent", UA_BROWSER,
                "-headers", "Referer: https://www.tiktok.com/\r\n",
                "-rw_timeout", "7000000",
                "-analyzeduration", "1000000",
                "-probesize", "1048576",
            ])
        cmd.extend([
            "-show_entries",
            "format=size,bit_rate,duration:stream=codec_type,codec_name,profile,width,height,r_frame_rate,avg_frame_rate,bit_rate,color_transfer,color_primaries,pix_fmt",
            "-of",
            "json",
            target,
        ])
        res = run_capture(cmd, timeout=10)
        if res.returncode != 0 or not res.stdout.strip():
            return {}
        data = json.loads(res.stdout)
        streams = data.get("streams") or []
        v = next((s for s in streams if s.get("codec_type") == "video"), None)
        fmt = data.get("format") or {}
        if not v:
            return {}
        fps = parse_fps(v.get("avg_frame_rate")) or parse_fps(v.get("r_frame_rate"))
        trc = str(v.get("color_transfer") or "")
        prim = str(v.get("color_primaries") or "")
        hdr_label = "SDR · BT.709"
        if trc == "smpte2084":
            hdr_label = "HDR10 · PQ"
        elif trc == "arib-std-b67":
            hdr_label = "HDR · HLG"
        elif prim and prim != "bt709":
            hdr_label = f"HDR · {prim.upper()}"
        return {
            "width": safe_int(v.get("width")),
            "height": safe_int(v.get("height")),
            "fps": fps,
            "codec": str(v.get("codec_name") or "").lower(),
            "profile": str(v.get("profile") or ""),
            "bitrateBps": safe_int(v.get("bit_rate")) or safe_int(fmt.get("bit_rate")),
            "bytes": safe_int(fmt.get("size")),
            "duration": safe_float(fmt.get("duration")),
            "hdrSignal": hdr_label,
        }
    except Exception:
        return {}


def fetch_tikwm(url: str, hd: bool = True) -> Optional[Dict[str, Any]]:
    hd_flag = "1" if hd else "0"
    api_url = f"https://www.tikwm.com/api/?url={urllib.parse.quote(url, safe='')}&hd={hd_flag}"
    for attempt in range(2):
        try:
            req = urllib.request.Request(
                api_url,
                headers={"User-Agent": UA_BROWSER, "Accept": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=8) as resp:
                payload = json.loads(resp.read().decode("utf-8", errors="replace"))
            if int(payload.get("code", -1)) == 0 and isinstance(payload.get("data"), dict):
                return payload["data"]
        except Exception:
            if attempt == 0:
                time.sleep(0.4)
    return None


def fetch_tiktok_direct_item(url: str) -> Tuple[Optional[Dict[str, Any]], Optional[int]]:
    """Fast 0.7s optional direct HTML rehydration check (never delays when ISP blocks tiktok.com)."""
    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": UA_BROWSER,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
        with urllib.request.urlopen(req, timeout=0.7) as resp:
            html = resp.read().decode("utf-8", errors="replace")
        m = re.search(
            r"<script[^>]*id=['\"]__UNIVERSAL_DATA_FOR_REHYDRATION__['\"][^>]*>(.*?)</script>",
            html,
            re.S,
        )
        if not m:
            return None, None
        ud = json.loads(m.group(1))
        vd = (ud.get("__DEFAULT_SCOPE__") or {}).get("webapp.video-detail") or {}
        status_code = safe_int(vd.get("statusCode"))
        item = (vd.get("itemInfo") or {}).get("itemStruct")
        return item if isinstance(item, dict) else None, status_code
    except Exception:
        return None, None


def extract_tiktok_report(
    url: str,
    ffprobe_bin: str,
    stats_only: bool = False,
    cached_video_path: Optional[str] = None,
) -> Dict[str, Any]:
    with ThreadPoolExecutor(max_workers=2) as pool:
        tw_fut = pool.submit(fetch_tikwm, url, not stats_only)
        direct_fut = pool.submit(fetch_tiktok_direct_item, url) if not stats_only else None
        tw = tw_fut.result()
        direct_item, direct_status = direct_fut.result() if direct_fut else (None, None)

    if not tw and not direct_item:
        raise RuntimeError(
            "Could not retrieve TikTok post metadata. Ensure the link is public or check your connection."
        )

    tw = tw or {}
    di = direct_item or {}
    di_video = di.get("video") if isinstance(di.get("video"), dict) else {}
    di_stats = {**(di.get("stats") or {}), **(di.get("statsV2") or {})}
    di_author = di.get("author") if isinstance(di.get("author"), dict) else {}
    tw_author = tw.get("author") if isinstance(tw.get("author"), dict) else {}

    vid = str(di.get("id") or tw.get("id") or "")
    region = str(di.get("locationCreated") or tw.get("region") or "").strip().upper()
    if len(region) != 2 or not region.isalpha():
        region = ""

    views = safe_int(di_stats.get("playCount"))
    if views is None:
        views = safe_int(tw.get("play_count"))
    likes = safe_int(di_stats.get("diggCount"))
    if likes is None:
        likes = safe_int(tw.get("digg_count"))
    comments = safe_int(di_stats.get("commentCount"))
    if comments is None:
        comments = safe_int(tw.get("comment_count"))
    shares = safe_int(di_stats.get("shareCount"))
    if shares is None:
        shares = safe_int(tw.get("share_count"))
    favorites = safe_int(di_stats.get("collectCount"))
    if favorites is None:
        favorites = safe_int(tw.get("collect_count"))
    downloads = safe_int(tw.get("download_count"))

    # Shadowban & FYP recommendation evaluation across TikWM + Direct Rehydration signals
    shadow_reasons: List[str] = []
    is_nff_or_nr = tw.get("is_nff_or_nr")
    if is_nff_or_nr is True:
        shadow_reasons.append("Flagged Not-For-Feed / Not Recommendable (is_nff_or_nr)")
    if di.get("privateItem") is True or di.get("secret") is True:
        shadow_reasons.append("Private or secret post flag")
    if di.get("forFriend") is True:
        shadow_reasons.append("Friends-only distribution restriction")
    if di.get("itemMute") is True:
        shadow_reasons.append("Audio muted by moderation")
    if di.get("isReviewing") is True:
        shadow_reasons.append("Currently under moderation review")
    if direct_status is not None and direct_status != 0:
        shadow_reasons.append(f"TikTok statusCode={direct_status}")

    if shadow_reasons:
        shadow_status = "flagged"
        shadow_label = "Yes (Restricted)"
        shadow_detail = " · ".join(shadow_reasons)
    else:
        shadow_status = "clear"
        shadow_label = "No"
        shadow_detail = ""

    vq_score = safe_float(di_video.get("VQScore") or tw.get("vq_score"))
    hd_url = tw.get("hdplay") if isinstance(tw.get("hdplay"), str) else ""
    play_url = tw.get("play") if isinstance(tw.get("play"), str) else ""
    wm_url = tw.get("wmplay") if isinstance(tw.get("wmplay"), str) else ""
    best_url = hd_url or play_url or wm_url

    streams: List[Dict[str, Any]] = []
    width = safe_int(di_video.get("width"))
    height = safe_int(di_video.get("height"))
    fps = safe_float(di_video.get("fps") or di_video.get("FPS")) or 0.0
    codec = str(di_video.get("codecType") or di_video.get("format") or "")
    bitrate_bps = safe_int(di_video.get("bitrate")) or 0
    size_bytes = safe_int(tw.get("hd_size") or tw.get("size")) or 0
    duration = safe_float(tw.get("duration") or di_video.get("duration")) or 0.0
    hdr_signal = "SDR · BT.709"
    mp4_tags: List[str] = []

    if not stats_only:
        probe_target = best_url or cached_video_path or ""
        if probe_target:
            with ThreadPoolExecutor(max_workers=2) as p2:
                f_probe = p2.submit(probe_stream_with_ffprobe, ffprobe_bin, probe_target)
                f_sig = p2.submit(inspect_mp4_shore_signature, best_url, cached_video_path)
                pinfo = f_probe.result()
                mp4_tags = f_sig.result()
            if pinfo:
                width = pinfo.get("width") or width
                height = pinfo.get("height") or height
                fps = pinfo.get("fps") or fps
                codec = pinfo.get("codec") or codec
                bitrate_bps = pinfo.get("bitrateBps") or bitrate_bps
                size_bytes = pinfo.get("bytes") or size_bytes
                duration = pinfo.get("duration") or duration
                hdr_signal = pinfo.get("hdrSignal") or hdr_signal

        for b in (di_video.get("bitrateInfo") or [])[:12]:
            pa = b.get("PlayAddr") or {}
            bw = safe_int(pa.get("Width") or b.get("width"))
            bh = safe_int(pa.get("Height") or b.get("height"))
            bbps = safe_int(b.get("Bitrate")) or 0
            bsz = safe_int(pa.get("DataSize")) or 0
            bfps = safe_float(b.get("BitrateFPS")) or fps
            bcodec = str(b.get("CodecType") or codec or "h264")
            burls = pa.get("UrlList") or []
            if bw and bh:
                streams.append({
                    "label": str(b.get("GearName") or "stream"),
                    "width": bw,
                    "height": bh,
                    "fps": bfps,
                    "bitrateBps": bbps,
                    "codec": bcodec,
                    "bytes": bsz,
                    "url": burls[0] if burls else "",
                })

        if hd_url:
            streams.insert(0, {
                "label": "hdplay (Original HD)",
                "width": width or 0,
                "height": height or 0,
                "fps": fps or 0.0,
                "bitrateBps": bitrate_bps or (int((size_bytes * 8) / duration) if duration > 0 and size_bytes > 0 else 0),
                "codec": codec or "h264",
                "bytes": safe_int(tw.get("hd_size")) or size_bytes,
                "url": hd_url,
            })
        if play_url and play_url != hd_url:
            streams.append({
                "label": "play_addr (Standard)",
                "width": width or 0,
                "height": height or 0,
                "fps": fps or 0.0,
                "bitrateBps": 0,
                "codec": "h264",
                "bytes": safe_int(tw.get("size")) or 0,
                "url": play_url,
            })

    author_handle = str(di_author.get("uniqueId") or tw_author.get("unique_id") or "")
    author_name = str(di_author.get("nickname") or tw_author.get("nickname") or author_handle)
    author_avatar = str(di_author.get("avatarThumb") or tw_author.get("avatar") or "")

    source_label = "Shore Patched" if "Shore Patched" in mp4_tags else ("Direct + TikWM" if di else "TikWM / CDN")
    if mp4_tags and "Shore Patched" not in mp4_tags:
        source_label = mp4_tags[0]

    tw_music = tw.get("music_info") if isinstance(tw.get("music_info"), dict) else {}
    di_music = di.get("music") if isinstance(di.get("music"), dict) else {}
    m_title = str(tw_music.get("title") or di_music.get("title") or "").strip()
    m_author = str(tw_music.get("author") or di_music.get("authorName") or "").strip()
    if m_title and m_author and m_author.lower() not in m_title.lower():
        music_label = f"{m_title} · {m_author}"
    else:
        music_label = m_title or m_author

    return {
        "platform": "tiktok",
        "url": url,
        "id": vid,
        "title": str(di.get("desc") or tw.get("title") or f"TikTok {vid}").strip(),
        "authorHandle": author_handle,
        "authorName": author_name,
        "authorAvatar": author_avatar,
        "authorFollowers": safe_int((di.get("authorStats") or {}).get("followerCount")),
        "region": region,
        "createdTime": safe_int(di.get("createTime") or tw.get("create_time")),
        "duration": duration,
        "sourceLabel": source_label,
        "shoreTags": mp4_tags,
        "statistics": {
            "views": views,
            "likes": likes,
            "comments": comments,
            "favorites": favorites,
            "shares": shares,
            "downloads": downloads,
        },
        "shadowban": {
            "status": shadow_status,
            "label": shadow_label,
            "detail": shadow_detail,
        },
        "quality": {
            "width": width,
            "height": height,
            "fps": fps,
            "codec": codec or "h264",
            "bitrateBps": bitrate_bps or (int((size_bytes * 8) / duration) if duration > 0 and size_bytes > 0 else 0),
            "bytes": size_bytes,
            "hdrSignal": hdr_signal,
            "vqScore": vq_score,
        },
        "musicTitle": music_label,
        "thumbnail": str(tw.get("origin_cover") or tw.get("cover") or ""),
        "bestDownloadUrl": best_url,
        "previewUrl": play_url or best_url,
        "wmUrl": wm_url,
        "streams": streams[:8],
    }


def probe_local_video_codecs(ffprobe_bin: str, file_path: Path) -> Tuple[str, str]:
    try:
        res = run_capture(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name",
                "-of",
                "json",
                str(file_path),
            ],
            timeout=8,
        )
        if res.returncode != 0 or not res.stdout.strip():
            return "", ""
        streams = json.loads(res.stdout).get("streams") or []
        vcodec = next((str(s.get("codec_name") or "").lower() for s in streams if s.get("codec_type") == "video"), "")
        acodec = next((str(s.get("codec_name") or "").lower() for s in streams if s.get("codec_type") == "audio"), "")
        return vcodec, acodec
    except Exception:
        return "", ""


def download_cdn_stream_fast(stream_url: str, raw_tmp: Path, max_bytes: int) -> bool:
    hdrs = {"User-Agent": UA_BROWSER, "Referer": "https://www.tiktok.com/"}
    head_len = 0
    accept_ranges = False
    try:
        head_req = urllib.request.Request(stream_url, method="HEAD", headers=hdrs)
        with urllib.request.urlopen(head_req, timeout=8) as hr:
            head_len = int(hr.headers.get("Content-Length") or 0)
            accept_ranges = "bytes" in (hr.headers.get("Accept-Ranges") or "").lower()
    except Exception:
        head_len = 0
        accept_ranges = False

    if head_len > max_bytes:
        return False

    # Parallel 8-thread Range download in 4MB chunks for large/unthrottled CDN videos
    if accept_ranges and head_len > 2 * 1024 * 1024:
        raw_tmp.unlink(missing_ok=True)
        try:
            with open(raw_tmp, "wb") as fh:
                fh.truncate(head_len)
            chunk_sz = 4 * 1024 * 1024
            ranges = [
                (off, min(head_len - 1, off + chunk_sz - 1))
                for off in range(0, head_len, chunk_sz)
            ]

            def fetch_part(pair: Tuple[int, int]) -> bool:
                s, e = pair
                expected = (e - s) + 1
                for attempt in range(2):
                    try:
                        req = urllib.request.Request(
                            stream_url,
                            headers={**hdrs, "Range": f"bytes={s}-{e}"},
                        )
                        with urllib.request.urlopen(req, timeout=25) as resp:
                            buf = resp.read()
                        if len(buf) != expected:
                            raise RuntimeError("incomplete chunk")
                        with open(raw_tmp, "r+b") as out_f:
                            out_f.seek(s)
                            out_f.write(buf)
                        return True
                    except Exception:
                        if attempt == 0:
                            time.sleep(0.2)
                return False

            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(fetch_part, ranges))
            if all(results) and raw_tmp.is_file() and raw_tmp.stat().st_size == head_len:
                return True
        except Exception:
            pass
        raw_tmp.unlink(missing_ok=True)

    # Single-connection streaming fallback
    try:
        req = urllib.request.Request(stream_url, headers=hdrs)
        downloaded = 0
        with urllib.request.urlopen(req, timeout=75) as resp, open(raw_tmp, "wb") as out_f:
            while True:
                chunk = resp.read(262144)
                if not chunk:
                    break
                downloaded += len(chunk)
                if downloaded > max_bytes:
                    raise RuntimeError("Preview stream exceeds size guard")
                out_f.write(chunk)
        return raw_tmp.is_file() and raw_tmp.stat().st_size > 10_000
    except Exception:
        raw_tmp.unlink(missing_ok=True)
        return False


def normalize_preview_mp4(
    ffmpeg_bin: str,
    ffprobe_bin: str,
    src_file: Path,
    dest_file: Path,
    codec_hint: str = "",
) -> bool:
    vcodec, acodec = probe_local_video_codecs(ffprobe_bin, src_file)
    vcodec = vcodec or codec_hint.lower()
    if not vcodec:
        return False
    need_transcode = any(c in vcodec for c in ("hevc", "h265", "hev1", "hvc1", "bytevc1", "vp9", "vp09", "av1", "av01"))
    tmp_out = dest_file.with_suffix(".norm.mp4")
    tmp_out.unlink(missing_ok=True)

    if not need_transcode:
        audio_args = ["-c:a", "copy"] if acodec == "aac" else ["-c:a", "aac", "-b:a", "128k"]
        if not acodec:
            audio_args = ["-an"]
        fast_copy = run_capture(
            [ffmpeg_bin, "-y", "-v", "error", "-i", str(src_file), "-c:v", "copy", *audio_args, "-movflags", "+faststart", str(tmp_out)],
            timeout=25,
        )
        if fast_copy.returncode == 0 and tmp_out.is_file() and tmp_out.stat().st_size > 10_000:
            os.replace(tmp_out, dest_file)
            return True
        tmp_out.unlink(missing_ok=True)

    # Transcode HEVC/ByteVC1/VP9/AV1 into H.264/AAC MP4 for WebView2 playback
    for v_enc in (
        ["-c:v", "h264_nvenc", "-preset", "p1", "-rc", "vbr", "-cq", "23"],
        ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "22"],
    ):
        cmd = [
            ffmpeg_bin, "-y", "-v", "error", "-i", str(src_file),
            "-vf", "scale=w='min(iw,1080)':h=-2:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p",
            *v_enc, "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(tmp_out),
        ]
        res = run_capture(cmd, timeout=60)
        if res.returncode == 0 and tmp_out.is_file() and tmp_out.stat().st_size > 10_000:
            os.replace(tmp_out, dest_file)
            return True
        tmp_out.unlink(missing_ok=True)
    return False


def cache_playable_preview(
    url: str,
    report: Dict[str, Any],
    cache_dir: Path,
    ffmpeg_bin: str,
    ffprobe_bin: str,
) -> str:
    """Downloads a fast playable H.264/AAC MP4 preview into cache_dir for instant playback."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha1(url.encode("utf-8")).hexdigest()[:16]
    dest = cache_dir / f"preview_{h}.mp4"
    if dest.is_file() and dest.stat().st_size > 10_000:
        return str(dest)

    for old in cache_dir.glob("preview_*.mp4"):
        if old != dest:
            old.unlink(missing_ok=True)

    max_preview_bytes = 250 * 1024 * 1024
    raw_candidates = [
        str(report.get("bestDownloadUrl") or ""),
        str(report.get("previewUrl") or ""),
        str(report.get("wmUrl") or ""),
    ]
    candidates: List[str] = []
    for c in raw_candidates:
        if c.startswith("https://") and c not in candidates:
            candidates.append(c)

    codec_hint = str((report.get("quality") or {}).get("codec") or "")
    for idx, stream_url in enumerate(candidates):
        raw_tmp = cache_dir / f"preview_{h}_{idx}.raw.mp4"
        raw_tmp.unlink(missing_ok=True)
        if download_cdn_stream_fast(stream_url, raw_tmp, max_preview_bytes):
            if normalize_preview_mp4(ffmpeg_bin, ffprobe_bin, raw_tmp, dest, codec_hint=codec_hint):
                raw_tmp.unlink(missing_ok=True)
                return str(dest)
        raw_tmp.unlink(missing_ok=True)

    return ""


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Requiem TikTok Analyzer Worker")
    p.add_argument("--url", required=True)
    p.add_argument("--stats-only", action="store_true")
    p.add_argument("--cache-only", action="store_true")
    p.add_argument("--preview-url", default="")
    p.add_argument("--best-url", default="")
    p.add_argument("--wm-url", default="")
    p.add_argument("--codec", default="")
    p.add_argument("--cache-dir", default="")
    p.add_argument("--cached-video", default="")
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
    try:
        url = validate_tiktok_url(args.url)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    try:
        if args.cache_only:
            stub_report = {
                "previewUrl": args.preview_url,
                "bestDownloadUrl": args.best_url,
                "wmUrl": args.wm_url,
                "quality": {"codec": args.codec},
            }
            cached_path = cache_playable_preview(
                url=url,
                report=stub_report,
                cache_dir=Path(args.cache_dir),
                ffmpeg_bin=args.ffmpeg_bin,
                ffprobe_bin=args.ffprobe_bin,
            )
            tags = inspect_mp4_shore_signature("", cached_path) if cached_path else []
            cached_dur = 0.0
            if cached_path and args.ffprobe_bin:
                pinfo = probe_stream_with_ffprobe(args.ffprobe_bin, cached_path)
                cached_dur = float(pinfo.get("duration") or 0.0)
            print(
                "[RESULT]"
                + json.dumps(
                    {"cachedVideoPath": cached_path, "shoreTags": tags, "duration": cached_dur},
                    ensure_ascii=False,
                ),
                flush=True,
            )
            return 0

        if not args.stats_only:
            emit_progress(15, "Fetching post telemetry", "Inspecting TikTok telemetry & FYP signals...")
        report = extract_tiktok_report(
            url=url,
            ffprobe_bin=args.ffprobe_bin,
            stats_only=args.stats_only,
            cached_video_path=args.cached_video or None,
        )

        cached_path = args.cached_video or ""
        if not args.stats_only and args.cache_dir:
            emit_progress(65, "Caching video preview", "Downloading playable preview stream locally...")
            cached_path = cache_playable_preview(
                url=url,
                report=report,
                cache_dir=Path(args.cache_dir),
                ffmpeg_bin=args.ffmpeg_bin,
                ffprobe_bin=args.ffprobe_bin,
            )
            if cached_path and not report.get("shoreTags"):
                tags = inspect_mp4_shore_signature("", cached_path)
                if tags:
                    report["shoreTags"] = tags
                    report["sourceLabel"] = tags[0]

        report["cachedVideoPath"] = cached_path
        report["fetchedAt"] = int(time.time())
        print("[RESULT]" + json.dumps(report, ensure_ascii=False), flush=True)
        return 0
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
