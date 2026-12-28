#!/usr/bin/env python3
"""Two audio tracks: first the LFE-patched track, second a normal copy.

Adds a second sample description (AAC-LC with a PCE holding two LFE
elements) and points the last audio samples at it. Audio and video bytes,
timing and duration are not changed. No FFmpeg needed.
FFmpeg stops on these files with "channel layout ... is not supported".
Players and upload services are not tested.

Input: unfragmented MP4 with one stereo AAC-LC track.
Usage: python aac_lfe_switch.py input.mp4 [output.mp4] [--tail-samples 8]
"""
from __future__ import annotations

import argparse
import json
import copy
import struct
from dataclasses import dataclass
from pathlib import Path

CONTAINERS = {b'moov', b'trak', b'mdia', b'minf', b'stbl', b'edts', b'dinf'}


@dataclass
class Box:
    kind: bytes
    payload: bytes
    children: list[Box] | None
    start: int
    size: int
    header: int

    def encode(self) -> bytes:
        body = (b''.join(b.encode() for b in self.children)
                if self.children is not None else self.payload)
        if self.header == 16 or len(body) + 8 > 0xffffffff:
            return struct.pack('>I4sQ', 1, self.kind, len(body) + 16) + body
        return struct.pack('>I4s', len(body) + 8, self.kind) + body


def parse(data: bytes, start: int, end: int) -> list[Box]:
    result = []
    while start < end:
        if start + 8 > end:
            raise ValueError(f'Truncated box header at {start}')
        size, kind = struct.unpack_from('>I4s', data, start)
        header = 8
        if size == 1:
            if start + 16 > end:
                raise ValueError('Truncated extended box header')
            size = struct.unpack_from('>Q', data, start + 8)[0]
            header = 16
        elif size == 0:
            size = end - start
        if size < header or start + size > end:
            raise ValueError(f'Invalid {kind!r} box at {start}')
        children = (parse(data, start + header, start + size)
                    if kind in CONTAINERS else None)
        result.append(Box(kind, data[start + header:start + size], children,
                          start, size, header))
        start += size
    return result


def walk(boxes):
    for box in boxes:
        yield box
        if box.children is not None:
            yield from walk(box.children)


def child(box: Box, kind: bytes) -> Box:
    found = [b for b in box.children or [] if b.kind == kind]
    if len(found) != 1:
        raise ValueError(f'Expected one {kind!r} inside {box.kind!r}')
    return found[0]


def descriptor(data: bytes, pos: int, limit: int) -> tuple[int, int, int]:
    if pos >= limit:
        raise ValueError('Missing MPEG-4 descriptor')
    tag = data[pos]
    pos += 1
    size = 0
    for _ in range(4):
        if pos >= limit:
            raise ValueError('Truncated descriptor length')
        value = data[pos]
        pos += 1
        size = (size << 7) | (value & 127)
        if not value & 128:
            break
    else:
        raise ValueError('Invalid descriptor length')
    if pos + size > limit:
        raise ValueError('Descriptor exceeds its parent')
    return tag, pos, pos + size


def pce_asc(rate_index: int) -> bytes:
    """AAC-LC config whose PCE declares only two LFE channels (tags 0 and 1)."""
    fields = [
        (2, 5), (rate_index, 4), (0, 4),        # AAC-LC, rate, channelConfiguration 0 = PCE
        (0, 3),                                 # GA flags
        (0, 4), (1, 2), (rate_index, 4),        # PCE: tag, profile, rate
        (0, 4), (0, 4), (0, 4),                 # front, side, back element counts
        (2, 2), (0, 3), (0, 4),                 # 2 LFE, no data/coupling elements
        (0, 3),                                 # no mixdown
        (0, 4), (1, 4),                         # LFE element tags
    ]
    bits = ''.join(format(value, '0%db' % width) for value, width in fields)
    bits += '0' * (-len(bits) % 8)
    return int(bits, 2).to_bytes(len(bits) // 8, 'big') + bytes(1)  # empty comment


def encode_descriptor(tag: int, payload: bytes) -> bytes:
    n = len(payload)
    if n >= 1 << 28:
        raise ValueError('Descriptor is too large')
    return bytes([tag, 128 | (n >> 21 & 127), 128 | (n >> 14 & 127),
                  128 | (n >> 7 & 127), n & 127]) + payload


def replace_config(payload: bytes) -> tuple[bytes, int]:
    if payload[:4] != bytes(4):
        raise ValueError('Expected version-0 ESDS')
    tag, start, end = descriptor(payload, 4, len(payload))
    if tag != 3 or end - start < 3 or payload[start + 2] & 0xE0:  # low 5 bits are only the priority
        raise ValueError('Unsupported ES descriptor flags')
    pos = start + 3
    parts = []
    configs = 0
    selected_rate = None
    while pos < end:
        tag, ds, de = descriptor(payload, pos, end)
        if tag != 4:
            parts.append(payload[pos:de])
        else:
            if de - ds < 13 or payload[ds] != 64:
                raise ValueError('Expected MPEG-4 Audio decoder config')
            q = ds + 13
            children = []
            while q < de:
                typ, a, b = descriptor(payload, q, de)
                if typ == 5:
                    config = payload[a:b]
                    if len(config) < 2 or config[0] >> 3 != 2 or (config[1] >> 3 & 15) != 2 or config[1] & 7:
                        raise ValueError('Requires plain AAC-LC stereo with default GA flags')
                    rate = ((config[0] & 7) << 1) | (config[1] >> 7)
                    if rate >= 13:
                        raise ValueError('Requires an indexed AAC sample rate')
                    children.append(encode_descriptor(5, pce_asc(rate)))
                    configs += 1
                    selected_rate = rate
                else:
                    children.append(payload[q:b])
                q = b
            parts.append(encode_descriptor(4, payload[ds:ds+13] + b''.join(children)))
        pos = de
    if configs != 1:
        raise ValueError('Expected exactly one AudioSpecificConfig')
    return payload[:4] + encode_descriptor(3, payload[start:start+3] + b''.join(parts)) + payload[end:], selected_rate


def patch(data: bytes, tail_samples: int = 8) -> tuple[bytes, dict]:
    if tail_samples < 1:
        raise ValueError('Tail sample count must be positive')
    top = parse(data, 0, len(data))
    moovs = [b for b in top if b.kind == b'moov']
    mdats = [b for b in top if b.kind == b'mdat']
    if len(moovs) != 1 or not mdats:
        raise ValueError('Requires one moov and media data')
    if any(b.kind in {b'moof', b'mvex', b'sidx', b'mfra'} for b in walk(top)):
        raise ValueError('Fragmented/indexed MP4 is not supported')
    moov = moovs[0]
    audio = [t for t in moov.children or [] if t.kind == b'trak'
             and child(child(t, b'mdia'), b'hdlr').payload[8:12] == b'soun']
    if len(audio) != 1:
        raise ValueError('Requires exactly one audio track')
    stbl = child(child(child(audio[0], b'mdia'), b'minf'), b'stbl')
    if any(b.kind == b'stz2' for b in stbl.children or []):
        raise ValueError('Supply a clean source without STZ2 patches')
    sd = child(stbl, b'stsd')
    p = sd.payload
    if len(p) < 44 or p[:4] != bytes(4) or struct.unpack_from('>I', p, 4)[0] != 1:
        raise ValueError('Requires one version-0 sample description')
    entry = p[8:]
    if entry[4:8] != b'mp4a' or struct.unpack_from('>I', entry)[0] != len(entry) or entry[16:18] != bytes(2):
        raise ValueError('Requires version-0 unencrypted mp4a')
    ext = parse(entry, 36, len(entry))
    esds = [b for b in ext if b.kind == b'esds']
    if len(esds) != 1 or any(b.kind == b'wave' for b in ext):
        raise ValueError('Requires a direct ESDS and no wave patch')
    esds[0].payload, rate = replace_config(esds[0].payload)
    new_entry = bytearray(entry[:36] + b''.join(b.encode() for b in ext))
    struct.pack_into('>I', new_entry, 0, len(new_entry))
    sd.payload = p[:4] + struct.pack('>I', 2) + entry + new_entry
    # Preserve sample sizes; only choose a different description for later chunks.
    sizes = child(stbl, b'stsz').payload
    if len(sizes) < 12:
        raise ValueError('Truncated sample-size table')
    fixed_size, sample_count = struct.unpack_from('>II', sizes, 4)
    if sample_count < 2 or len(sizes) != (12 if fixed_size else 12 + 4 * sample_count):
        raise ValueError('Invalid audio sample-size table')
    offsets_box = next((b for b in stbl.children or [] if b.kind in {b'stco', b'co64'}), None)
    if offsets_box is None or len(offsets_box.payload) < 8:
        raise ValueError('Missing audio chunk offsets')
    chunk_count = struct.unpack_from('>I', offsets_box.payload, 4)[0]
    sc = child(stbl, b'stsc')
    sp = sc.payload
    if len(sp) < 8:
        raise ValueError('Truncated sample-to-chunk table')
    n = struct.unpack_from('>I', sp, 4)[0]
    if not n or len(sp) != 8 + 12 * n:
        raise ValueError('Invalid sample-to-chunk table')
    runs = [struct.unpack_from('>III', sp, 8 + i * 12) for i in range(n)]
    if runs[0][0] != 1 or any(v[1] == 0 or v[2] != 1 for v in runs):
        raise ValueError('Expected chunks referencing the original description 1')
    if any(a[0] >= b[0] for a, b in zip(runs, runs[1:])) or runs[-1][0] > chunk_count:
        raise ValueError('Invalid chunk run order')
    # Split audio chunk indexing into one sample per chunk without moving
    # or rewriting any AAC packet bytes. This allows the switch to begin
    # inside a large original chunk that also contains real audio.
    sample_lengths = ([fixed_size] * sample_count if fixed_size else
                      list(struct.unpack_from('>' + str(sample_count) + 'I', sizes, 12)))
    offset_width = 8 if offsets_box.kind == b'co64' else 4
    original_offsets = struct.unpack_from(
        '>' + str(chunk_count) + ('Q' if offset_width == 8 else 'I'),
        offsets_box.payload, 8)
    sample_offsets = []
    sample_index = 0
    run_index = 0
    for chunk in range(1, chunk_count + 1):
        while run_index + 1 < len(runs) and runs[run_index + 1][0] <= chunk:
            run_index += 1
        sample_offset = original_offsets[chunk - 1]
        for _ in range(runs[run_index][1]):
            if sample_index >= sample_count:
                raise ValueError('Audio chunk table exceeds sample count')
            sample_offsets.append(sample_offset)
            sample_offset += sample_lengths[sample_index]
            sample_index += 1
    if sample_index != sample_count:
        raise ValueError('Audio chunk table omits samples')
    offsets_box.payload = offsets_box.payload[:4] + struct.pack('>I', sample_count)
    offsets_box.payload += struct.pack(
        '>' + str(sample_count) + ('Q' if offset_width == 8 else 'I'), *sample_offsets)
    chunk_count = sample_count
    runs = [(1, 1, 1)]
    if tail_samples >= sample_count:
        raise ValueError('Tail sample count exceeds the audio track')
    cutoff = sample_count - tail_samples
    new_runs = []
    sample = current = 0
    switch_sample = None
    for chunk in range(1, chunk_count + 1):
        while current + 1 < len(runs) and runs[current + 1][0] <= chunk:
            current += 1
        per_chunk = runs[current][1]
        description = 2 if sample >= cutoff else 1
        if description == 2 and switch_sample is None:
            switch_sample = sample
        if not new_runs or new_runs[-1][1:] != (per_chunk, description):
            new_runs.append((chunk, per_chunk, description))
        sample += per_chunk
    if sample != sample_count or switch_sample is None:
        raise ValueError('Audio chunks do not support this description switch')
    sc.payload = sp[:4] + struct.pack('>I', len(new_runs))
    sc.payload += b''.join(struct.pack('>III', *row) for row in new_runs)
    mdhd = child(child(audio[0], b'mdia'), b'mdhd').payload
    if len(mdhd) < 24 or mdhd[0] not in (0, 1):
        raise ValueError('Unsupported media header')
    rate_offset = 20 if mdhd[0] == 1 else 12
    if len(mdhd) < rate_offset + 4:
        raise ValueError('Truncated media timescale')
    timescale = struct.unpack_from('>I', mdhd, rate_offset)[0]
    if timescale == 0:
        raise ValueError('Invalid audio timescale')
    timing = child(stbl, b'stts').payload
    if len(timing) < 8:
        raise ValueError('Truncated timing table')
    nt = struct.unpack_from('>I', timing, 4)[0]
    if len(timing) != 8 + nt * 8:
        raise ValueError('Invalid timing table')
    remaining = switch_sample
    switch_ticks = timed_samples = 0
    for i in range(nt):
        count, delta = struct.unpack_from('>II', timing, 8 + i * 8)
        timed_samples += count
        take = min(count, remaining)
        switch_ticks += take * delta
        remaining -= take
    if remaining or timed_samples != sample_count:
        raise ValueError('Audio timing and size tables disagree')
    records = []
    for box in walk([moov]):
        if box.kind not in {b'stco', b'co64'}:
            continue
        payload = box.payload
        if len(payload) < 8:
            raise ValueError('Truncated chunk table')
        count = struct.unpack_from('>I', payload, 4)[0]
        fmt = 'Q' if box.kind == b'co64' else 'I'
        width = 8 if fmt == 'Q' else 4
        if len(payload) != 8 + count * width:
            raise ValueError('Invalid chunk table size')
        values = struct.unpack_from('>' + str(count) + fmt, payload, 8)
        if any(not any(md.start + md.header <= v < md.start + md.size for md in mdats) for v in values):
            raise ValueError('Chunk offset outside media data')
        records.append((box, box.kind, payload[:8], values))
    if not records:
        raise ValueError('Missing chunk tables')
    old_end = moov.start + moov.size
    for _ in range(len(records) + 3):
        shift = len(moov.encode()) - moov.size
        for box, kind, head, values in records:
            values = [v + shift if v >= old_end else v for v in values]
            if any(v < 0 or v > 0xffffffffffffffff for v in values):
                raise ValueError('Chunk offset overflow')
            wide = kind == b'co64' or max(values, default=0) > 0xffffffff
            box.kind = b'co64' if wide else b'stco'
            box.payload = head + struct.pack('>' + str(len(values)) + ('Q' if wide else 'I'), *values)
        if len(moov.encode()) - moov.size == shift:
            break
    else:
        raise ValueError('Chunk offsets did not stabilize')
    result = data[:moov.start] + moov.encode() + data[old_end:]
    output_boxes = parse(result, 0, len(result))
    if [b.payload for b in output_boxes if b.kind == b'mdat'] != [b.payload for b in mdats]:
        raise ValueError('Media data changed unexpectedly')
    return result, {'audio_tracks': 1, 'sample_descriptions': 2,
                    'channel_count': 2, 'transition': 'stereo -> LFE+LFE2 (audio tail only)',
                    'requested_tail_samples': tail_samples,
                    'switch_at_audio_sample': switch_sample,
                    'switch_approx_seconds': switch_ticks / timescale,
                    'second_asc': pce_asc(rate).hex(),
                    'moov_size_delta': shift, 'media_reencoded': False,
                    'added_samples': 0, 'media_data_unchanged': True}


def _is_audio(trak):
    return child(child(trak, b'mdia'), b'hdlr').payload[8:12] == b'soun'


def _stbl(trak):
    return child(child(child(trak, b'mdia'), b'minf'), b'stbl')


def _set_track_id(trak, tid):
    header = child(trak, b'tkhd')
    payload = bytearray(header.payload)
    off = 20 if payload[0] == 1 else 12
    struct.pack_into('>I', payload, off, tid)
    header.payload = bytes(payload)


def _make_clean(trak):
    """Reduce a duplicated LFE track back to a single clean stereo description."""
    table = _stbl(trak)
    sd = child(table, b'stsd')
    pl = sd.payload
    if struct.unpack_from('>I', pl, 4)[0] != 2:
        raise ValueError('Expected two sample descriptions to clean')
    first_size = struct.unpack_from('>I', pl, 8)[0]
    sd.payload = pl[:4] + struct.pack('>I', 1) + pl[8:8 + first_size]
    sc = child(table, b'stsc')
    sc.payload = sc.payload[:4] + struct.pack('>IIII', 1, 1, 1, 1)


def add_clean_second_track(data: bytes) -> bytes:
    """Duplicate the (LFE-patched) audio track and make the copy a normal track."""
    boxes = parse(data, 0, len(data))
    moov = next(b for b in boxes if b.kind == b'moov')
    mdats = [b for b in boxes if b.kind == b'mdat']
    audio = [t for t in moov.children if t.kind == b'trak' and _is_audio(t)]
    if len(audio) != 1:
        raise ValueError('Requires exactly one audio track')
    original = audio[0]
    duplicate = copy.deepcopy(original)
    _make_clean(duplicate)
    mvhd = child(moov, b'mvhd')
    mp = bytearray(mvhd.payload)
    nid_off = 96 if mp[0] == 0 else 108
    next_id = struct.unpack_from('>I', mp, nid_off)[0]
    _set_track_id(duplicate, next_id)
    struct.pack_into('>I', mp, nid_off, next_id + 1)
    mvhd.payload = bytes(mp)
    moov.children.insert(moov.children.index(original) + 1, duplicate)
    records = []
    for box in walk([moov]):
        if box.kind in (b'stco', b'co64'):
            cnt = struct.unpack_from('>I', box.payload, 4)[0]
            fmt = 'Q' if box.kind == b'co64' else 'I'
            records.append([box, fmt, list(struct.unpack_from('>%d%s' % (cnt, fmt), box.payload, 8))])
    old_end = moov.start + moov.size
    for _ in range(len(records) + 4):
        growth = len(moov.encode()) - moov.size
        for box, fmt, vals in records:
            shifted = [v + growth if v >= old_end else v for v in vals]
            box.payload = box.payload[:8] + struct.pack('>%d%s' % (len(shifted), fmt), *shifted)
        if len(moov.encode()) - moov.size == growth:
            break
    else:
        raise ValueError('Chunk offsets did not stabilize')
    out = data[:moov.start] + moov.encode() + data[old_end:]
    if [b.payload for b in parse(out, 0, len(out)) if b.kind == b'mdat'] != [b.payload for b in mdats]:
        raise ValueError('Media data changed unexpectedly')
    return out


def build_no_encoder(src, dst):
    """Server compatibility wrapper: LFE first track + a normal second track."""
    lfe, _info = patch(Path(src).read_bytes())
    Path(dst).write_bytes(add_clean_second_track(lfe))


def main() -> None:
    parser = argparse.ArgumentParser(description='LFE first audio track + normal second audio track')
    parser.add_argument('input', type=Path)
    parser.add_argument('output', type=Path, nargs='?', help='default: <input>_lfe2.mp4')
    parser.add_argument('--tail-samples', type=int, default=8)
    args = parser.parse_args()
    target = args.output or args.input.with_name(args.input.stem + '_lfe2.mp4')
    try:
        lfe, _info = patch(args.input.read_bytes(), tail_samples=args.tail_samples)
        result = add_clean_second_track(lfe)
        with target.open('xb') as handle:  # never overwrites an existing file
            handle.write(result)
    except (OSError, ValueError, struct.error) as exc:
        parser.exit(1, f'Error: {exc}\n')
    print(f'OK: {target}')


if __name__ == '__main__':
    main()
