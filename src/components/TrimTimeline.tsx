import React, { useRef, useState } from 'react';

interface TrimTimelineProps {
  durationSec: number | null | undefined;
  trimStart: string;
  trimEnd: string;
  onChange: (nextStart: string, nextEnd: string) => void;
}

export function parseTimestamp(raw: string): number | null {
  const clean = raw.trim();
  if (!clean) return null;
  if (/^\d+(\.\d+)?$/.test(clean)) {
    const n = parseFloat(clean);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const parts = clean.split(':').map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

export function formatTimestamp(sec: number): string {
  const clamped = Math.max(0, Math.round(sec));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const TrimTimeline: React.FC<TrimTimelineProps> = ({
  durationSec,
  trimStart,
  trimEnd,
  onChange,
}) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<'in' | 'out' | null>(null);

  const hasDuration = Boolean(durationSec && Number.isFinite(durationSec) && durationSec > 0);
  const total = hasDuration ? (durationSec as number) : 0;
  const minGap = hasDuration ? Math.min(1, total) : 1;

  const parsedStart = parseTimestamp(trimStart) ?? 0;
  const parsedEnd = parseTimestamp(trimEnd) ?? (hasDuration ? Math.min(15, total) : 15);

  const startSec = hasDuration ? Math.max(0, Math.min(parsedStart, total - minGap)) : Math.max(0, parsedStart);
  const endSec = hasDuration ? Math.max(startSec + minGap, Math.min(parsedEnd, total)) : Math.max(startSec + 1, parsedEnd);

  const leftPct = hasDuration ? (startSec / total) * 100 : 0;
  const widthPct = hasDuration ? Math.max(0, ((endSec - startSec) / total) * 100) : 0;
  const selectedSpan = Math.max(0, endSec - startSec);

  const commitSeconds = (nextStart: number, nextEnd: number) => {
    const s = hasDuration ? Math.max(0, Math.min(nextStart, total - minGap)) : Math.max(0, nextStart);
    const e = hasDuration ? Math.max(s + minGap, Math.min(nextEnd, total)) : Math.max(s + 1, nextEnd);
    onChange(formatTimestamp(s), formatTimestamp(e));
  };

  const clientXToSeconds = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || !hasDuration) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return ratio * total;
  };

  const handlePointerDownTrack = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!hasDuration) return;
    const clickedSec = clientXToSeconds(e.clientX);
    const target = Math.abs(clickedSec - startSec) <= Math.abs(clickedSec - endSec) ? 'in' : 'out';
    setDragging(target);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (target === 'in') {
      commitSeconds(Math.min(clickedSec, endSec - minGap), endSec);
    } else {
      commitSeconds(startSec, Math.max(clickedSec, startSec + minGap));
    }
  };

  const handlePointerMoveTrack = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || !hasDuration) return;
    const sec = clientXToSeconds(e.clientX);
    if (dragging === 'in') {
      commitSeconds(Math.min(sec, endSec - minGap), endSec);
    } else {
      commitSeconds(startSec, Math.max(sec, startSec + minGap));
    }
  };

  const handleThumbKey = (which: 'in' | 'out', e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!hasDuration) return;
    const step = e.shiftKey ? 5 : 1;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (which === 'in') commitSeconds(startSec - step, endSec);
      else commitSeconds(startSec, endSec - step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (which === 'in') commitSeconds(startSec + step, endSec);
      else commitSeconds(startSec, endSec + step);
    }
  };

  return (
    <div className="rq-trim-box">
      <div className="rq-trim-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '11px', fontWeight: 600, letterSpacing: '0.06em', color: 'var(--ink-secondary)' }}>
            CLIP SELECTION
          </span>
          <span className="rq-trim-badge">{selectedSpan.toFixed(0)}s selected</span>
        </div>

        <div className="rq-trim-quick">
          <button
            type="button"
            className="rq-trim-quick-btn"
            onClick={() => commitSeconds(startSec, endSec - 1)}
            title="Shorten end by 1s"
          >
            -1s
          </button>
          <button
            type="button"
            className="rq-trim-quick-btn"
            onClick={() => commitSeconds(startSec, endSec + 1)}
            title="Extend end by 1s"
          >
            +1s
          </button>
          <button
            type="button"
            className="rq-trim-quick-btn"
            onClick={() =>
              hasDuration
                ? commitSeconds(0, total)
                : onChange('00:00', '00:15')
            }
          >
            Reset
          </button>
        </div>
      </div>

      {hasDuration ? (
        <div
          ref={trackRef}
          className="rq-trim-track-wrap"
          onPointerDown={handlePointerDownTrack}
          onPointerMove={handlePointerMoveTrack}
          onPointerUp={() => setDragging(null)}
          onPointerCancel={() => setDragging(null)}
        >
          <div className="rq-trim-rail">
            <div
              className="rq-trim-range"
              style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
            />
            <div
              role="slider"
              tabIndex={0}
              aria-label="Trim start"
              aria-valuemin={0}
              aria-valuemax={Math.round(total)}
              aria-valuenow={Math.round(startSec)}
              className={`rq-trim-thumb ${dragging === 'in' ? 'dragging' : ''}`}
              style={{ left: `${leftPct}%` }}
              onPointerDown={(e) => {
                e.stopPropagation();
                setDragging('in');
                trackRef.current?.setPointerCapture(e.pointerId);
              }}
              onKeyDown={(e) => handleThumbKey('in', e)}
            />
            <div
              role="slider"
              tabIndex={0}
              aria-label="Trim end"
              aria-valuemin={0}
              aria-valuemax={Math.round(total)}
              aria-valuenow={Math.round(endSec)}
              className={`rq-trim-thumb ${dragging === 'out' ? 'dragging' : ''}`}
              style={{ left: `${leftPct + widthPct}%` }}
              onPointerDown={(e) => {
                e.stopPropagation();
                setDragging('out');
                trackRef.current?.setPointerCapture(e.pointerId);
              }}
              onKeyDown={(e) => handleThumbKey('out', e)}
            />
          </div>
        </div>
      ) : (
        <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
          Click Inspect above to unlock the interactive scrub timeline
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
        <div>
          <div style={{ fontSize: '10.5px', color: 'var(--ink-muted)', marginBottom: '4px' }}>IN (MM:SS)</div>
          <input
            type="text"
            className="rq-input mono"
            style={{ height: '34px', fontSize: '12.5px' }}
            value={trimStart}
            onChange={(e) => onChange(e.target.value, trimEnd)}
            placeholder="00:00"
          />
        </div>
        <div>
          <div style={{ fontSize: '10.5px', color: 'var(--ink-muted)', marginBottom: '4px' }}>OUT (MM:SS)</div>
          <input
            type="text"
            className="rq-input mono"
            style={{ height: '34px', fontSize: '12.5px' }}
            value={trimEnd}
            onChange={(e) => onChange(trimStart, e.target.value)}
            placeholder="00:15"
          />
        </div>
      </div>
    </div>
  );
};
