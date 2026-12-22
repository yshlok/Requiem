import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FolderOpen, Pause, Play, RotateCcw } from 'lucide-react';
import { requiemApi } from '../api/tauri';

interface DualStemPlayerProps {
  vocalsPath?: string;
  instrumentalPath?: string;
  outputDir?: string;
}

interface DecodedStem {
  buffer: AudioBuffer;
  peaks: Float32Array;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec % 1) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function computePeaks(buffer: AudioBuffer, bars = 160): Float32Array {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const peaks = new Float32Array(bars);
  const blockSize = Math.max(1, Math.floor(ch0.length / bars));

  let globalMax = 0.001;
  for (let i = 0; i < bars; i++) {
    const start = i * blockSize;
    const end = Math.min(ch0.length, start + blockSize);
    let maxVal = 0;
    const step = Math.max(1, Math.floor((end - start) / 64));
    for (let j = start; j < end; j += step) {
      const v = Math.max(Math.abs(ch0[j] || 0), Math.abs(ch1[j] || 0));
      if (v > maxVal) maxVal = v;
    }
    peaks[i] = maxVal;
    if (maxVal > globalMax) globalMax = maxVal;
  }

  for (let i = 0; i < bars; i++) {
    peaks[i] = Math.min(1, peaks[i] / globalMax);
  }
  return peaks;
}

function drawStaticWaveform(canvas: HTMLCanvasElement | null, peaks: Float32Array | null, color: string) {
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = canvas.clientWidth || 640;
  const height = canvas.clientHeight || 76;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  // Subtle center baseline
  ctx.fillStyle = '#242424';
  ctx.fillRect(0, Math.floor(height / 2), width, 1);

  if (!peaks || peaks.length === 0) return;

  const bars = peaks.length;
  const slot = width / bars;
  const barWidth = Math.max(1.5, Math.min(3, slot * 0.62));
  const mid = height / 2;
  const maxHalf = height * 0.42;

  ctx.fillStyle = color;
  for (let i = 0; i < bars; i++) {
    const h = Math.max(2, peaks[i] * maxHalf * 2);
    const x = i * slot + (slot - barWidth) * 0.5;
    const y = mid - h / 2;
    ctx.fillRect(x, y, barWidth, h);
  }
}

export const DualStemPlayer: React.FC<DualStemPlayerProps> = ({
  vocalsPath,
  instrumentalPath,
  outputDir,
}) => {
  const [loading, setLoading] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);

  const [vocalGain, setVocalGain] = useState(1);
  const [instGain, setInstGain] = useState(1);
  const [vocalMute, setVocalMute] = useState(false);
  const [instMute, setInstMute] = useState(false);
  const [solo, setSolo] = useState<'none' | 'vocal' | 'inst'>('none');
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);

  const vocalCanvasRef = useRef<HTMLCanvasElement>(null);
  const instCanvasRef = useRef<HTMLCanvasElement>(null);
  const vocalPlayheadRef = useRef<HTMLDivElement>(null);
  const instPlayheadRef = useRef<HTMLDivElement>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const vocalGainNodeRef = useRef<GainNode | null>(null);
  const instGainNodeRef = useRef<GainNode | null>(null);
  const vocalSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const instSrcRef = useRef<AudioBufferSourceNode | null>(null);

  const vocalStemRef = useRef<DecodedStem | null>(null);
  const instStemRef = useRef<DecodedStem | null>(null);

  const offsetRef = useRef(0);
  const startCtxTimeRef = useRef(0);
  const rafRef = useRef<number | null>(null);

  const applyGains = useCallback(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const vActive = solo === 'inst' ? false : solo === 'vocal' ? true : !vocalMute;
    const iActive = solo === 'vocal' ? false : solo === 'inst' ? true : !instMute;

    if (vocalGainNodeRef.current) {
      vocalGainNodeRef.current.gain.setTargetAtTime(vActive ? vocalGain : 0, ctx.currentTime, 0.015);
    }
    if (instGainNodeRef.current) {
      instGainNodeRef.current.gain.setTargetAtTime(iActive ? instGain : 0, ctx.currentTime, 0.015);
    }
  }, [vocalGain, instGain, vocalMute, instMute, solo]);

  useEffect(() => {
    applyGains();
  }, [applyGains]);

  const stopSources = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    try {
      vocalSrcRef.current?.stop();
    } catch {}
    try {
      instSrcRef.current?.stop();
    } catch {}
    vocalSrcRef.current = null;
    instSrcRef.current = null;
  }, []);

  const updatePlayheadVisual = useCallback(
    (timeSec: number, totalDur: number) => {
      const ratio = totalDur > 0 ? Math.min(1, Math.max(0, timeSec / totalDur)) : 0;
      const updateEl = (el: HTMLDivElement | null) => {
        if (!el || !el.parentElement) return;
        const w = el.parentElement.clientWidth;
        el.style.transform = `translate3d(${ratio * w}px, 0, 0)`;
      };
      updateEl(vocalPlayheadRef.current);
      updateEl(instPlayheadRef.current);
    },
    []
  );

  // Decode stems when paths change
  useEffect(() => {
    let cancelled = false;
    stopSources();
    setIsPlaying(false);
    setCurrentTime(0);
    offsetRef.current = 0;
    vocalStemRef.current = null;
    instStemRef.current = null;

    if (!vocalsPath && !instrumentalPath) {
      setDuration(0);
      drawStaticWaveform(vocalCanvasRef.current, null, '#FFFFFF');
      drawStaticWaveform(instCanvasRef.current, null, '#7A7A7A');
      return;
    }

    const load = async () => {
      setLoading(true);
      try {
        if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
          audioCtxRef.current = new AudioContext();
        }
        const ctx = audioCtxRef.current;

        const decode = async (p?: string): Promise<DecodedStem | null> => {
          if (!p) return null;
          const bytes = await requiemApi.media.readBytes(p);
          const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          const buffer = await ctx.decodeAudioData(ab);
          return { buffer, peaks: computePeaks(buffer, 160) };
        };

        const [vStem, iStem] = await Promise.all([decode(vocalsPath), decode(instrumentalPath)]);
        if (cancelled) return;

        vocalStemRef.current = vStem;
        instStemRef.current = iStem;

        const dur = Math.max(vStem?.buffer.duration ?? 0, iStem?.buffer.duration ?? 0);
        setDuration(dur);
        drawStaticWaveform(vocalCanvasRef.current, vStem?.peaks ?? null, '#FFFFFF');
        drawStaticWaveform(instCanvasRef.current, iStem?.peaks ?? null, '#7A7A7A');
        updatePlayheadVisual(0, dur);
      } catch {
        // Ignore decode errors for non-audio paths
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();

    return () => {
      cancelled = true;
      stopSources();
    };
  }, [vocalsPath, instrumentalPath, stopSources, updatePlayheadVisual]);

  // Redraw static waveforms cleanly on resize (zero idle polling)
  useEffect(() => {
    const redraw = () => {
      drawStaticWaveform(vocalCanvasRef.current, vocalStemRef.current?.peaks ?? null, '#FFFFFF');
      drawStaticWaveform(instCanvasRef.current, instStemRef.current?.peaks ?? null, '#7A7A7A');
      updatePlayheadVisual(offsetRef.current, duration);
    };
    const ro = new ResizeObserver(redraw);
    if (vocalCanvasRef.current) ro.observe(vocalCanvasRef.current);
    return () => ro.disconnect();
  }, [duration, updatePlayheadVisual]);

  useEffect(() => {
    return () => {
      stopSources();
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        void audioCtxRef.current.close();
      }
    };
  }, [stopSources]);

  const startPlaybackAt = useCallback(
    async (startSec: number) => {
      const ctx = audioCtxRef.current;
      if (!ctx || (!vocalStemRef.current && !instStemRef.current)) return;

      if (ctx.state === 'suspended') await ctx.resume();
      stopSources();

      const clamped = Math.max(0, Math.min(startSec, duration));
      offsetRef.current = clamped;
      startCtxTimeRef.current = ctx.currentTime;

      const vGain = ctx.createGain();
      const iGain = ctx.createGain();
      vGain.connect(ctx.destination);
      iGain.connect(ctx.destination);
      vocalGainNodeRef.current = vGain;
      instGainNodeRef.current = iGain;
      applyGains();

      if (vocalStemRef.current) {
        const s = ctx.createBufferSource();
        s.buffer = vocalStemRef.current.buffer;
        s.connect(vGain);
        s.start(0, clamped);
        vocalSrcRef.current = s;
      }

      if (instStemRef.current) {
        const s = ctx.createBufferSource();
        s.buffer = instStemRef.current.buffer;
        s.connect(iGain);
        s.start(0, clamped);
        instSrcRef.current = s;
      }

      setIsPlaying(true);

      const tick = () => {
        if (!audioCtxRef.current) return;
        const elapsed = clamped + (audioCtxRef.current.currentTime - startCtxTimeRef.current);
        if (elapsed >= duration) {
          stopSources();
          offsetRef.current = 0;
          setCurrentTime(0);
          setIsPlaying(false);
          updatePlayheadVisual(0, duration);
          return;
        }
        offsetRef.current = elapsed;
        setCurrentTime(elapsed);
        updatePlayheadVisual(elapsed, duration);
        rafRef.current = requestAnimationFrame(tick);
      };

      rafRef.current = requestAnimationFrame(tick);
    },
    [applyGains, duration, stopSources, updatePlayheadVisual]
  );

  const togglePlay = useCallback(() => {
    if (!vocalStemRef.current && !instStemRef.current) return;
    if (isPlaying) {
      stopSources();
      setIsPlaying(false);
    } else {
      void startPlaybackAt(offsetRef.current);
    }
  }, [isPlaying, startPlaybackAt, stopSources]);

  // Studio keyboard shortcuts: Space = Play/Pause, 1 = Solo Vocals, 2 = Solo Inst, 3 = Full Mix
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (!vocalsPath && !instrumentalPath) return;

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === '1' && vocalsPath) {
        setSolo((s) => (s === 'vocal' ? 'none' : 'vocal'));
      } else if (e.key === '2' && instrumentalPath) {
        setSolo((s) => (s === 'inst' ? 'none' : 'inst'));
      } else if (e.key === '3') {
        setSolo('none');
        setVocalMute(false);
        setInstMute(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlay, vocalsPath, instrumentalPath]);

  const rewind = () => {
    if (isPlaying) {
      void startPlaybackAt(0);
    } else {
      offsetRef.current = 0;
      setCurrentTime(0);
      updatePlayheadVisual(0, duration);
    }
  };

  const handleScrub = (e: React.MouseEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const nextSec = ratio * duration;
    offsetRef.current = nextSec;
    setCurrentTime(nextSec);
    updatePlayheadVisual(nextSec, duration);
    if (isPlaying) {
      void startPlaybackAt(nextSec);
    }
  };

  const handleWavePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    setHoverRatio(ratio);
  };

  const handleWavePointerLeave = () => {
    setHoverRatio(null);
  };

  const hasAnyStem = Boolean(vocalsPath || instrumentalPath);

  return (
    <section className="rq-card" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <button
            type="button"
            className="rq-btn-cta"
            style={{ width: '38px', height: '38px', padding: 0, borderRadius: '9999px' }}
            disabled={!hasAnyStem || loading}
            onClick={togglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <Pause size={15} fill="#050505" /> : <Play size={15} fill="#050505" style={{ marginLeft: '2px' }} />}
          </button>

          <button
            type="button"
            className="rq-btn-ghost"
            style={{ width: '34px', height: '34px', padding: 0 }}
            disabled={!hasAnyStem || loading}
            onClick={rewind}
            aria-label="Rewind to start"
          >
            <RotateCcw size={14} />
          </button>

          <div style={{ marginLeft: '4px' }}>
            <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--ink-primary)' }}>
              Synced Stem Inspector
            </div>
            <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
              {loading ? 'Decoding waveforms...' : `${formatTime(currentTime)} / ${formatTime(duration)}`}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {hasAnyStem && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginRight: '6px', color: 'var(--ink-muted)', fontSize: '11px' }}>
              <span className="rq-kbd">SPACE</span>
              <span>Play</span>
              <span className="rq-kbd">1</span>
              <span>Vocals</span>
              <span className="rq-kbd">2</span>
              <span>Inst</span>
              <span className="rq-kbd">3</span>
              <span>Mix</span>
            </div>
          )}
          {outputDir && (
            <button
              type="button"
              className="rq-btn-ghost"
              onClick={() => void requiemApi.fs.openFolder(outputDir)}
            >
              <FolderOpen size={14} />
              <span>Open Stems Folder</span>
            </button>
          )}
        </div>
      </div>

      <div className="rq-stem-lanes">
        {/* Vocals Lane */}
        <div className="rq-stem-row">
          <div className="rq-stem-controls">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: '11.5px', fontWeight: 600, letterSpacing: '0.06em', color: vocalsPath ? 'var(--ink-primary)' : 'var(--ink-muted)' }}>
                VOCALS
              </span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  className={`rq-mini-btn ${vocalMute ? 'active' : ''}`}
                  disabled={!vocalsPath}
                  onClick={() => setVocalMute((v) => !v)}
                  title="Mute Vocals"
                >
                  M
                </button>
                <button
                  type="button"
                  className={`rq-mini-btn ${solo === 'vocal' ? 'active' : ''}`}
                  disabled={!vocalsPath}
                  onClick={() => setSolo((s) => (s === 'vocal' ? 'none' : 'vocal'))}
                  title="Solo Vocals"
                >
                  S
                </button>
                {vocalsPath && (
                  <button
                    type="button"
                    className="rq-mini-btn"
                    onClick={() => void requiemApi.fs.revealFile(vocalsPath)}
                    title="Reveal Vocals file"
                  >
                    <FolderOpen size={11} />
                  </button>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.02}
                value={vocalGain}
                disabled={!vocalsPath}
                onChange={(e) => setVocalGain(parseFloat(e.target.value))}
                className="rq-slider"
                aria-label="Vocals gain"
              />
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)', width: '36px', textAlign: 'right' }}>
                {Math.round(vocalGain * 100)}%
              </span>
            </div>
          </div>

          <div
            className="rq-stem-wave-wrap"
            onClick={handleScrub}
            onPointerMove={handleWavePointerMove}
            onPointerLeave={handleWavePointerLeave}
          >
            <canvas ref={vocalCanvasRef} className="rq-stem-wave-canvas" />
            <div ref={vocalPlayheadRef} className="rq-playhead" />
            {hoverRatio !== null && duration > 0 && (
              <>
                <div className="rq-scrub-cursor" style={{ left: `${hoverRatio * 100}%` }} />
                <div
                  className="rq-scrub-tooltip"
                  style={{ left: `clamp(32px, ${hoverRatio * 100}%, calc(100% - 32px))` }}
                >
                  {formatTime(hoverRatio * duration)}
                </div>
              </>
            )}
            {!vocalsPath && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none', color: 'var(--ink-muted)', fontSize: '12px' }}>
                No vocal stem loaded
              </div>
            )}
          </div>
        </div>

        {/* Instrumental Lane */}
        <div className="rq-stem-row">
          <div className="rq-stem-controls">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: '11.5px', fontWeight: 600, letterSpacing: '0.06em', color: instrumentalPath ? 'var(--ink-primary)' : 'var(--ink-muted)' }}>
                INSTRUMENTAL
              </span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  className={`rq-mini-btn ${instMute ? 'active' : ''}`}
                  disabled={!instrumentalPath}
                  onClick={() => setInstMute((v) => !v)}
                  title="Mute Instrumental"
                >
                  M
                </button>
                <button
                  type="button"
                  className={`rq-mini-btn ${solo === 'inst' ? 'active' : ''}`}
                  disabled={!instrumentalPath}
                  onClick={() => setSolo((s) => (s === 'inst' ? 'none' : 'inst'))}
                  title="Solo Instrumental"
                >
                  S
                </button>
                {instrumentalPath && (
                  <button
                    type="button"
                    className="rq-mini-btn"
                    onClick={() => void requiemApi.fs.revealFile(instrumentalPath)}
                    title="Reveal Instrumental file"
                  >
                    <FolderOpen size={11} />
                  </button>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.02}
                value={instGain}
                disabled={!instrumentalPath}
                onChange={(e) => setInstGain(parseFloat(e.target.value))}
                className="rq-slider"
                aria-label="Instrumental gain"
              />
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)', width: '36px', textAlign: 'right' }}>
                {Math.round(instGain * 100)}%
              </span>
            </div>
          </div>

          <div
            className="rq-stem-wave-wrap"
            onClick={handleScrub}
            onPointerMove={handleWavePointerMove}
            onPointerLeave={handleWavePointerLeave}
          >
            <canvas ref={instCanvasRef} className="rq-stem-wave-canvas" />
            <div ref={instPlayheadRef} className="rq-playhead" />
            {hoverRatio !== null && duration > 0 && (
              <>
                <div className="rq-scrub-cursor" style={{ left: `${hoverRatio * 100}%` }} />
                <div
                  className="rq-scrub-tooltip"
                  style={{ left: `clamp(32px, ${hoverRatio * 100}%, calc(100% - 32px))` }}
                >
                  {formatTime(hoverRatio * duration)}
                </div>
              </>
            )}
            {!instrumentalPath && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none', color: 'var(--ink-muted)', fontSize: '12px' }}>
                No instrumental stem loaded
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
