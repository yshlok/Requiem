#!/usr/bin/env python3
"""
Replicate the exact MP4 container and stream transformations observed between
before.mp4 and after.mp4, while:
  - Preserving HDR (HDR10, HDR10+, HLG) and Dolby Vision (DoVi) videos intact
  - Stripping every removable metadata/encoder/watermark field
  - Setting ONLY the artist tag:
        moov/udta/meta/ilst/©ART = "Patched By ShoreUploader"

Video handling (auto-detected via ffprobe):
  - SDR (default): Exact original logic — re-encodes with libx264 -preset faster
    -pix_fmt yuv420p (1-pass ABR, B-frames, ctts/elst), removes encoder-only
    x264 user_data_unregistered SEI NALs, keeps all non-encoder SEIs.
  - Dolby Vision (dvh1/dvhe/dvav/dva1/dav1 or DOVI configuration record):
    Stream-copies video (-c:v copy -strict unofficial) with its exact codec tag
    to preserve dvcC/dvvC/dvwC, RPU (NAL 62), EL (NAL 63), colr, mdcv, clli,
    and profile/level/compatibility metadata intact.
  - HDR (HDR10, HDR10+, HLG — PQ/HLG transfer, BT.2020 primaries, mastering
    display, content light level, or HDR10+ dynamic metadata):
    Stream-copies video (-c:v copy -strict unofficial) by default so 10-bit/12-bit
    depth, color metadata, static HDR boxes/SEIs, and HDR10+ dynamic metadata
    are preserved losslessly. Use --reencode-hdr to re-encode non-DoVi HDR with
    10-bit libx265 (forwarding color tags, master-display, and max-cll).

Audio, container, scrubbing, and tail patch (unchanged for all videos):
  - Strips all source container tags (-map_metadata -1 -fflags +bitexact)
  - Audio re-encoded to AAC-LC (mp4a), 48 kHz stereo, ~128 kbps (-flags:a +bitexact)
  - Faststart layout (ftyp | moov | free (8 B) | mdat | mdat)
  - Removes ©too (Lavf...), any previous ©ART, mvhd/tkhd/mdhd timestamps,
    track hdlr names, and stsd compressorname (avc1/hvc1/dvh1/dvhe/av01/vp09/...)
  - Surgically removes ONLY encoder user_data_unregistered SEI NALs (never
    touches HDR10/HDR10+ SEIs, Dolby Vision RPU/EL, or HEVC non-SEI NALs)
  - Zeroes AAC ID_FIL 'Lavc...' EXT_FILL payloads in-place (PCM-identical)
  - Appends mdat[1] with the last N AAC samples (default 4) prefixed with the
    7-byte AAC ID_PCE declaring 2 side channels (SL+SR; 48 kHz -> a0980800040000),
    updates stsz/stco, and leaves btrt/esds bitrates at their pre-patch value.

Additional modes:
  - --clean-only: Strip all removable metadata/watermarks/encoder-SEI/ID_FIL
    from an existing MP4 and set ©ART = "Patched By ShoreUploader" without
    re-encoding or re-running the tail mdat[1] patch.
  - --remux-only: Skip transcoding; faststart + full strip + ©ART + tail patch.
  - --reencode-hdr: Re-encode non-DoVi HDR using 10-bit libx265 instead of copy.
  - --artist "": Omit ©ART entirely (or pass any custom string).

Robustness fixes (ShoreUploader edition, original logic unchanged):
  - Uses the main video stream, never an embedded cover picture
  - Topaz / mezzanine sources (ProRes, DNxHR, FFV1, CineForm, raw...):
      SDR re-encode bitrate is capped at 100 Mbps instead of copying a
      700-1700 Mbps intra bitrate; HDR in a codec MP4 cannot hold is re-encoded
      with the --reencode-hdr x265 10-bit path instead of failing;
      --remux-only explains why it cannot copy such video instead of crashing
  - --remux-only copies AAC-LC audio; PCM / other audio is encoded to AAC
    (48 kHz stereo, as the other modes) instead of failing
  - HEVC without an MP4 tag (from MKV) is written as hvc1
  - AAC esds found in QuickTime v1/v2 sound entries too
  - Outputs near/over 4 GB switch stco to co64 instead of failing
  - Output is checked at the end ("WARNING: verification failed" if not ok)
  - Clear one-line errors instead of Python tracebacks

Requirements: Python 3.8+, ffmpeg, and ffprobe on PATH.
"""

import argparse
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from fractions import Fraction
from typing import Dict, List, Optional, Tuple

DEFAULT_ARTIST = "Patched By ShoreUploader"

AAC_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000,
    22050, 16000, 12000, 11025, 8000, 7350,
]

# VisualSampleEntry boxes where compressorname sits at payload offset [42:74].
# Child boxes (avcC, hvcC, dvcC, dvvC, dvwC, colr, mdcv, clli, av1C, vpcC, ...)
# start at payload offset 78 and are preserved untouched.
VISUAL_SAMPLE_ENTRIES = {
    b"avc1", b"avc3",
    b"hvc1", b"hev1",
    b"dvh1", b"dvhe",
    b"dvav", b"dva1",
    b"av01", b"vp09",
}
AVC_SAMPLE_ENTRIES = {b"avc1", b"avc3", b"dvav", b"dva1"}
HEVC_SAMPLE_ENTRIES = {b"hvc1", b"hev1", b"dvh1", b"dvhe"}

VALID_MP4_VIDEO_TAGS = {
    "avc1", "avc3", "hvc1", "hev1", "dvh1", "dvhe", "dvav", "dva1", "av01", "dav1", "vp09",
}
DOVI_CODEC_TAGS = {"dvh1", "dvhe", "dvav", "dva1", "dav1"}
# Video codecs an MP4 can carry by stream copy.
MP4_COPY_CODECS = {"h264", "hevc", "av1", "vp9"}
# Intra / mezzanine codecs (Topaz, editors). Their bitrate is far above any
# delivery bitrate, so the SDR re-encode does not copy it.
INTRA_CODECS = {
    "prores", "dnxhd", "ffv1", "rawvideo", "cfhd", "v210", "v410", "r210", "huffyuv",
    "utvideo", "magicyuv", "png", "mjpeg", "jpeg2000", "qtrle", "tiff", "dpx", "exr",
}
MAX_AUTO_KBPS = 100000
CO64_THRESHOLD = int(os.environ.get("PATCH_VIDEO_CO64_THRESHOLD", str(0xFFFFFFFF - 256 * 1024 * 1024)))
HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}
HDR_SIDE_DATA_TYPES = {
    "Mastering display metadata",
    "Content light level metadata",
    "HDR Dynamic Metadata SMPTE2094-40 (HDR10+)",
    "HDR Dynamic Metadata SMPTE2094-40",
}

# x264 user_data_unregistered SEI UUID (16 bytes)
X264_SEI_UUID = bytes.fromhex("dc45e9bde6d948b7962cd820d923eeef")
ENCODER_SEI_PREFIXES = (b"x264 - core", b"x265 (build", b"Lavc", b"Lavf", b"FFmpeg")
AAC_LAVC_FIL_RE = re.compile(rb"^\xde\x02\x00(Lavc[0-9.]*\x00)")


def u32(b: bytes, o: int = 0) -> int:
    return struct.unpack_from(">I", b, o)[0]


def u64(b: bytes, o: int = 0) -> int:
    return struct.unpack_from(">Q", b, o)[0]


def p32(v: int) -> bytes:
    return struct.pack(">I", v)


def p64(v: int) -> bytes:
    return struct.pack(">Q", v)


def unescape_rbsp(data: bytes) -> bytes:
    """Remove H.264/HEVC emulation prevention bytes (00 00 03 -> 00 00)."""
    out = bytearray()
    zeros = 0
    for byte in data:
        if zeros >= 2 and byte == 0x03:
            zeros = 0
            continue
        out.append(byte)
        zeros = zeros + 1 if byte == 0 else 0
    return bytes(out)


def is_encoder_only_sei_nal(nal: bytes, is_hevc: bool) -> Tuple[bool, str]:
    """
    Return (True, preview) ONLY if nal is a dedicated SEI NAL containing
    exclusively encoder user_data_unregistered (payload_type=5) message(s).

    Never matches:
      - HEVC Dolby Vision RPU (NAL 62) or EL (NAL 63)
      - Mastering display colour volume (SEI 137)
      - Content light level (SEI 144)
      - ITU-T T.35 / HDR10+ dynamic metadata (SEI 4)
      - Any SEI NAL that mixes encoder data with another SEI message
    """
    if is_hevc:
        if len(nal) < 3:
            return False, ""
        nal_type = (nal[0] >> 1) & 0x3F
        if nal_type not in (39, 40):  # PREFIX_SEI_NUT / SUFFIX_SEI_NUT
            return False, ""
        rbsp = unescape_rbsp(nal[2:])
    else:
        if len(nal) < 2:
            return False, ""
        nal_type = nal[0] & 0x1F
        if nal_type != 6:  # H.264 SEI
            return False, ""
        rbsp = unescape_rbsp(nal[1:])

    p = 0
    msg_count = 0
    first_preview = ""
    while p < len(rbsp):
        if rbsp[p] == 0x80 and all(b == 0 for b in rbsp[p + 1 :]):
            break
        # Read payloadType
        ptype = 0
        while p < len(rbsp) and rbsp[p] == 0xFF:
            ptype += 255
            p += 1
        if p >= len(rbsp):
            return False, ""
        ptype += rbsp[p]
        p += 1
        # Read payloadSize
        psize = 0
        while p < len(rbsp) and rbsp[p] == 0xFF:
            psize += 255
            p += 1
        if p >= len(rbsp):
            return False, ""
        psize += rbsp[p]
        p += 1
        if p + psize > len(rbsp):
            return False, ""

        if ptype != 5 or psize < 16:
            return False, ""

        uuid = rbsp[p : p + 16]
        body = rbsp[p + 16 : p + psize]
        p += psize

        if uuid != X264_SEI_UUID and not body.startswith(ENCODER_SEI_PREFIXES):
            return False, ""

        msg_count += 1
        if not first_preview:
            first_preview = body.split(b"\x00", 1)[0].decode("latin1", errors="replace")

    if msg_count == 0:
        return False, ""
    return True, first_preview


def build_side_stereo_pce(sample_rate: int = 48000) -> bytes:
    """
    Build the 7-byte AAC-LC ID_PCE declaring 1 side CPE (SL+SR, 2 channels).
    For 48000 Hz (sampling_frequency_index=3), returns:
        bytes.fromhex("a0980800040000")
    """
    if sample_rate not in AAC_SAMPLE_RATES:
        raise ValueError(f"Unsupported AAC sample rate for ID_PCE: {sample_rate}")
    sf_idx = AAC_SAMPLE_RATES.index(sample_rate)

    bits: List[Tuple[int, int]] = [
        (5, 3),       # id_syn_ele = ID_PCE
        (0, 4),       # element_instance_tag = 0
        (1, 2),       # object_type = AAC-LC (1)
        (sf_idx, 4),  # sampling_frequency_index (3 = 48000 Hz)
        (0, 4),       # num_front_channel_elements = 0
        (1, 4),       # num_side_channel_elements = 1
        (0, 4),       # num_back_channel_elements = 0
        (0, 2),       # num_lfe_channel_elements = 0
        (0, 3),       # num_assoc_data_elements = 0
        (0, 4),       # num_valid_cc_elements = 0
        (0, 1),       # mono_mixdown_present = 0
        (0, 1),       # stereo_mixdown_present = 0
        (0, 1),       # matrix_mixdown_idx_present = 0
        (1, 1),       # side_element_is_cpe = 1 (stereo pair: SL+SR)
        (0, 4),       # side_element_tag_select = 0
    ]
    val = 0
    bitlen = 0
    for field_val, width in bits:
        val = (val << width) | field_val
        bitlen += width
    pad = (8 - (bitlen % 8)) % 8
    val <<= pad
    bitlen += pad
    val <<= 8  # comment_field_bytes = 0
    bitlen += 8
    return val.to_bytes(bitlen // 8, "big")


def parse_box_children(data: bytes, start: int = 0, end: Optional[int] = None) -> List[Tuple[bytes, int, int, int]]:
    """Return list of (type, box_start, header_len, box_end) for direct child boxes."""
    if end is None:
        end = len(data)
    out = []
    pos = start
    while pos + 8 <= end:
        sz = u32(data, pos)
        bt = data[pos + 4 : pos + 8]
        hlen = 8
        if sz == 1:
            if pos + 16 > end:
                raise ValueError(f"Truncated 64-bit box header at {pos}")
            sz = u64(data, pos + 8)
            hlen = 16
        elif sz == 0:
            sz = end - pos
        if sz < hlen or pos + sz > end:
            raise ValueError(f"Invalid box size {sz} for {bt!r} at {pos} (limit {end})")
        out.append((bt, pos, hlen, pos + sz))
        pos += sz
    return out


def rebuild_box(btype: bytes, payload: bytes, force_64: bool = False) -> bytes:
    total = 8 + len(payload)
    if force_64 or total > 0xFFFFFFFF:
        return p32(1) + btype + p64(16 + len(payload)) + payload
    return p32(total) + btype + payload


def build_artist_udta(artist: str) -> bytes:
    """Build a minimal moov/udta box containing ONLY ©ART = artist."""
    hdlr_payload = (
        b"\x00\x00\x00\x00"  # version + flags
        + b"\x00\x00\x00\x00"  # pre_defined
        + b"mdir"  # handler_type
        + b"appl" + (b"\x00" * 8)  # reserved
        + b"\x00"  # empty name
    )
    hdlr_box = rebuild_box(b"hdlr", hdlr_payload)
    data_box = rebuild_box(b"data", p32(1) + p32(0) + artist.encode("utf-8"))
    art_box = rebuild_box(b"\xa9ART", data_box)
    ilst_box = rebuild_box(b"ilst", art_box)
    meta_box = rebuild_box(b"meta", b"\x00\x00\x00\x00" + hdlr_box + ilst_box)
    return rebuild_box(b"udta", meta_box)


def read_top_level_boxes(path: str) -> List[Tuple[bytes, int, int, int]]:
    fsize = os.path.getsize(path)
    out = []
    with open(path, "rb") as f:
        pos = 0
        while pos + 8 <= fsize:
            f.seek(pos)
            hdr = f.read(8)
            sz = u32(hdr, 0)
            bt = hdr[4:8]
            hlen = 8
            if sz == 1:
                sz = u64(f.read(8), 0)
                hlen = 16
            elif sz == 0:
                sz = fsize - pos
            if sz < hlen or pos + sz > fsize:
                raise ValueError(f"Invalid top-level box {bt!r} size={sz} at {pos}")
            out.append((bt, pos, hlen, pos + sz))
            pos += sz
    return out


def summarize_old_udta(udta_payload: bytes) -> List[str]:
    """Collect readable descriptions of metadata atoms being removed from udta."""
    removed: List[str] = []
    for bt, s, hlen, e in parse_box_children(udta_payload):
        if bt != b"meta":
            removed.append(f"moov/udta/{bt.decode('latin1')} ({e - s} bytes)")
            continue
        mp = udta_payload[s + hlen : e]
        cstart = 4 if (len(mp) >= 12 and mp[8:12] in (b"hdlr", b"keys", b"ilst", b"free")) else 0
        keys_map: Dict[int, str] = {}
        for mbt, ms, mh, me in parse_box_children(mp, cstart, len(mp)):
            if mbt == b"keys":
                kp = mp[ms + mh : me]
                cnt = u32(kp, 4)
                p = 8
                for i in range(1, cnt + 1):
                    ksz = u32(kp, p)
                    kval = kp[p + 8 : p + ksz].decode("utf-8", errors="replace")
                    keys_map[i] = kval
                    p += ksz
            elif mbt == b"ilst":
                ip = mp[ms + mh : me]
                for ibt, is_, ih, ie in parse_box_children(ip):
                    label = ibt.decode("latin1")
                    idx_num = int.from_bytes(ibt, "big")
                    if idx_num in keys_map:
                        label = f"mdta:{keys_map[idx_num]}"
                    val_str = ""
                    try:
                        for dbt, ds, dh, de in parse_box_children(ip[is_ + ih : ie]):
                            if dbt == b"data":
                                val_str = ip[is_ + ih + ds + dh + 8 : is_ + ih + de].decode("utf-8", errors="replace")
                    except Exception:
                        pass
                    removed.append(f"moov/udta/meta/ilst/{label} = {val_str!r} ({ie - is_} bytes)")
    return removed


def strip_encoder_sei_from_hvcc(hvcc_payload: bytes) -> Tuple[bytes, List[str]]:
    """
    Remove ONLY dedicated encoder user_data_unregistered SEI NALs stored inside
    an hvcC box (x265 often duplicates its build/options string there when
    repeat-headers=1 is set). Never touches VPS, SPS, PPS, HDR10/HDR10+ SEIs,
    or Dolby Vision NALs.
    """
    if len(hvcc_payload) < 23:
        return hvcc_payload, []
    num_arrays = hvcc_payload[22]
    p = 23
    new_arrays: List[bytes] = []
    removed: List[str] = []

    for _ in range(num_arrays):
        if p + 3 > len(hvcc_payload):
            return hvcc_payload, []  # malformed; leave untouched
        hdr_byte = hvcc_payload[p]
        nal_type = hdr_byte & 0x3F
        num_nalus = struct.unpack_from(">H", hvcc_payload, p + 1)[0]
        p += 3
        kept_nalus: List[bytes] = []
        for _ in range(num_nalus):
            if p + 2 > len(hvcc_payload):
                return hvcc_payload, []
            nlen = struct.unpack_from(">H", hvcc_payload, p)[0]
            p += 2
            if p + nlen > len(hvcc_payload):
                return hvcc_payload, []
            nal = hvcc_payload[p : p + nlen]
            p += nlen
            if nal_type in (39, 40):
                is_enc, preview = is_encoder_only_sei_nal(nal, is_hevc=True)
                if is_enc:
                    removed.append(f"hvcC HEVC encoder SEI ({nlen} bytes): {preview[:90]!r}...")
                    continue
            kept_nalus.append(nal)
        if kept_nalus:
            arr = bytearray([hdr_byte])
            arr.extend(struct.pack(">H", len(kept_nalus)))
            for kn in kept_nalus:
                arr.extend(struct.pack(">H", len(kn)))
                arr.extend(kn)
            new_arrays.append(bytes(arr))

    if not removed:
        return hvcc_payload, []
    tail = hvcc_payload[p:]
    out = bytearray(hvcc_payload[:22])
    out.append(len(new_arrays))
    for arr in new_arrays:
        out.extend(arr)
    out.extend(tail)
    return bytes(out), removed


def scrub_moov_metadata(
    moov_payload: bytes,
    artist: str,
    strip_handler_names: bool = True,
    zero_timestamps: bool = True,
    zero_compressor: bool = True,
    strip_sei: bool = True,
) -> Tuple[bytes, List[str]]:
    """
    Remove all existing udta metadata, optionally replace with ONLY ©ART = artist,
    zero mvhd/tkhd/mdhd timestamps, strip track hdlr names, zero visual sample
    entry compressorname strings, and drop encoder-only SEIs inside hvcC —
    leaving avcC/dvcC/dvvC/dvwC/colr/mdcv/clli/av1C/vpcC boxes untouched.
    """
    removed: List[str] = []

    def zero_times(bt: bytes, payload: bytes) -> bytes:
        p = bytearray(payload)
        ver = p[0]
        if ver == 1:
            ct, mt = u64(p, 4), u64(p, 12)
            if ct or mt:
                struct.pack_into(">QQ", p, 4, 0, 0)
                removed.append(f"{bt.decode('latin1')} timestamps (ct={ct}, mt={mt} -> 0)")
        else:
            ct, mt = u32(p, 4), u32(p, 8)
            if ct or mt:
                struct.pack_into(">II", p, 4, 0, 0)
                removed.append(f"{bt.decode('latin1')} timestamps (ct={ct}, mt={mt} -> 0)")
        return bytes(p)

    def process_stsd(stsd_payload: bytes) -> bytes:
        if not zero_compressor and not strip_sei:
            return stsd_payload
        out = bytearray(stsd_payload[:8])
        for bt, s, hlen, e in parse_box_children(stsd_payload, 8, len(stsd_payload)):
            if bt in VISUAL_SAMPLE_ENTRIES and (e - (s + hlen)) >= 74:
                epay = bytearray(stsd_payload[s + hlen : e])
                if zero_compressor:
                    comp_len = epay[42]
                    if 1 <= comp_len <= 31:
                        comp_str = bytes(epay[43 : 43 + comp_len]).decode("utf-8", errors="replace")
                        removed.append(f"stsd/{bt.decode('latin1')}.compressorname = {comp_str!r} (zeroed 32 bytes)")
                        epay[42:74] = b"\x00" * 32
                if strip_sei and bt in HEVC_SAMPLE_ENTRIES and len(epay) > 78:
                    children_out = bytearray()
                    changed = False
                    for cbt, cs, ch, ce in parse_box_children(bytes(epay), 78, len(epay)):
                        if cbt == b"hvcC":
                            new_hvcc, hvcc_rem = strip_encoder_sei_from_hvcc(bytes(epay[cs + ch : ce]))
                            if hvcc_rem:
                                removed.extend(hvcc_rem)
                                children_out.extend(rebuild_box(b"hvcC", new_hvcc))
                                changed = True
                                continue
                        children_out.extend(epay[cs:ce])
                    if changed:
                        epay = bytearray(epay[:78]) + children_out
                out.extend(rebuild_box(bt, bytes(epay)))
            else:
                out.extend(stsd_payload[s:e])
        return bytes(out)

    def recurse(buf: bytes, is_root: bool = False) -> bytes:
        out = bytearray()
        for bt, s, hlen, e in parse_box_children(buf):
            payload = buf[s + hlen : e]
            if bt == b"udta":
                removed.extend(summarize_old_udta(payload))
                continue  # Replaced at root below if artist is non-empty
            elif bt in (b"mvhd", b"tkhd", b"mdhd") and zero_timestamps:
                out.extend(rebuild_box(bt, zero_times(bt, payload)))
            elif bt == b"hdlr" and strip_handler_names and len(payload) > 24:
                name_raw = payload[24:]
                if name_raw not in (b"", b"\x00"):
                    disp = name_raw.rstrip(b"\x00").decode("utf-8", errors="replace")
                    removed.append(f"hdlr.name = {disp!r} (cleared to empty)")
                    out.extend(rebuild_box(b"hdlr", payload[:24] + b"\x00"))
                else:
                    out.extend(buf[s:e])
            elif bt == b"stsd":
                out.extend(rebuild_box(b"stsd", process_stsd(payload)))
            elif bt in (b"trak", b"mdia", b"minf", b"stbl"):
                out.extend(rebuild_box(bt, recurse(payload)))
            else:
                out.extend(buf[s:e])
        if is_root and artist:
            out.extend(build_artist_udta(artist))
        return bytes(out)

    return recurse(moov_payload, is_root=True), removed


def shift_offsets_in_moov(moov_payload: bytes, shift_fn) -> bytes:
    """Apply shift_fn(offset) -> new_offset to every stco/co64 entry inside moov."""
    def recurse(buf: bytes) -> bytes:
        out = bytearray()
        for bt, s, hlen, e in parse_box_children(buf):
            payload = buf[s + hlen : e]
            if bt == b"stco":
                cnt = u32(payload, 4)
                p = bytearray(payload)
                for i in range(cnt):
                    off = shift_fn(u32(p, 8 + i * 4))
                    if off < 0 or off > 0xFFFFFFFF:
                        raise ValueError(f"stco offset out of 32-bit range: {off}")
                    struct.pack_into(">I", p, 8 + i * 4, off)
                out.extend(rebuild_box(bt, bytes(p)))
            elif bt == b"co64":
                cnt = u32(payload, 4)
                p = bytearray(payload)
                for i in range(cnt):
                    off = shift_fn(u64(p, 8 + i * 8))
                    if off < 0:
                        raise ValueError(f"co64 offset negative: {off}")
                    struct.pack_into(">Q", p, 8 + i * 8, off)
                out.extend(rebuild_box(bt, bytes(p)))
            elif bt in (b"trak", b"mdia", b"minf", b"stbl"):
                out.extend(rebuild_box(bt, recurse(payload)))
            else:
                out.extend(buf[s:e])
        return bytes(out)

    return recurse(moov_payload)


def convert_stco_to_co64(moov_payload: bytes) -> bytes:
    """Rewrite every stco as co64 (same offsets) so the output may pass 4 GB."""
    def recurse(buf: bytes) -> bytes:
        out = bytearray()
        for bt, s, hlen, e in parse_box_children(buf):
            payload = buf[s + hlen : e]
            if bt == b"stco":
                cnt = u32(payload, 4)
                p = bytearray(payload[:8])
                for i in range(cnt):
                    p.extend(p64(u32(payload, 8 + i * 4)))
                out.extend(rebuild_box(b"co64", bytes(p)))
            elif bt in (b"trak", b"mdia", b"minf", b"stbl"):
                out.extend(rebuild_box(bt, recurse(payload)))
            else:
                out.extend(buf[s:e])
        return bytes(out)
    return recurse(moov_payload)


def parse_aac_sample_rate_from_esds(stsd_payload: bytes) -> Optional[int]:
    for bt, s, hlen, e in parse_box_children(stsd_payload, 8, len(stsd_payload)):
        if bt == b"mp4a":
            mp4a_pay = stsd_payload[s + hlen : e]
            if len(mp4a_pay) <= 28:
                continue
            ver = struct.unpack_from(">H", mp4a_pay, 8)[0]
            child_start = {1: 44, 2: 64}.get(ver, 28)
            if len(mp4a_pay) <= child_start:
                continue
            try:
                children = parse_box_children(mp4a_pay, child_start, len(mp4a_pay))
            except ValueError:
                continue
            for sbt, ss, sh, se in children:
                if sbt == b"esds":
                    esds = mp4a_pay[ss + sh : se]
                    idx = 4
                    while idx < len(esds):
                        tag = esds[idx]
                        idx += 1
                        length = 0
                        for _ in range(4):
                            if idx >= len(esds):
                                break
                            b = esds[idx]
                            idx += 1
                            length = (length << 7) | (b & 0x7F)
                            if not (b & 0x80):
                                break
                        if tag == 0x05 and length >= 2 and idx + 2 <= len(esds):
                            asc = (esds[idx] << 8) | esds[idx + 1]
                            sf_idx = (asc >> 7) & 0x0F
                            return AAC_SAMPLE_RATES[sf_idx] if sf_idx < len(AAC_SAMPLE_RATES) else None
                        if tag in (0x03, 0x04):
                            idx += 3 if tag == 0x03 else 13
                        else:
                            idx += length
    return None


def parse_video_nal_format(stsd_payload: bytes) -> Optional[Tuple[int, bool]]:
    """
    Return (nal_length_size, is_hevc) from avcC or hvcC inside stsd, or None if
    not AVC/HEVC (e.g. AV1/VP9 — those are left completely untouched).
    """
    for bt, s, hlen, e in parse_box_children(stsd_payload, 8, len(stsd_payload)):
        if bt in AVC_SAMPLE_ENTRIES:
            pay = stsd_payload[s + hlen : e]
            if len(pay) <= 78:
                continue
            for sbt, ss, sh, se in parse_box_children(pay, 78, len(pay)):
                if sbt == b"avcC":
                    avcc = pay[ss + sh : se]
                    if len(avcc) >= 5:
                        return (avcc[4] & 0x03) + 1, False
        elif bt in HEVC_SAMPLE_ENTRIES:
            pay = stsd_payload[s + hlen : e]
            if len(pay) <= 78:
                continue
            for sbt, ss, sh, se in parse_box_children(pay, 78, len(pay)):
                if sbt == b"hvcC":
                    hvcc = pay[ss + sh : se]
                    if len(hvcc) >= 22:
                        return (hvcc[21] & 0x03) + 1, True
    return None


def list_tracks(moov_payload: bytes) -> List[Dict]:
    tracks = []
    for bt, s, hlen, e in parse_box_children(moov_payload):
        if bt != b"trak":
            continue
        trak_pay = moov_payload[s + hlen : e]
        mdia_pay = next((trak_pay[cs + ch : ce] for cbt, cs, ch, ce in parse_box_children(trak_pay) if cbt == b"mdia"), None)
        if mdia_pay is None:
            continue
        htype = None
        minf_pay = None
        for cbt, cs, ch, ce in parse_box_children(mdia_pay):
            if cbt == b"hdlr":
                htype = mdia_pay[cs + ch + 8 : cs + ch + 12]
            elif cbt == b"minf":
                minf_pay = mdia_pay[cs + ch : ce]
        if minf_pay is None:
            continue
        stbl_pay = next((minf_pay[cs + ch : ce] for cbt, cs, ch, ce in parse_box_children(minf_pay) if cbt == b"stbl"), None)
        if stbl_pay is None:
            continue
        children = {cbt: stbl_pay[cs + ch : ce] for cbt, cs, ch, ce in parse_box_children(stbl_pay)}
        if not ({b"stsd", b"stsz", b"stsc"} <= children.keys()):
            continue
        if (b"stco" not in children) and (b"co64" not in children):
            continue
        stsz = children[b"stsz"]
        sample_size = u32(stsz, 4)
        sample_count = u32(stsz, 8)
        sizes = [u32(stsz, 12 + i * 4) for i in range(sample_count)] if sample_size == 0 else None
        stsc_raw = children[b"stsc"]
        stsc = [
            (u32(stsc_raw, 8 + i * 12), u32(stsc_raw, 12 + i * 12), u32(stsc_raw, 16 + i * 12))
            for i in range(u32(stsc_raw, 4))
        ]
        is_co64 = b"co64" in children
        co_raw = children[b"co64" if is_co64 else b"stco"]
        offsets = [
            u64(co_raw, 8 + i * 8) if is_co64 else u32(co_raw, 8 + i * 4)
            for i in range(u32(co_raw, 4))
        ]
        tracks.append({
            "trak_start": s,
            "handler": htype,
            "stsd": children[b"stsd"],
            "sample_size": sample_size,
            "sample_count": sample_count,
            "sizes": sizes,
            "stsc": stsc,
            "offsets": offsets,
            "is_co64": is_co64,
        })
    return tracks


def replace_track_stsz_offsets(
    moov_payload: bytes,
    target_trak_start: int,
    new_sizes: Optional[List[int]] = None,
    new_offsets: Optional[List[int]] = None,
) -> bytes:
    def replace_in_stbl(stbl_pay: bytes) -> bytes:
        out = bytearray()
        for bt, s, hlen, e in parse_box_children(stbl_pay):
            pay = stbl_pay[s + hlen : e]
            if bt == b"stsz" and new_sizes is not None:
                p = bytearray(pay[:12])
                for sz in new_sizes:
                    p.extend(p32(sz))
                out.extend(rebuild_box(b"stsz", bytes(p)))
            elif bt == b"stco" and new_offsets is not None:
                p = bytearray(pay[:8])
                for off in new_offsets:
                    p.extend(p32(off))
                out.extend(rebuild_box(b"stco", bytes(p)))
            elif bt == b"co64" and new_offsets is not None:
                p = bytearray(pay[:8])
                for off in new_offsets:
                    p.extend(p64(off))
                out.extend(rebuild_box(b"co64", bytes(p)))
            else:
                out.extend(stbl_pay[s:e])
        return bytes(out)

    def recurse_trak(buf: bytes) -> bytes:
        out = bytearray()
        for bt, s, hlen, e in parse_box_children(buf):
            pay = buf[s + hlen : e]
            if bt == b"stbl":
                out.extend(rebuild_box(b"stbl", replace_in_stbl(pay)))
            elif bt in (b"mdia", b"minf"):
                out.extend(rebuild_box(bt, recurse_trak(pay)))
            else:
                out.extend(buf[s:e])
        return bytes(out)

    out = bytearray()
    for bt, s, hlen, e in parse_box_children(moov_payload):
        if bt == b"trak" and s == target_trak_start:
            out.extend(rebuild_box(b"trak", recurse_trak(moov_payload[s + hlen : e])))
        else:
            out.extend(moov_payload[s:e])
    return bytes(out)


def find_chunk_spc(stsc: List[Tuple[int, int, int]], chunk_num: int) -> int:
    spc = 0
    for fc, s_per_c, _ in stsc:
        if chunk_num >= fc:
            spc = s_per_c
        else:
            break
    return spc


def scan_bitstream_cleanups(
    src_path: str,
    orig_moov_pay: bytes,
    mdat0_data_start: int,
    mdat0_end: int,
    strip_sei: bool = True,
    strip_aac_fil: bool = True,
) -> Tuple[List[Tuple[int, int]], Dict[int, Dict[int, int]], List[Tuple[int, bytes]], List[str]]:
    """
    Scan video/audio samples inside src_path's mdat[0] for:
      - Dedicated encoder-only user_data_unregistered SEI NAL units (AVC type 6,
        HEVC types 39/40) to delete cleanly without touching HDR10/HDR10+ SEIs
        or Dolby Vision RPU/EL NALs (62/63).
      - AAC ID_FIL 'Lavc...' EXT_FILL payloads (to zero in-place, PCM-identical).
    """
    drop_spans: List[Tuple[int, int]] = []
    video_size_deltas: Dict[int, Dict[int, int]] = {}
    zero_patches: List[Tuple[int, bytes]] = []
    log_notes: List[str] = []

    tracks = list_tracks(orig_moov_pay)
    with open(src_path, "rb") as f:
        for tidx, tr in enumerate(tracks):
            if tr["sizes"] is None:
                continue
            sizes = tr["sizes"]
            offsets = tr["offsets"]
            stsc = tr["stsc"]

            if strip_sei and tr["handler"] == b"vide":
                nal_fmt = parse_video_nal_format(tr["stsd"])
                if nal_fmt is not None:
                    nal_len_sz, is_hevc = nal_fmt
                    if nal_len_sz in (1, 2, 4):
                        deltas: Dict[int, int] = {}
                        si = 0
                        for ci, chunk_off in enumerate(offsets):
                            spc = find_chunk_spc(stsc, ci + 1)
                            cur = chunk_off
                            for _ in range(spc):
                                ssz = sizes[si]
                                if mdat0_data_start <= cur and cur + ssz <= mdat0_end:
                                    f.seek(cur)
                                    sample = f.read(ssz)
                                    q = 0
                                    while q + nal_len_sz < len(sample):
                                        nlen = int.from_bytes(sample[q : q + nal_len_sz], "big")
                                        nal_end = q + nal_len_sz + nlen
                                        if nlen <= 0 or nal_end > len(sample):
                                            break
                                        nal = sample[q + nal_len_sz : nal_end]
                                        is_enc_sei, preview = is_encoder_only_sei_nal(nal, is_hevc)
                                        if is_enc_sei:
                                            total_nal_bytes = nal_len_sz + nlen
                                            drop_spans.append((cur + q, cur + nal_end))
                                            deltas[si] = deltas.get(si, 0) + total_nal_bytes
                                            codec_lbl = "HEVC" if is_hevc else "AVC"
                                            log_notes.append(
                                                f"video sample {si + 1} {codec_lbl} encoder SEI ({total_nal_bytes} bytes): {preview[:90]!r}..."
                                            )
                                        q = nal_end
                                cur += ssz
                                si += 1
                        if deltas:
                            video_size_deltas[tidx] = deltas

            elif strip_aac_fil and tr["handler"] == b"soun":
                if parse_aac_sample_rate_from_esds(tr["stsd"]) is not None:
                    si = 0
                    for ci, chunk_off in enumerate(offsets):
                        spc = find_chunk_spc(stsc, ci + 1)
                        cur = chunk_off
                        for _ in range(spc):
                            ssz = sizes[si]
                            if ssz >= 10:
                                f.seek(cur)
                                head = f.read(min(ssz, 32))
                                m = AAC_LAVC_FIL_RE.match(head)
                                if m:
                                    text_bytes = m.group(1)
                                    zoff = cur + m.start(1)
                                    zero_patches.append((zoff, b"\x00" * len(text_bytes)))
                                    disp = text_bytes.rstrip(b"\x00").decode("latin1")
                                    log_notes.append(
                                        f"audio sample {si + 1} AAC ID_FIL (zeroed {len(text_bytes)} bytes, PCM-identical): {disp!r}"
                                    )
                            cur += ssz
                            si += 1

    drop_spans.sort()
    return drop_spans, video_size_deltas, zero_patches, log_notes


def compute_drop_before(drop_spans: List[Tuple[int, int]], src_off: int) -> int:
    total = 0
    for s, e in drop_spans:
        if e <= src_off:
            total += e - s
        elif s < src_off < e:
            total += src_off - s
    return total


def rewrite_mp4(
    src_path: str,
    dst_path: str,
    artist: str = DEFAULT_ARTIST,
    apply_tail_pce: bool = True,
    tail_frames: int = 4,
    strip_handler_names: bool = True,
    strip_sei: bool = True,
    strip_aac_fil: bool = True,
) -> Dict:
    top = read_top_level_boxes(src_path)
    moov_entries = [b for b in top if b[0] == b"moov"]
    mdat_entries = [b for b in top if b[0] == b"mdat"]
    if len(moov_entries) != 1:
        raise ValueError(f"Expected 1 moov box, found {len(moov_entries)}")
    if not mdat_entries:
        raise ValueError("No mdat box found")

    _, moov_s, moov_h, moov_e = moov_entries[0]
    _, mdat0_s, mdat0_h, mdat0_e = mdat_entries[0]
    mdat0_data_start = mdat0_s + mdat0_h

    src_size = os.path.getsize(src_path)
    with open(src_path, "rb") as sf:
        sf.seek(moov_s + moov_h)
        orig_moov_pay = sf.read(moov_e - (moov_s + moov_h))
    orig_moov_box_size = moov_e - moov_s

    # 1. Scan bitstream for encoder-only SEI NALs (to drop) and AAC ID_FIL Lavc tags (to zero)
    drop_spans, video_size_deltas, zero_patches, bitstream_removed = scan_bitstream_cleanups(
        src_path=src_path,
        orig_moov_pay=orig_moov_pay,
        mdat0_data_start=mdat0_data_start,
        mdat0_end=mdat0_e,
        strip_sei=strip_sei,
        strip_aac_fil=strip_aac_fil,
    )
    dropped_total = sum(e - s for s, e in drop_spans)

    all_mdat_after_moov = all(b[1] > moov_s for b in mdat_entries)

    # 2. Scrub moov metadata & replace udta with ONLY ©ART = artist
    new_moov_pay, moov_removed = scrub_moov_metadata(
        orig_moov_pay,
        artist=artist,
        strip_handler_names=strip_handler_names,
        zero_timestamps=True,
        zero_compressor=True,
        strip_sei=strip_sei,
    )
    if src_size > CO64_THRESHOLD and b"stco" in new_moov_pay:
        if any(t["is_co64"] is False for t in list_tracks(new_moov_pay)):
            new_moov_pay = convert_stco_to_co64(new_moov_pay)
            moov_removed.append("stco -> co64 (output near/over 4 GB)")
    moov_delta = len(rebuild_box(b"moov", new_moov_pay)) - orig_moov_box_size

    if (moov_delta != 0 or dropped_total != 0) and not all_mdat_after_moov:
        raise ValueError("Unsupported layout: mdat exists before moov (run without --clean-only so ffmpeg adds +faststart)")

    # 3. Apply video stsz updates for dropped encoder-only SEI NALs
    if video_size_deltas:
        for tidx, tr in enumerate(list_tracks(new_moov_pay)):
            if tidx in video_size_deltas and tr["sizes"] is not None:
                deltas = video_size_deltas[tidx]
                updated_sizes = [sz - deltas.get(idx, 0) for idx, sz in enumerate(tr["sizes"])]
                new_moov_pay = replace_track_stsz_offsets(
                    new_moov_pay,
                    target_trak_start=tr["trak_start"],
                    new_sizes=updated_sizes,
                )

    # 4. Shift all stco/co64 offsets for moov_delta and any dropped mdat[0] SEI bytes
    def map_src_to_dst(src_off: int) -> int:
        return src_off + moov_delta - compute_drop_before(drop_spans, src_off)

    if moov_delta != 0 or dropped_total != 0:
        new_moov_pay = shift_offsets_in_moov(new_moov_pay, map_src_to_dst)

    new_moov_box = rebuild_box(b"moov", new_moov_pay)
    assert len(new_moov_box) == orig_moov_box_size + moov_delta

    # 5. Build optional mdat[1] tail ID_PCE patch
    mdat2_payload = b""
    pce_info = None
    if apply_tail_pce:
        aac = None
        aac_track_idx = None
        for tidx, tr in enumerate(list_tracks(new_moov_pay)):
            if tr["handler"] == b"soun" and tr["sizes"] is not None:
                sr = parse_aac_sample_rate_from_esds(tr["stsd"])
                if sr is not None:
                    tr["sample_rate"] = sr
                    aac = tr
                    aac_track_idx = tidx
                    break
        if aac is None:
            pce_info = {"applied": False, "reason": "No AAC (mp4a) audio track found"}
        elif aac["sample_count"] == 0:
            pce_info = {"applied": False, "reason": "Audio track has 0 samples"}
        else:
            orig_aac = list_tracks(orig_moov_pay)[aac_track_idx]
            n_tail = min(tail_frames, aac["sample_count"])
            first_tail_idx = aac["sample_count"] - n_tail
            pce = build_side_stereo_pce(aac["sample_rate"])

            sizes = list(aac["sizes"])
            new_sizes = list(sizes)
            new_offsets = list(aac["offsets"])

            new_eof_before_mdat2 = src_size + moov_delta - dropped_total
            mdat2_data_start = new_eof_before_mdat2 + 8
            buf = bytearray()
            moved_chunks = []

            si = 0
            for ci, orig_off in enumerate(orig_aac["offsets"]):
                chunk_num = ci + 1
                spc = find_chunk_spc(aac["stsc"], chunk_num)
                c_indices = list(range(si, si + spc))
                if any(idx >= first_tail_idx for idx in c_indices):
                    chunk_len = sum(sizes[idx] for idx in c_indices)
                    with open(src_path, "rb") as sf:
                        sf.seek(orig_off)
                        raw_chunk = bytearray(sf.read(chunk_len))
                    if len(raw_chunk) != chunk_len:
                        raise ValueError(f"Short read for audio chunk {chunk_num}")
                    for zoff, zbytes in zero_patches:
                        if orig_off <= zoff and zoff + len(zbytes) <= orig_off + chunk_len:
                            rel = zoff - orig_off
                            raw_chunk[rel : rel + len(zbytes)] = zbytes

                    new_offsets[ci] = mdat2_data_start + len(buf)
                    cursor = 0
                    for idx in c_indices:
                        s_bytes = bytes(raw_chunk[cursor : cursor + sizes[idx]])
                        cursor += sizes[idx]
                        if idx >= first_tail_idx:
                            buf.extend(pce)
                            buf.extend(s_bytes)
                            new_sizes[idx] = sizes[idx] + len(pce)
                        else:
                            buf.extend(s_bytes)
                    moved_chunks.append(chunk_num)
                si += spc

            mdat2_payload = bytes(buf)
            if not aac["is_co64"] and (mdat2_data_start + len(mdat2_payload)) > 0xFFFFFFFF:
                raise ValueError("Output exceeds 4 GB while using 32-bit stco offsets")

            new_moov_pay = replace_track_stsz_offsets(
                new_moov_pay,
                target_trak_start=aac["trak_start"],
                new_sizes=new_sizes,
                new_offsets=new_offsets,
            )
            new_moov_box = rebuild_box(b"moov", new_moov_pay)
            assert len(new_moov_box) == orig_moov_box_size + moov_delta

            pce_info = {
                "applied": True,
                "sample_rate": aac["sample_rate"],
                "pce_hex": pce.hex(),
                "total_audio_samples": aac["sample_count"],
                "patched_sample_indices_1based": list(range(first_tail_idx + 1, aac["sample_count"] + 1)),
                "moved_chunks_1based": moved_chunks,
                "mdat2_offset": new_eof_before_mdat2,
                "mdat2_payload_bytes": len(mdat2_payload),
            }

    def _copy_exact(sf, df, r_start: int, r_end: int) -> None:
        sf.seek(r_start)
        rem = r_end - r_start
        while rem > 0:
            chunk = sf.read(min(rem, 4 * 1024 * 1024))
            if not chunk:
                raise ValueError("Unexpected EOF while copying MP4 box")
            df.write(chunk)
            rem -= len(chunk)

    def copy_range_with_zeros(sf, df, r_start: int, r_end: int) -> None:
        overlapping = sorted(
            (zoff, zbytes) for zoff, zbytes in zero_patches
            if zoff < r_end and zoff + len(zbytes) > r_start
        )
        pos = r_start
        for zoff, zbytes in overlapping:
            if zoff > pos:
                _copy_exact(sf, df, pos, zoff)
                pos = zoff
            zs = max(zoff, r_start)
            ze = min(zoff + len(zbytes), r_end)
            if ze > zs:
                df.write(zbytes[zs - zoff : ze - zoff])
                pos = ze
        if pos < r_end:
            _copy_exact(sf, df, pos, r_end)

    # 6. Write output atomically
    dst_dir = os.path.dirname(os.path.abspath(dst_path)) or "."
    os.makedirs(dst_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".patch_mp4_", suffix=".mp4", dir=dst_dir)
    os.close(fd)
    try:
        with open(src_path, "rb") as sf, open(tmp_path, "wb") as df:
            for bt, s, hlen, e in top:
                if bt == b"moov":
                    df.write(new_moov_box)
                elif s == mdat0_s:
                    new_payload_len = (e - (s + hlen)) - dropped_total
                    if hlen == 16 or (8 + new_payload_len) > 0xFFFFFFFF:
                        df.write(p32(1) + b"mdat" + p64(16 + new_payload_len))
                    else:
                        df.write(p32(8 + new_payload_len) + b"mdat")
                    pos = s + hlen
                    for ds, de in drop_spans:
                        if ds > pos:
                            copy_range_with_zeros(sf, df, pos, ds)
                        pos = de
                    if pos < e:
                        copy_range_with_zeros(sf, df, pos, e)
                else:
                    copy_range_with_zeros(sf, df, s, e)
            if mdat2_payload:
                df.write(rebuild_box(b"mdat", mdat2_payload))
        os.replace(tmp_path, dst_path)
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    return {
        "removed_items": moov_removed + bitstream_removed,
        "artist_set": artist if artist else None,
        "moov_delta": moov_delta,
        "mdat0_dropped_bytes": dropped_total,
        "pce_info": pce_info,
        "output_size": os.path.getsize(dst_path),
    }


def ffprobe_json(path: str) -> Dict:
    res = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(res.stdout)


def main_video_stream(probe: Dict) -> Optional[Dict]:
    """First real video stream (skips embedded cover pictures)."""
    vids = [s for s in probe.get("streams", []) if s.get("codec_type") == "video"]
    for s in vids:
        if not (s.get("disposition") or {}).get("attached_pic"):
            return s
    return vids[0] if vids else None


def main_audio_stream(probe: Dict) -> Optional[Dict]:
    return next((s for s in probe.get("streams", []) if s.get("codec_type") == "audio"), None)


def detect_first_frame_side_data(path: str, stream_index: int = 0) -> List[Dict]:
    """Read frame[0] side_data_list to catch HDR10/HDR10+ metadata stored only in SEI."""
    res = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", str(stream_index),
            "-read_intervals", "%+#1", "-show_frames", "-print_format", "json", path,
        ],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0 or not res.stdout.strip():
        return []
    try:
        frames = json.loads(res.stdout).get("frames") or []
        return frames[0].get("side_data_list") or [] if frames else []
    except Exception:
        return []


def detect_video_info(probe: Dict, input_path: Optional[str] = None) -> Dict:
    """Detect codec, tag, HDR (HDR10/HDR10+/HLG), and Dolby Vision properties."""
    v = main_video_stream(probe)
    if v is None:
        raise ValueError("Input file has no video stream")

    codec = v.get("codec_name", "")
    tag = v.get("codec_tag_string", "")
    primaries = v.get("color_primaries", "")
    transfer = v.get("color_transfer", "")
    space = v.get("color_space", "")
    color_range = v.get("color_range", "")
    side_data = list(v.get("side_data_list") or [])
    if input_path:
        side_data.extend(detect_first_frame_side_data(input_path, int(v.get("index", 0))))

    dovi_rec = None
    mastering = None
    cll = None
    has_hdr10_plus = False

    for sd in side_data:
        stype = sd.get("side_data_type", "")
        if stype == "DOVI configuration record":
            dovi_rec = sd
        elif stype == "Mastering display metadata":
            mastering = sd
        elif stype == "Content light level metadata":
            cll = sd
        elif "SMPTE2094-40" in stype or "HDR10+" in stype:
            has_hdr10_plus = True

    is_dovi = (dovi_rec is not None) or (tag in DOVI_CODEC_TAGS)
    is_hdr = (
        (transfer in HDR_TRANSFERS)
        or (primaries == "bt2020")
        or any((sd.get("side_data_type", "") in HDR_SIDE_DATA_TYPES) for sd in side_data)
    )
    if is_dovi:
        is_hdr = True

    return {
        "codec": codec,
        "tag": tag,
        "primaries": primaries,
        "transfer": transfer,
        "space": space,
        "color_range": color_range,
        "pix_fmt": v.get("pix_fmt", ""),
        "index": int(v.get("index", 0)),
        "is_dovi": is_dovi,
        "dovi_profile": dovi_rec.get("dv_profile") if dovi_rec else None,
        "is_hdr": is_hdr,
        "has_hdr10_plus": has_hdr10_plus,
        "mastering": mastering,
        "cll": cll,
    }


def _rational_to_int(val, scale: int) -> int:
    return int(round(float(Fraction(str(val))) * scale))


def build_x265_hdr_params(vinfo: Dict) -> List[str]:
    """Build x265-params preserving static HDR10/HLG signaling when --reencode-hdr is used."""
    params = ["no-info=1", "repeat-headers=1"]
    prim = vinfo.get("primaries") or "bt2020"
    trc = vinfo.get("transfer") or ""
    space = vinfo.get("space") or "bt2020nc"

    params.append(f"colorprim={prim}")
    if trc:
        params.append(f"transfer={trc}")
    params.append(f"colormatrix={space}")
    if vinfo.get("color_range") == "pc":
        params.append("range=full")
    elif vinfo.get("color_range") == "tv":
        params.append("range=limited")

    if trc == "smpte2084":
        params.extend(["hdr10=1", "hdr10-opt=1"])

    md = vinfo.get("mastering")
    if md:
        needed = ("green_x", "green_y", "blue_x", "blue_y", "red_x", "red_y", "white_point_x", "white_point_y", "max_luminance", "min_luminance")
        if all(k in md for k in needed):
            gx = _rational_to_int(md["green_x"], 50000)
            gy = _rational_to_int(md["green_y"], 50000)
            bx = _rational_to_int(md["blue_x"], 50000)
            by = _rational_to_int(md["blue_y"], 50000)
            rx = _rational_to_int(md["red_x"], 50000)
            ry = _rational_to_int(md["red_y"], 50000)
            wx = _rational_to_int(md["white_point_x"], 50000)
            wy = _rational_to_int(md["white_point_y"], 50000)
            maxl = _rational_to_int(md["max_luminance"], 10000)
            minl = _rational_to_int(md["min_luminance"], 10000)
            params.append(f"master-display=G({gx},{gy})B({bx},{by})R({rx},{ry})WP({wx},{wy})L({maxl},{minl})")

    cll = vinfo.get("cll")
    if cll and "max_content" in cll and "max_average" in cll:
        params.append(f"max-cll={int(cll['max_content'])},{int(cll['max_average'])}")

    return params


def choose_copy_video_tag(vinfo: Dict) -> Optional[str]:
    """Keep the exact MP4 video tag for HDR/DoVi; pick a safe tag for MKV->MP4."""
    tag = vinfo["tag"]
    codec = vinfo["codec"]
    if tag in VALID_MP4_VIDEO_TAGS:
        return tag
    if vinfo["is_dovi"]:
        if codec == "hevc":
            return "dvhe" if vinfo["dovi_profile"] == 7 else "dvh1"
        if codec == "h264":
            return "dva1"
        if codec == "av1":
            return "av01"
    if codec == "hevc":
        return "hvc1"
    return None


def detect_video_bitrate_kbps(probe: Dict) -> Optional[int]:
    v = main_video_stream(probe) or {}
    kbps = None
    br = v.get("bit_rate")
    if br and br.isdigit():
        kbps = max(500, int(br) // 1000)
    else:
        fbr = probe.get("format", {}).get("bit_rate")
        if fbr and fbr.isdigit():
            kbps = max(500, (int(fbr) // 1000) - 128)
    if kbps is not None and v.get("codec_name") in INTRA_CODECS:
        kbps = min(kbps, MAX_AUTO_KBPS)
    return kbps


def has_audio_stream(probe: Dict) -> bool:
    return any(s.get("codec_type") == "audio" for s in probe.get("streams", []))


INDEXED_AAC_SAMPLE_RATES = {
    "96000", "88200", "64000", "48000", "44100", "32000",
    "24000", "22050", "16000", "12000", "11025", "8000", "7350",
}


def pick_remux_audio_stream(probe: Dict) -> Optional[Dict]:
    """Prefer a clean single-description stereo AAC-LC stream (skipping LFE track 1 on re-patch)."""
    audios = [s for s in probe.get("streams", []) if s.get("codec_type") == "audio"]
    if not audios:
        return None
    for s in audios[1:]:
        if s.get("codec_name") == "aac" and s.get("profile") == "LC" and int(s.get("channels") or 0) == 2:
            return s
    return audios[0]


def transcode_to_intermediate(
    input_path: str,
    temp_mp4: str,
    preset: str = "faster",
    video_bitrate: Optional[str] = None,
    audio_bitrate: str = "128k",
    threads: Optional[int] = None,
    remux_only: bool = False,
    reencode_hdr: bool = False,
    force_aac_encode: bool = False,
) -> Dict:
    probe = ffprobe_json(input_path)
    vinfo = detect_video_info(probe, input_path=input_path)
    has_audio = has_audio_stream(probe)
    astream = pick_remux_audio_stream(probe) if remux_only else main_audio_stream(probe)

    if vinfo["is_hdr"] and not vinfo["is_dovi"] and vinfo["codec"] not in MP4_COPY_CODECS and not remux_only:
        # e.g. Topaz ProRes / DNxHR HDR export: MP4 cannot hold it by copy.
        print(f"Note: {vinfo['codec']} HDR cannot be copied into MP4 - using the 10-bit x265 HDR re-encode.")
        reencode_hdr = True
    if remux_only and vinfo["codec"] not in MP4_COPY_CODECS:
        raise ValueError(
            f"--remux-only cannot copy {vinfo['codec']} video into MP4 (Topaz/editor export). "
            "Export H.264/H.265 from Topaz, or run without --remux-only."
        )

    cmd = [
        "ffmpeg", "-hide_banner", "-y", "-i", input_path,
        "-map", f"0:{vinfo['index']}",
    ]
    if has_audio:
        cmd += ["-map", f"0:{astream['index']}"]

    # Strip all container tags + prevent Lavf / AAC Lavc ID_FIL encoder tags.
    # NOTE: Do NOT pass -bsf:v filter_units=remove_types=6 — in HEVC type 6 is
    # a video slice (RADL_R), and in H.264 it strips HDR SEIs too. Encoder-only
    # user_data_unregistered SEIs are removed surgically by rewrite_mp4().
    cmd += [
        "-map_metadata", "-1",
        "-fflags", "+bitexact",
        "-flags:v", "+bitexact",
        "-flags:a", "+bitexact",
    ]

    mode_desc = ""
    if remux_only:
        cmd += ["-c:v", "copy"]
        can_copy_audio = (
            not force_aac_encode
            and has_audio
            and astream is not None
            and astream.get("codec_name") == "aac"
            and astream.get("profile") == "LC"
            and int(astream.get("channels") or 0) == 2
            and str(astream.get("sample_rate") or "") in INDEXED_AAC_SAMPLE_RATES
        )
        if has_audio:
            if can_copy_audio:
                cmd += ["-c:a", "copy"]
            else:
                cmd += ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", audio_bitrate]
        vtag = choose_copy_video_tag(vinfo)
        if vtag:
            cmd += ["-tag:v", vtag]
        if vinfo["is_dovi"] or vinfo["is_hdr"]:
            cmd += ["-strict", "unofficial"]
        mode_desc = "remux-only (video copied, " + ("audio copied)" if "-c:a" in cmd and cmd[cmd.index("-c:a") + 1] == "copy" else "audio encoded to AAC)" if has_audio else "no audio)")
    elif vinfo["is_dovi"]:
        # Always stream-copy Dolby Vision video so dvcC/dvvC/dvwC, RPU (NAL 62),
        # and EL (NAL 63) are preserved intact.
        if reencode_hdr:
            print("Note: Dolby Vision detected — keeping video as stream copy to preserve dvcC/RPU/EL metadata.")
        cmd += ["-c:v", "copy", "-strict", "unofficial"]
        vtag = choose_copy_video_tag(vinfo)
        if vtag:
            cmd += ["-tag:v", vtag]
        if has_audio:
            cmd += ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", audio_bitrate]
        mode_desc = f"Dolby Vision preserved (profile={vinfo['dovi_profile']}, -c:v copy, tag={vtag or 'auto'})"
    elif vinfo["is_hdr"] and not reencode_hdr:
        # Preserve HDR10, HDR10+ dynamic metadata, HLG, and 10/12-bit depth losslessly.
        cmd += ["-c:v", "copy", "-strict", "unofficial"]
        vtag = choose_copy_video_tag(vinfo)
        if vtag:
            cmd += ["-tag:v", vtag]
        if has_audio:
            cmd += ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", audio_bitrate]
        kind = "HDR10+" if vinfo["has_hdr10_plus"] else (vinfo["transfer"] or "HDR")
        mode_desc = f"HDR preserved ({kind}, -c:v copy, tag={vtag or 'auto'})"
    elif vinfo["is_hdr"] and reencode_hdr:
        # Optional 10-bit libx265 re-encode for non-DoVi HDR.
        if vinfo["has_hdr10_plus"]:
            print("Warning: --reencode-hdr drops dynamic HDR10+ (SMPTE2094-40) metadata; omit it to preserve HDR10+.")
        x265_params = ":".join(build_x265_hdr_params(vinfo))
        cmd += ["-c:v", "libx265", "-preset", preset, "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1"]
        if video_bitrate:
            cmd += ["-b:v", video_bitrate]
        else:
            auto_kbps = detect_video_bitrate_kbps(probe)
            if auto_kbps:
                cmd += ["-b:v", f"{auto_kbps}k"]
        if vinfo["primaries"]:
            cmd += ["-color_primaries", vinfo["primaries"]]
        if vinfo["transfer"]:
            cmd += ["-color_trc", vinfo["transfer"]]
        if vinfo["space"]:
            cmd += ["-colorspace", vinfo["space"]]
        if vinfo["color_range"]:
            cmd += ["-color_range", vinfo["color_range"]]
        cmd += ["-x265-params", x265_params]
        if threads is not None:
            cmd += ["-threads", str(threads)]
        if has_audio:
            cmd += ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", audio_bitrate]
        mode_desc = f"HDR re-encoded (10-bit libx265, {vinfo['transfer'] or 'bt2020'})"
    else:
        # SDR: exact original after.mp4 replication logic.
        cmd += ["-c:v", "libx264", "-preset", preset, "-pix_fmt", "yuv420p"]
        if video_bitrate:
            cmd += ["-b:v", video_bitrate]
        else:
            auto_kbps = detect_video_bitrate_kbps(probe)
            if auto_kbps:
                cmd += ["-b:v", f"{auto_kbps}k"]
        if threads is not None:
            cmd += ["-threads", str(threads)]
        if has_audio:
            cmd += ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", audio_bitrate]
        mode_desc = "SDR (libx264, yuv420p)"

    cmd += ["-movflags", "+faststart", temp_mp4]
    print(f"Video mode: {mode_desc}")
    print("Running:", " ".join(cmd))
    subprocess.run(cmd, check=True)
    return probe


def _probe_counts(path: str) -> Optional[Dict]:
    res = subprocess.run(
        ["ffprobe", "-v", "error", "-count_packets", "-show_entries",
         "stream=codec_type,codec_name,width,height,avg_frame_rate,nb_read_packets", "-of", "json", path],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        return None
    try:
        return json.loads(res.stdout)
    except ValueError:
        return None


def _load_aac_lfe_switch():
    """Load sibling aac_lfe_switch module safely even under `python -I`."""
    import importlib.util

    mod_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "aac_lfe_switch.py")
    spec = importlib.util.spec_from_file_location("aac_lfe_switch", mod_path)
    if spec is None or spec.loader is None:
        raise ValueError(f"Cannot load {mod_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _inspect_lfe_two_track_boxes(path: str, expected_second_asc: Optional[str] = None) -> Dict:
    lfe_mod = _load_aac_lfe_switch()
    with open(path, "rb") as fh:
        data = fh.read()
    top = lfe_mod.parse(data, 0, len(data))
    moov = next((b for b in top if b.kind == b"moov"), None)
    if moov is None:
        raise ValueError("Missing moov box in output")
    audios = [t for t in (moov.children or []) if t.kind == b"trak" and lfe_mod._is_audio(t)]
    if len(audios) != 2:
        raise ValueError(f"Expected 2 audio tracks, found {len(audios)}")
    stbl1 = lfe_mod._stbl(audios[0])
    stbl2 = lfe_mod._stbl(audios[1])
    sd1 = lfe_mod.child(stbl1, b"stsd").payload
    sd2 = lfe_mod.child(stbl2, b"stsd").payload
    cnt1 = struct.unpack_from(">I", sd1, 4)[0]
    cnt2 = struct.unpack_from(">I", sd2, 4)[0]
    if cnt1 != 2 or cnt2 != 1:
        raise ValueError(f"Unexpected stsd counts ({cnt1}, {cnt2})")
    sc1 = lfe_mod.child(stbl1, b"stsc").payload
    sc2 = lfe_mod.child(stbl2, b"stsc").payload
    runs1 = [
        struct.unpack_from(">III", sc1, 8 + i * 12)
        for i in range(struct.unpack_from(">I", sc1, 4)[0])
    ]
    runs2 = [
        struct.unpack_from(">III", sc2, 8 + i * 12)
        for i in range(struct.unpack_from(">I", sc2, 4)[0])
    ]
    if not runs1 or runs1[-1][2] != 2 or runs2 != [(1, 1, 1)]:
        raise ValueError("Audio track stsc description switch verification failed")
    if expected_second_asc:
        first_entry_len = struct.unpack_from(">I", sd1, 8)[0]
        second_entry = sd1[8 + first_entry_len:]
        if expected_second_asc.lower() not in second_entry.hex().lower():
            raise ValueError("Expected LFE PCE AudioSpecificConfig not found in Track 1 stsd")
    return {"audio_tracks": len(audios), "track1_stsd": cnt1, "track2_stsd": cnt2}


def verify_output(src: str, dst: str, pce_info: Optional[Dict]) -> bool:
    """Same video (codec, size, fps, frame count) and audio frame count; LFE two-track switch present."""
    a, b = _probe_counts(src), _probe_counts(dst)
    if not a or not b:
        print("  output readable: NO")
        return False
    def pick_video(p):
        return next((s for s in p.get("streams", []) if s.get("codec_type") == "video" and s.get("codec_name") not in ("png", "mjpeg")), None)
    ok = True
    va, vb = pick_video(a), pick_video(b)
    if va and vb:
        same = all(va.get(k) == vb.get(k) for k in ("codec_name", "width", "height", "avg_frame_rate", "nb_read_packets"))
        print(f"  video unchanged (codec/size/fps/frames): {'yes' if same else 'NO'}")
        ok &= same
    else:
        print("  video stream: NO")
        ok = False
    aa = next((s for s in a.get("streams", []) if s.get("codec_type") == "audio"), None)
    ab_all = [s for s in b.get("streams", []) if s.get("codec_type") == "audio"]
    if aa or ab_all:
        if pce_info is not None and pce_info.get("applied"):
            same = (
                bool(aa)
                and len(ab_all) == 2
                and all(s.get("nb_read_packets") == aa.get("nb_read_packets") for s in ab_all)
            )
            print(f"  audio tracks & packets (2 tracks): {'yes' if same else 'NO'}")
            ok &= same
        else:
            ab = ab_all[0] if ab_all else None
            same = bool(aa and ab and aa.get("nb_read_packets") == ab.get("nb_read_packets"))
            print(f"  audio frames unchanged: {'yes' if same else 'NO'}")
            ok &= same
    if pce_info is not None and aa:
        applied = bool(pce_info.get("applied"))
        box_ok = False
        if applied:
            try:
                _inspect_lfe_two_track_boxes(dst, pce_info.get("second_asc"))
                box_ok = True
            except Exception as exc:
                print(f"  LFE box verification error: {exc}")
        print(f"  LFE tail switch + clean 2nd track: {'yes' if (applied and box_ok) else 'NO'}")
        ok &= (applied and box_ok)
    return ok


def main() -> int:
    # Tag text can be any language; never crash printing it (Windows pipes are cp1252).
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass
    parser = argparse.ArgumentParser(
        description="Replicate after.mp4 while preserving HDR/Dolby Vision, stripping metadata/encoder tags, and setting ©ART."
    )
    parser.add_argument("input", help="Input video path")
    parser.add_argument("output", nargs="?", help="Output MP4 path (default: <input_stem>_after.mp4)")
    parser.add_argument("--artist", default=DEFAULT_ARTIST, help=f'©ART tag value (default: "{DEFAULT_ARTIST}"; pass "" to omit)')
    parser.add_argument("--clean-only", action="store_true", help="Only clean an existing MP4 without re-encoding or adding mdat[1]")
    parser.add_argument("--remux-only", action="store_true", help="Do not re-encode; remux + full strip + ©ART + tail patch")
    parser.add_argument("--reencode-hdr", action="store_true", help="Re-encode non-DoVi HDR with 10-bit libx265 instead of copying video")
    parser.add_argument("--keep-handler-names", action="store_true", help="Keep VideoHandler / SoundHandler names")
    parser.add_argument("--preset", default="faster", help="libx264/libx265 preset (default: faster, matching after.mp4)")
    parser.add_argument("--video-bitrate", default=None, help="Override video bitrate (e.g. 22412k); default matches source")
    parser.add_argument("--audio-bitrate", default="128k", help="AAC audio bitrate (default: 128k)")
    parser.add_argument("--threads", type=int, default=None, help="Encoder thread count (after.mp4 used 4; default: auto)")
    parser.add_argument("--tail-frames", "--tail-samples", dest="tail_samples", type=int, default=8, help="Number of final AAC samples to switch to LFE PCE description (default: 8)")
    parser.add_argument("--no-tail-pce", action="store_true", help="Skip the LFE two-track audio tail switch")
    args = parser.parse_args()

    input_path = os.path.abspath(args.input)
    if not os.path.isfile(input_path):
        print(f"Error: input file not found: {input_path}", file=sys.stderr)
        return 1

    if args.output:
        output_path = os.path.abspath(args.output)
    else:
        stem, _ = os.path.splitext(input_path)
        suffix = "_clean.mp4" if args.clean_only else "_after.mp4"
        output_path = stem + suffix

    try:
        report, checked_src = _run(args, input_path, output_path)
    except subprocess.CalledProcessError as e:
        print(f"Error: ffmpeg failed (exit {e.returncode}) - see the ffmpeg message above.", file=sys.stderr)
        return 1
    except (ValueError, OSError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    _print_report(report, output_path)
    try:
        ok = verify_output(checked_src, output_path, None if args.clean_only or args.no_tail_pce else report["pce_info"])
    finally:
        if checked_src != input_path:
            shutil.rmtree(os.path.dirname(checked_src), ignore_errors=True)
    if not ok:
        print("  WARNING: verification failed")
        return 1
    return 0


def _apply_lfe_switch(src_mp4: str, dst_mp4: str, requested_tail_samples: int) -> Dict:
    lfe_mod = _load_aac_lfe_switch()
    with open(src_mp4, "rb") as fh:
        data = fh.read()
    top = lfe_mod.parse(data, 0, len(data))
    moovs = [b for b in top if b.kind == b"moov"]
    if len(moovs) != 1:
        raise ValueError("Expected single moov box for LFE switch")
    audios = [t for t in (moovs[0].children or []) if t.kind == b"trak" and lfe_mod._is_audio(t)]
    if not audios:
        if os.path.abspath(src_mp4) != os.path.abspath(dst_mp4):
            shutil.copy2(src_mp4, dst_mp4)
        return {"applied": False, "reason": "No AAC (mp4a) audio track found"}

    stbl = lfe_mod._stbl(audios[0])
    sizes = lfe_mod.child(stbl, b"stsz").payload
    if len(sizes) < 12:
        raise ValueError("Truncated audio stsz table")
    _, sample_count = struct.unpack_from(">II", sizes, 4)
    if sample_count < 2:
        if os.path.abspath(src_mp4) != os.path.abspath(dst_mp4):
            shutil.copy2(src_mp4, dst_mp4)
        return {"applied": False, "reason": "Audio track has fewer than 2 samples"}

    tail_count = min(max(1, requested_tail_samples), sample_count - 1)
    lfe_bytes, info = lfe_mod.patch(data, tail_samples=tail_count)
    final_bytes = lfe_mod.add_clean_second_track(lfe_bytes)

    dst_dir = os.path.dirname(os.path.abspath(dst_mp4)) or "."
    os.makedirs(dst_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".lfe_mp4_", suffix=".mp4", dir=dst_dir)
    os.close(fd)
    try:
        with open(tmp_path, "wb") as df:
            df.write(final_bytes)
        os.replace(tmp_path, dst_mp4)
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    out_info = dict(info)
    out_info["applied"] = True
    out_info["audio_tracks"] = 2
    out_info["second_clean_track"] = True
    out_info["output_size"] = len(final_bytes)
    return out_info


def _run(args, input_path: str, output_path: str):
    if args.clean_only:
        report = rewrite_mp4(
            src_path=input_path,
            dst_path=output_path,
            artist=args.artist,
            apply_tail_pce=False,
            strip_handler_names=not args.keep_handler_names,
            strip_sei=True,
            strip_aac_fil=True,
        )
    else:
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            raise ValueError("ffmpeg and ffprobe must be installed and on PATH.")
        td = tempfile.mkdtemp(prefix="mp4_replicate_")
        try:
            inter = os.path.join(td, "intermediate.mp4")
            cleaned = os.path.join(td, "cleaned.mp4")
            transcode_to_intermediate(
                input_path=input_path,
                temp_mp4=inter,
                preset=args.preset,
                video_bitrate=args.video_bitrate,
                audio_bitrate=args.audio_bitrate,
                threads=args.threads,
                remux_only=args.remux_only,
                reencode_hdr=args.reencode_hdr,
            )
            apply_lfe = not args.no_tail_pce
            report = rewrite_mp4(
                src_path=inter,
                dst_path=cleaned if apply_lfe else output_path,
                artist=args.artist,
                apply_tail_pce=False,
                strip_handler_names=not args.keep_handler_names,
                strip_sei=True,
                strip_aac_fil=True,
            )
            if apply_lfe:
                try:
                    lfe_info = _apply_lfe_switch(cleaned, output_path, args.tail_samples)
                except ValueError as exc:
                    if not args.remux_only:
                        raise
                    # If copied AAC had non-standard GA flags, wave atom, or pre-patched stsd,
                    # normalize ONLY audio to stereo AAC-LC while still stream-copying video.
                    print(f"Note: re-encoding AAC to standard stereo LC after copy check ({exc})")
                    inter_aac = os.path.join(td, "intermediate_aac.mp4")
                    cleaned_aac = os.path.join(td, "cleaned_aac.mp4")
                    transcode_to_intermediate(
                        input_path=input_path,
                        temp_mp4=inter_aac,
                        preset=args.preset,
                        video_bitrate=args.video_bitrate,
                        audio_bitrate=args.audio_bitrate,
                        threads=args.threads,
                        remux_only=True,
                        reencode_hdr=args.reencode_hdr,
                        force_aac_encode=True,
                    )
                    report = rewrite_mp4(
                        src_path=inter_aac,
                        dst_path=cleaned_aac,
                        artist=args.artist,
                        apply_tail_pce=False,
                        strip_handler_names=not args.keep_handler_names,
                        strip_sei=True,
                        strip_aac_fil=True,
                    )
                    lfe_info = _apply_lfe_switch(cleaned_aac, output_path, args.tail_samples)
                report["pce_info"] = lfe_info
                report["output_size"] = lfe_info.get("output_size", os.path.getsize(output_path))
            # keep the intermediate for verification, then remove td in caller
            return report, inter
        except BaseException:
            shutil.rmtree(td, ignore_errors=True)
            raise
    return report, input_path


def _print_report(report: Dict, output_path: str) -> None:
    print(f"\nWrote: {output_path} ({report['output_size']} bytes)")
    print(f"moov delta: {report['moov_delta']:+d} bytes | mdat[0] dropped SEI bytes: {report['mdat0_dropped_bytes']}")
    if report["removed_items"]:
        print("Removed metadata / encoder signatures:")
        for item in report["removed_items"]:
            print(f"  - {item}")
    else:
        print("Removed metadata / encoder signatures: (none present)")
    if report["artist_set"]:
        print(f"Set ©ART (artist) = {report['artist_set']!r}")
    else:
        print("©ART (artist): omitted")

    pce = report["pce_info"]
    if pce:
        if pce.get("applied"):
            print(
                f"Applied two-track AAC LFE switch patch:\n"
                f"  - track 1: {pce.get('transition', 'stereo -> LFE+LFE2')} "
                f"(switch sample {pce.get('switch_at_audio_sample')}, ~{pce.get('switch_approx_seconds', 0.0):.3f}s, "
                f"tail {pce.get('requested_tail_samples')} samples)\n"
                f"  - second ASC: {pce.get('second_asc')}\n"
                f"  - track 2: clean stereo copy (media_data_unchanged={pce.get('media_data_unchanged')})"
            )
        else:
            print(f"AAC LFE switch skipped: {pce.get('reason')}")


if __name__ == "__main__":
    raise SystemExit(main())
