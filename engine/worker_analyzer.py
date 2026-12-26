#!/usr/bin/env python3
"""
Requiem Analyzer Worker

Extracts rich post statistics, metadata, shadowban/FYP signals, MP4 atom
signatures (Shore/encoder tags), HDR color telemetry, and stream quality
tables for TikTok, YouTube, Instagram, X, Reddit, etc.

Modes:
  - analyze:     Full inspection + optional local video cache download
  - stats-only:  Lightweight stats & shadowban refresh (no video download/ffprobe)
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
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
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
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


def detect_platform(url: str) -> str:
    u = url.lower()
    if any(h in u for h in ("tiktok.com", "vt.tiktok.", "vm.tiktok.")):
        return "tiktok"
    if any(h in u for h in ("youtube.com", "youtu.be")):
        return "youtube"
    if "instagram.com" in u:
        return "instagram"
    if any(h in u for h in ("x.com", "twitter.com")):
        return "twitter"
    if any(h in u for h in ("reddit.com", "redd.it")):
        return "reddit"
    if "twitch.tv" in u:
        return "twitch"
    return "universal"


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


def inspect_mp4_shore_signature(video_url: str, local_file: Optional[str] = None) -> List[str]:
    """Scan start & end 512KB of an MP4 for ShoreUploader / custom ©ART / ©cmt watermarks."""
    chunks: List[bytes] = []
    if local_file and os.path.isfile(local_file):
        sz = os.path.getsize(local_file)
        with open(local_file, "rb") as fh:
            chunks.append(fh.read(min(sz, 524288)))
            if sz > 524288:
                fh.seek(max(0, sz - 524288))
                chunks.append(fh.read(524288))
    elif video_url and video_url.startswith("https://"):
        for rng in ("bytes=0-524287", "bytes=-524288"):
            try:
                req = urllib.request.Request(
                    video_url,
                    headers={"User-Agent": UA_BROWSER, "Range": rng},
                )
                with urllib.request.urlopen(req, timeout=6) as resp:
                    chunks.append(resp.read(524288))
            except Exception:
                pass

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
            elif re.match(r"^patched\s+by\s+", raw_txt, re.I):
                val = raw_txt[:60]
            else:
                val = raw_txt[:60]
            if val not in tags:
                tags.append(val)
    return tags[:4]


def platform_referer(url: str) -> str:
    p = detect_platform(url)
    if p == "instagram":
        return "https://www.instagram.com/"
    if p == "tiktok":
        return "https://www.tiktok.com/"
    if p == "twitter":
        return "https://x.com/"
    if p == "youtube":
        return "https://www.youtube.com/"
    return ""


def probe_stream_with_ffprobe(ffprobe_bin: str, target: str, referer: str = "") -> Dict[str, Any]:
    try:
        cmd = [ffprobe_bin, "-v", "error"]
        if target.startswith("http"):
            cmd.extend(["-user_agent", UA_BROWSER, "-rw_timeout", "10000000"])
            if referer:
                cmd.extend(["-headers", f"Referer: {referer}\r\n"])
        cmd.extend([
            "-show_entries",
            "format=size,bit_rate,duration:stream=codec_type,codec_name,profile,width,height,r_frame_rate,avg_frame_rate,bit_rate,color_transfer,color_primaries,pix_fmt",
            "-of",
            "json",
            target,
        ])
        res = run_capture(cmd, timeout=15)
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


def fetch_tikwm(url: str) -> Optional[Dict[str, Any]]:
    api_url = f"https://www.tikwm.com/api/?url={urllib.parse.quote(url, safe='')}&hd=1"
    for attempt in range(2):
        try:
            req = urllib.request.Request(
                api_url,
                headers={"User-Agent": UA_BROWSER, "Accept": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                payload = json.loads(resp.read().decode("utf-8", errors="replace"))
            if int(payload.get("code", -1)) == 0 and isinstance(payload.get("data"), dict):
                return payload["data"]
        except Exception:
            if attempt == 0:
                time.sleep(0.8)
    return None


def fetch_tiktok_direct_item(url: str) -> Tuple[Optional[Dict[str, Any]], Optional[int]]:
    """Fast optional direct HTML rehydration check (gracefully skips if ISP blocks tiktok.com)."""
    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": UA_BROWSER,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
        with urllib.request.urlopen(req, timeout=1.5) as resp:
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
        tw_fut = pool.submit(fetch_tikwm, url)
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

        # Populate structured quality streams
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
        "musicTitle": str((tw.get("music_info") or {}).get("title") or (di.get("music") or {}).get("title") or ""),
        "thumbnail": str(tw.get("origin_cover") or tw.get("cover") or ""),
        "bestDownloadUrl": best_url,
        "previewUrl": play_url or best_url,
        "streams": streams[:8],
    }


def parse_abbreviated_count(raw: str) -> Optional[int]:
    s = raw.strip().replace(",", "").upper()
    m = re.match(r"^([\d.]+)\s*([KMB])?$", s)
    if not m:
        return None
    try:
        val = float(m.group(1))
    except ValueError:
        return None
    mult = {"K": 1_000, "M": 1_000_000, "B": 1_000_000_000}.get(m.group(2) or "", 1)
    n = int(round(val * mult))
    return n if n >= 0 else None


def _unescape_json_str(raw: str) -> str:
    try:
        return str(json.loads(f'"{raw}"'))
    except Exception:
        return raw.replace(r"\/", "/")


def fetch_instagram_post_extras(url: str) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            txt = resp.read().decode("utf-8", "replace")

        pic_m = re.search(r'"profile_pic_url":"((?:[^"\\]|\\.)+)"', txt)
        if pic_m:
            out["authorAvatar"] = _unescape_json_str(pic_m.group(1))

        # Song / original sound extraction from embedded GraphQL clips_metadata
        music_m = re.search(
            r'"music_asset_info":\{[^}]*"title":"((?:[^"\\]|\\.)+)"[^}]*"display_artist":"((?:[^"\\]|\\.)*)"',
            txt,
        )
        if not music_m:
            music_m = re.search(
                r'"music_asset_info":\{[^}]*"display_artist":"((?:[^"\\]|\\.)*)"[^}]*"title":"((?:[^"\\]|\\.)+)"',
                txt,
            )
            if music_m:
                artist = _unescape_json_str(music_m.group(1)).strip()
                track = _unescape_json_str(music_m.group(2)).strip()
                out["musicTitle"] = f"{track} · {artist}" if artist and track else (track or artist)
        else:
            track = _unescape_json_str(music_m.group(1)).strip()
            artist = _unescape_json_str(music_m.group(2)).strip()
            out["musicTitle"] = f"{track} · {artist}" if artist and track else (track or artist)

        if not out.get("musicTitle"):
            orig_m = re.search(r'"original_audio_title":"((?:[^"\\]|\\.)+)"', txt)
            if orig_m:
                out["musicTitle"] = _unescape_json_str(orig_m.group(1)).strip()

        loc_m = re.search(r'"location":\{[^}]*"(?:name|city|short_name)":"((?:[^"\\]|\\.)+)"', txt)
        if loc_m:
            out["region"] = _unescape_json_str(loc_m.group(1)).strip()

        for vkey in ("play_count", "video_view_count", "fb_play_count"):
            vm = re.search(rf'"{vkey}":(\d+)', txt)
            if vm:
                out["views"] = safe_int(vm.group(1))
                break
    except Exception:
        pass
    return out


def fetch_instagram_profile_meta(handle: str) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    clean = handle.strip().lstrip("@")
    if not clean or clean.isdigit():
        return out
    try:
        req = urllib.request.Request(
            f"https://www.instagram.com/{urllib.parse.quote(clean)}/",
            headers={
                "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            txt = resp.read().decode("utf-8", "replace")
        fol_m = re.search(r'([\d.,]+[KMB]?)\s+Followers', txt, re.I)
        if fol_m:
            out["authorFollowers"] = parse_abbreviated_count(fol_m.group(1))
        img_m = re.search(
            r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)["\']',
            txt,
            re.I,
        )
        if img_m:
            out["authorAvatar"] = img_m.group(1).replace("&amp;", "&")
    except Exception:
        pass
    return out


def extract_ytdlp_report(
    url: str,
    platform: str,
    ytdlp_bin: str,
    node_bin: str,
    ffprobe_bin: str = "",
    cookie_browser: str = "",
    stats_only: bool = False,
) -> Dict[str, Any]:
    cmd = [ytdlp_bin, "-J", "--no-playlist", "--no-warnings", "--no-check-certificates"]
    if node_bin and os.path.isfile(node_bin):
        cmd.extend(["--js-runtimes", f"node:{node_bin}"])
    else:
        cmd.extend(["--js-runtimes", "node"])
    if cookie_browser and cookie_browser != "none":
        cmd.extend(["--cookies-from-browser", cookie_browser])
    cmd.extend(["--", url])

    res = run_capture(cmd, timeout=35)
    if res.returncode != 0 or not res.stdout.strip():
        raise RuntimeError(res.stderr.strip().splitlines()[-1] if res.stderr.strip() else "Failed to fetch media info.")

    j = json.loads(res.stdout)
    if j.get("_type") == "playlist" or isinstance(j.get("entries"), list):
        entries = [e for e in (j.get("entries") or []) if isinstance(e, dict)]
        chosen = next(
            (
                e
                for e in entries
                if any(
                    f.get("vcodec") not in (None, "none") or f.get("ext") == "mp4"
                    for f in (e.get("formats") or [])
                )
                or e.get("vcodec") not in (None, "none")
            ),
            entries[0] if entries else None,
        )
        if chosen:
            parent_meta = {k: v for k, v in j.items() if k != "entries" and v is not None}
            j = {**parent_meta, **chosen}

    views = safe_int(j.get("view_count") or j.get("play_count") or j.get("video_view_count"))
    likes = safe_int(j.get("like_count"))
    comments = safe_int(j.get("comment_count"))
    shares = safe_int(j.get("repost_count") or j.get("reshare_count"))

    avail = str(j.get("availability") or "public")
    age_limit = safe_int(j.get("age_limit")) or 0
    shadow_reasons: List[str] = []
    if avail not in ("public", "None", ""):
        shadow_reasons.append(f"Visibility: {avail}")
    if age_limit >= 18:
        shadow_reasons.append(f"Age-restricted ({age_limit}+)")

    if shadow_reasons:
        shadow_status = "flagged"
        shadow_label = "Restricted"
        shadow_detail = " · ".join(shadow_reasons)
    else:
        shadow_status = "clear"
        shadow_label = "No"
        shadow_detail = "Publicly indexed · No age or visibility restrictions"

    formats = j.get("formats") or []
    vid_fmts = [f for f in formats if f.get("vcodec") not in (None, "none") and safe_int(f.get("width"))]
    vid_fmts.sort(
        key=lambda f: (
            min(safe_int(f.get("width")) or 0, safe_int(f.get("height")) or 0),
            safe_float(f.get("fps")) or 0.0,
            safe_float(f.get("vbr") or f.get("tbr")) or 0.0,
        ),
        reverse=True,
    )

    muxed_fmts = [
        f
        for f in formats
        if f.get("ext") == "mp4"
        and str(f.get("url") or "").startswith("https://")
        and (
            (f.get("vcodec") not in (None, "none") and f.get("acodec") not in (None, "none"))
            or (f.get("vcodec") is None and f.get("acodec") is None and str(f.get("format_id") or "") in ("1", "2", "3"))
        )
    ]
    if not vid_fmts and muxed_fmts:
        vid_fmts = muxed_fmts

    best_f = vid_fmts[0] if vid_fmts else {}
    width = safe_int(best_f.get("width") or j.get("width"))
    height = safe_int(best_f.get("height") or j.get("height"))
    fps = safe_float(best_f.get("fps") or j.get("fps")) or 0.0
    vbr_kbps = safe_float(best_f.get("vbr") or best_f.get("tbr") or j.get("vbr") or j.get("tbr")) or 0.0
    bitrate_bps = int(vbr_kbps * 1000)
    size_bytes = safe_int(best_f.get("filesize") or best_f.get("filesize_approx") or j.get("filesize") or j.get("filesize_approx")) or 0
    codec = str(best_f.get("vcodec") or j.get("vcodec") or "")
    dyn_range = str(best_f.get("dynamic_range") or j.get("dynamic_range") or "SDR")
    duration = safe_float(j.get("duration")) or 0.0
    if size_bytes == 0 and bitrate_bps > 0 and duration > 0:
        size_bytes = int((bitrate_bps / 8.0) * duration)

    has_any_video = bool(vid_fmts) or bool(muxed_fmts) or (j.get("vcodec") not in (None, "none"))
    is_image_only = not has_any_video

    # Select fast progressive MP4 preview URL (essential for Instagram/X progressive H.264 streams)
    preview_url = ""
    if muxed_fmts:
        under_1080 = [
            f
            for f in muxed_fmts
            if (min(safe_int(f.get("width")) or 0, safe_int(f.get("height")) or 0) <= 1080)
        ]
        cand_list = under_1080 or muxed_fmts
        cand_list.sort(
            key=lambda f: min(safe_int(f.get("width")) or 0, safe_int(f.get("height")) or 0),
            reverse=True,
        )
        preview_url = str(cand_list[0].get("url") or "")

    raw_title = str(j.get("title") or "").strip()
    raw_desc = str(j.get("description") or "").strip()
    if platform == "instagram":
        author_handle = str(j.get("channel") or j.get("uploader_id") or j.get("uploader") or "")
        author_name = str(j.get("uploader") or j.get("channel") or author_handle)
        if (not raw_title or re.match(r"^(?:video|photo|reel|post)\s+by\s+", raw_title, re.I)) and raw_desc:
            display_title = raw_desc
        else:
            display_title = raw_title or raw_desc or url
    else:
        author_handle = str(j.get("uploader_id") or j.get("channel") or j.get("uploader") or "")
        author_name = str(j.get("channel") or j.get("uploader") or "")
        display_title = raw_title or raw_desc or url

    author_avatar = ""
    author_followers = safe_int(j.get("channel_follower_count"))
    region_val = ""
    music_title = str(j.get("track") or "")

    # Enrich missing duration/FPS/byte size/HDR signal + Instagram creator/music telemetry in parallel
    ig_post_fut = None
    ig_prof_fut = None
    probe_fut = None
    probe_target = str(best_f.get("url") or preview_url or "")
    need_probe = (
        not stats_only
        and not is_image_only
        and bool(ffprobe_bin)
        and (fps <= 0.0 or duration <= 0.0 or size_bytes <= 0)
        and probe_target.startswith("https://")
    )
    with ThreadPoolExecutor(max_workers=3) as pool:
        if need_probe:
            probe_fut = pool.submit(probe_stream_with_ffprobe, ffprobe_bin, probe_target, platform_referer(url))
        if platform == "instagram":
            ig_post_fut = pool.submit(fetch_instagram_post_extras, url)
            if not stats_only:
                ig_prof_fut = pool.submit(fetch_instagram_profile_meta, author_handle)
        if probe_fut:
            pinfo = probe_fut.result()
            if pinfo:
                width = width or pinfo.get("width")
                height = height or pinfo.get("height")
                fps = fps if fps > 0.0 else (pinfo.get("fps") or 0.0)
                if not codec or codec == "none":
                    codec = str(pinfo.get("codec") or "")
                bitrate_bps = bitrate_bps or (pinfo.get("bitrateBps") or 0)
                size_bytes = size_bytes or (pinfo.get("bytes") or 0)
                duration = duration if duration > 0.0 else (pinfo.get("duration") or 0.0)
                if pinfo.get("hdrSignal"):
                    dyn_range = str(pinfo["hdrSignal"])
        if ig_post_fut:
            ig_extra = ig_post_fut.result()
            author_avatar = ig_extra.get("authorAvatar") or author_avatar
            music_title = ig_extra.get("musicTitle") or music_title
            region_val = ig_extra.get("region") or region_val
            if views is None and ig_extra.get("views") is not None:
                views = ig_extra["views"]
        if ig_prof_fut:
            prof_extra = ig_prof_fut.result()
            if author_followers is None and prof_extra.get("authorFollowers") is not None:
                author_followers = prof_extra["authorFollowers"]
            if not author_avatar and prof_extra.get("authorAvatar"):
                author_avatar = prof_extra["authorAvatar"]

    if size_bytes == 0 and bitrate_bps > 0 and duration > 0:
        size_bytes = int((bitrate_bps / 8.0) * duration)

    streams: List[Dict[str, Any]] = []
    if not stats_only:
        seen_keys = set()
        for idx, f in enumerate(vid_fmts[:16]):
            fw = safe_int(f.get("width")) or 0
            fh = safe_int(f.get("height")) or 0
            ffps = safe_float(f.get("fps")) or 0.0
            fc = str(f.get("vcodec") or "").split(".")[0]
            k = (fw, fh, ffps, fc)
            if k in seen_keys:
                continue
            seen_keys.add(k)
            f_kbps = safe_float(f.get("vbr") or f.get("tbr")) or 0.0
            f_bps = int(f_kbps * 1000) or (bitrate_bps if idx == 0 else 0)
            f_bytes = safe_int(f.get("filesize") or f.get("filesize_approx")) or 0
            if idx == 0 and fw == (width or 0) and fh == (height or 0):
                if ffps <= 0.0 and fps > 0.0:
                    ffps = fps
                if f_bytes <= 0 and size_bytes > 0:
                    f_bytes = size_bytes
            if f_bytes <= 0 and f_bps > 0 and duration > 0:
                f_bytes = int((f_bps / 8.0) * duration)
            streams.append({
                "label": str(f.get("format_note") or f.get("format_id") or "stream"),
                "width": fw,
                "height": fh,
                "fps": ffps,
                "bitrateBps": f_bps,
                "codec": fc or (codec.split(".")[0] if idx == 0 else ""),
                "bytes": f_bytes,
                "url": "",
            })

    upload_ts = safe_int(j.get("timestamp"))
    if upload_ts is None and isinstance(j.get("upload_date"), str) and len(j["upload_date"]) == 8:
        try:
            upload_ts = int(time.mktime(time.strptime(j["upload_date"], "%Y%m%d")))
        except Exception:
            upload_ts = None

    return {
        "platform": platform,
        "url": url,
        "id": str(j.get("id") or ""),
        "title": display_title,
        "authorHandle": author_handle,
        "authorName": author_name,
        "authorAvatar": author_avatar,
        "authorFollowers": author_followers,
        "region": region_val,
        "createdTime": upload_ts,
        "duration": duration,
        "sourceLabel": str(j.get("extractor_key") or platform).title(),
        "shoreTags": [],
        "isImageOnly": is_image_only,
        "statistics": {
            "views": views,
            "likes": likes,
            "comments": comments,
            "favorites": None,
            "shares": shares,
            "downloads": None,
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
            "codec": (codec.split(".")[0] if codec and codec != "none" else ("image" if is_image_only else "h264")),
            "bitrateBps": bitrate_bps,
            "bytes": size_bytes,
            "hdrSignal": dyn_range,
            "vqScore": None,
        },
        "musicTitle": music_title,
        "thumbnail": str(j.get("thumbnail") or ""),
        "bestDownloadUrl": "",
        "previewUrl": preview_url,
        "streams": streams[:8],
    }


def probe_local_video_codec(ffprobe_bin: str, file_path: Path) -> str:
    try:
        res = run_capture(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(file_path),
            ],
            timeout=8,
        )
        return res.stdout.strip().lower() if res.returncode == 0 else ""
    except Exception:
        return ""


def normalize_preview_mp4(
    ffmpeg_bin: str,
    ffprobe_bin: str,
    src_file: Path,
    dest_file: Path,
    codec_hint: str = "",
) -> bool:
    actual_codec = probe_local_video_codec(ffprobe_bin, src_file) or codec_hint.lower()
    if not actual_codec:
        return False
    need_transcode = any(c in actual_codec for c in ("hevc", "h265", "hev1", "hvc1", "vp9", "vp09", "av1", "av01"))
    tmp_out = dest_file.with_suffix(".norm.mp4")
    tmp_out.unlink(missing_ok=True)
    if not need_transcode:
        fast_copy = run_capture(
            [ffmpeg_bin, "-y", "-v", "error", "-i", str(src_file), "-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(tmp_out)],
            timeout=25,
        )
        if fast_copy.returncode == 0 and tmp_out.is_file() and tmp_out.stat().st_size > 10_000:
            os.replace(tmp_out, dest_file)
            return True
        tmp_out.unlink(missing_ok=True)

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
        res = run_capture(cmd, timeout=55)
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
    ytdlp_bin: str,
    node_bin: str,
    cookie_browser: str = "",
) -> str:
    """Downloads a fast playable H.264/AAC MP4 preview into cache_dir for instant playback."""
    if report.get("isImageOnly"):
        return ""
    cache_dir.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha1(url.encode("utf-8")).hexdigest()[:16]
    dest = cache_dir / f"preview_{h}.mp4"
    if dest.is_file() and dest.stat().st_size > 10_000:
        return str(dest)

    # Clear older cached previews so only the active link's video stays on disk
    for old in cache_dir.glob("preview_*.mp4"):
        if old != dest:
            old.unlink(missing_ok=True)

    tmp_dest = cache_dir / f"preview_{h}.tmp.mp4"
    tmp_dest.unlink(missing_ok=True)

    max_preview_bytes = 250 * 1024 * 1024
    preview_url = str(report.get("previewUrl") or report.get("bestDownloadUrl") or "")
    best_url = str(report.get("bestDownloadUrl") or "")
    stream_url = preview_url if preview_url.startswith("https://") else best_url
    referer = platform_referer(url)
    if stream_url.startswith("https://"):
        raw_tmp = cache_dir / f"preview_{h}.raw.mp4"
        raw_tmp.unlink(missing_ok=True)
        try:
            hdrs = {"User-Agent": UA_BROWSER}
            if referer:
                hdrs["Referer"] = referer
            req = urllib.request.Request(stream_url, headers=hdrs)
            downloaded = 0
            with urllib.request.urlopen(req, timeout=25) as resp, open(raw_tmp, "wb") as out_f:
                while True:
                    chunk = resp.read(262144)
                    if not chunk:
                        break
                    downloaded += len(chunk)
                    if downloaded > max_preview_bytes:
                        raise RuntimeError("Preview stream exceeds size guard")
                    out_f.write(chunk)
        except Exception:
            raw_tmp.unlink(missing_ok=True)

        if raw_tmp.is_file() and raw_tmp.stat().st_size > 10_000:
            codec_hint = str((report.get("quality") or {}).get("codec") or "")
            if normalize_preview_mp4(ffmpeg_bin, ffprobe_bin, raw_tmp, dest, codec_hint=codec_hint):
                raw_tmp.unlink(missing_ok=True)
                return str(dest)
        raw_tmp.unlink(missing_ok=True)

    # Generic fallback via yt-dlp (supports AVC, Instagram VP9 DASH, progressive streams, etc.)
    cmd = [
        ytdlp_bin,
        "--no-playlist",
        "--no-warnings",
        "--no-check-certificates",
        "-f",
        "bestvideo[height<=1080][vcodec^=avc1]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
        "--merge-output-format",
        "mp4",
        "--ffmpeg-location",
        str(Path(ffmpeg_bin).parent),
        "-o",
        str(tmp_dest),
    ]
    if node_bin and os.path.isfile(node_bin):
        cmd.extend(["--js-runtimes", f"node:{node_bin}"])
    else:
        cmd.extend(["--js-runtimes", "node"])
    if cookie_browser and cookie_browser != "none":
        cmd.extend(["--cookies-from-browser", cookie_browser])
    cmd.extend(["--", url])
    res = run_capture(cmd, timeout=120)
    if res.returncode == 0 and tmp_dest.is_file() and tmp_dest.stat().st_size > 10_000:
        if normalize_preview_mp4(ffmpeg_bin, ffprobe_bin, tmp_dest, dest):
            tmp_dest.unlink(missing_ok=True)
            return str(dest)
        os.replace(tmp_dest, dest)
        return str(dest)
    tmp_dest.unlink(missing_ok=True)
    return ""


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Requiem Analyzer Worker")
    p.add_argument("--url", required=True)
    p.add_argument("--stats-only", action="store_true")
    p.add_argument("--cache-only", action="store_true")
    p.add_argument("--preview-url", default="")
    p.add_argument("--best-url", default="")
    p.add_argument("--codec", default="")
    p.add_argument("--cookie-browser", default="")
    p.add_argument("--cache-dir", default="")
    p.add_argument("--cached-video", default="")
    p.add_argument("--ffmpeg-bin", default="ffmpeg")
    p.add_argument("--ffprobe-bin", default="ffprobe")
    p.add_argument("--ytdlp-bin", default="yt-dlp")
    p.add_argument("--node-bin", default="")
    return p.parse_args()


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    args = parse_args()
    url = args.url.strip()
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or url.startswith("-"):
        print("ERROR: Invalid URL scheme (only http/https supported).", file=sys.stderr)
        return 1
    platform = detect_platform(url)

    try:
        if args.cache_only:
            stub_report = {
                "previewUrl": args.preview_url,
                "bestDownloadUrl": args.best_url,
                "quality": {"codec": args.codec},
            }
            cached_path = cache_playable_preview(
                url=url,
                report=stub_report,
                cache_dir=Path(args.cache_dir),
                ffmpeg_bin=args.ffmpeg_bin,
                ffprobe_bin=args.ffprobe_bin,
                ytdlp_bin=args.ytdlp_bin,
                node_bin=args.node_bin,
                cookie_browser=args.cookie_browser,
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
            emit_progress(15, "Fetching post telemetry", f"Inspecting {platform} metadata & stats...")
        if platform == "tiktok":
            report = extract_tiktok_report(
                url=url,
                ffprobe_bin=args.ffprobe_bin,
                stats_only=args.stats_only,
                cached_video_path=args.cached_video or None,
            )
        else:
            report = extract_ytdlp_report(
                url=url,
                platform=platform,
                ytdlp_bin=args.ytdlp_bin,
                node_bin=args.node_bin,
                ffprobe_bin=args.ffprobe_bin,
                cookie_browser=args.cookie_browser,
                stats_only=args.stats_only,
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
                ytdlp_bin=args.ytdlp_bin,
                node_bin=args.node_bin,
                cookie_browser=args.cookie_browser,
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
