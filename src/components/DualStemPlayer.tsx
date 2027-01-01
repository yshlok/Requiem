import React, { useCallback, useEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { FolderOpen, Pause, Play, RotateCcw, X } from 'lucide-react';
import { requiemApi } from '../api/tauri';

interface DualStemPlayerProps {
  vocalsPath?: string;
  instrumentalPath?: string;
  outputDir?: string;
  onClear?: () => void;
}

interface StemMediaHandle {
  audio: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  peaks: number[];
  durationSec: number;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec % 1) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function drawStaticWaveform(canvas: HTMLCanvasElement | null, peaks: number[] | null, color: string) {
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

function disposeStemHandle(handle: StemMediaHandle | null): void {
  if (!handle) return;
  try {
    handle.audio.pause();
    handle.audio.removeAttribute('src');
    handle.audio.load();
  } catch {}
  try {
    handle.source?.disconnect();
  } catch {}
  try {
    handle.gain?.disconnect();
  } catch {}
}

export const DualStemPlayer: React.FC<DualStemPlayerProps> = ({
  vocalsPath,
  instrumentalPath,
  outputDir,
  onClear,
}) => {
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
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
  const vocalStemRef = useRef<StemMediaHandle | null>(null);
  const instStemRef = useRef<StemMediaHandle | null>(null);

  const offsetRef = useRef(0);
  const rafRef = useRef<number | null>(null);

  const applyGains = useCallback(() => {
    const ctx = audioCtxRef.current;
    const vActive = solo === 'inst' ? false : solo === 'vocal' ? true : !vocalMute;
    const iActive = solo === 'vocal' ? false : solo === 'inst' ? true : !instMute;

    const applyOne = (handle: StemMediaHandle | null, targetGain: number) => {
      if (!handle) return;
      if (handle.gain && ctx) {
        handle.gain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.015);
      } else {
        handle.audio.muted = targetGain <= 0;
        handle.audio.volume = Math.max(0, Math.min(1, targetGain));
      }
    };

    applyOne(vocalStemRef.current, vActive ? vocalGain : 0);
    applyOne(instStemRef.current, iActive ? instGain : 0);
  }, [vocalGain, instGain, vocalMute, instMute, solo]);

  useEffect(() => {
    applyGains();
  }, [applyGains]);

  const pausePlayback = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    try {
      vocalStemRef.current?.audio.pause();
    } catch {}
    try {
      instStemRef.current?.audio.pause();
    } catch {}
  }, []);

  const updatePlayheadVisual = useCallback((timeSec: number, totalDur: number) => {
    const ratio = totalDur > 0 ? Math.min(1, Math.max(0, timeSec / totalDur)) : 0;
    const updateEl = (el: HTMLDivElement | null) => {
      if (!el || !el.parentElement) return;
      const w = el.parentElement.clientWidth;
      el.style.transform = `translate3d(${ratio * w}px, 0, 0)`;
    };
    updateEl(vocalPlayheadRef.current);
    updateEl(instPlayheadRef.current);
  }, []);

  const ensureWebAudio = useCallback((handle: StemMediaHandle) => {
    if (handle.source && handle.gain) return;
    try {
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        audioCtxRef.current = new AudioContext();
      }
      const ctx = audioCtxRef.current;
      const srcNode = ctx.createMediaElementSource(handle.audio);
      const gainNode = ctx.createGain();
      srcNode.connect(gainNode);
      gainNode.connect(ctx.destination);
      handle.audio.volume = 1;
      handle.audio.muted = false;
      handle.source = srcNode;
      handle.gain = gainNode;
    } catch {
      handle.source = null;
      handle.gain = null;
    }
  }, []);

  // Load waveform peaks via lightweight Rust scan + prepare streaming <audio> handles
  useEffect(() => {
    let cancelled = false;
    pausePlayback();
    disposeStemHandle(vocalStemRef.current);
    disposeStemHandle(instStemRef.current);
    vocalStemRef.current = null;
    instStemRef.current = null;
    setIsPlaying(false);
    setCurrentTime(0);
    setLoadError(null);
    offsetRef.current = 0;

    if (!vocalsPath && !instrumentalPath) {
      setDuration(0);
      drawStaticWaveform(vocalCanvasRef.current, null, '#FFFFFF');
      drawStaticWaveform(instCanvasRef.current, null, '#7A7A7A');
      updatePlayheadVisual(0, 0);
      return;
    }

    const loadStem = async (p?: string): Promise<StemMediaHandle | null> => {
      if (!p) return null;
      const wf = await requiemApi.media.getAudioWaveform(p, 160);
      if (cancelled) return null;
      const audio = new Audio();
      audio.crossOrigin = 'anonymous';
      audio.preload = 'metadata';
      audio.src = convertFileSrc(p);
      return {
        audio,
        source: null,
        gain: null,
        peaks: wf.peaks,
        durationSec: wf.durationSec,
      };
    };

    const load = async () => {
      setLoading(true);
      try {
        const [vRes, iRes] = await Promise.allSettled([
          loadStem(vocalsPath),
          loadStem(instrumentalPath),
        ]);

        const vStem = vRes.status === 'fulfilled' ? vRes.value : null;
        const iStem = iRes.status === 'fulfilled' ? iRes.value : null;

        if (cancelled) {
          disposeStemHandle(vStem);
          disposeStemHandle(iStem);
          return;
        }

        if (!vStem && !iStem) {
          setDuration(0);
          setLoadError('Audio stem file is missing or unreadable on disk.');
          drawStaticWaveform(vocalCanvasRef.current, null, '#FFFFFF');
          drawStaticWaveform(instCanvasRef.current, null, '#7A7A7A');
          updatePlayheadVisual(0, 0);
          return;
        }

        vocalStemRef.current = vStem;
        instStemRef.current = iStem;

        const dur = Math.max(vStem?.durationSec ?? 0, iStem?.durationSec ?? 0);
        setDuration(dur);
        drawStaticWaveform(vocalCanvasRef.current, vStem?.peaks ?? null, '#FFFFFF');
        drawStaticWaveform(instCanvasRef.current, iStem?.peaks ?? null, '#7A7A7A');
        updatePlayheadVisual(0, dur);
      } catch {
        if (!cancelled) {
          setLoadError('Could not load stem waveforms.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();

    return () => {
      cancelled = true;
      pausePlayback();
      disposeStemHandle(vocalStemRef.current);
      disposeStemHandle(instStemRef.current);
      vocalStemRef.current = null;
      instStemRef.current = null;
    };
  }, [vocalsPath, instrumentalPath, pausePlayback, updatePlayheadVisual]);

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
      pausePlayback();
      disposeStemHandle(vocalStemRef.current);
      disposeStemHandle(instStemRef.current);
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        void audioCtxRef.current.close();
      }
    };
  }, [pausePlayback]);

  const startPlaybackAt = useCallback(
    async (startSec: number) => {
      const vStem = vocalStemRef.current;
      const iStem = instStemRef.current;
      if (!vStem && !iStem) return;

      pausePlayback();
      if (vStem) ensureWebAudio(vStem);
      if (iStem) ensureWebAudio(iStem);
      if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
        try {
          await audioCtxRef.current.resume();
        } catch {}
      }
      applyGains();

      const clamped = Math.max(0, Math.min(startSec, duration));
      offsetRef.current = clamped;

      const seekAudio = (handle: StemMediaHandle | null, sec: number) => {
        if (!handle) return;
        const el = handle.audio;
        const maxT = Number.isFinite(el.duration) && el.duration > 0 ? Math.min(sec, el.duration) : sec;
        if (el.readyState >= 1) {
          try {
            el.currentTime = maxT;
          } catch {}
        } else {
          const onMeta = () => {
            try {
              const target = Number.isFinite(el.duration) && el.duration > 0 ? Math.min(sec, el.duration) : sec;
              el.currentTime = target;
            } catch {}
          };
          el.addEventListener('loadedmetadata', onMeta, { once: true });
        }
      };

      seekAudio(vStem, clamped);
      seekAudio(iStem, clamped);

      try {
        await Promise.all([vStem?.audio.play(), iStem?.audio.play()]);
      } catch {
        setLoadError('Audio stem could not be played in WebView.');
        setIsPlaying(false);
        return;
      }

      setLoadError(null);
      setIsPlaying(true);

      const tick = () => {
        const primary = vStem?.audio || iStem?.audio;
        if (!primary) return;

        const vDone = !vStem || vStem.audio.ended;
        const iDone = !iStem || iStem.audio.ended;
        const t = Number.isFinite(primary.currentTime) ? primary.currentTime : offsetRef.current;

        if ((vDone && iDone) || (duration > 0 && t >= duration - 0.02 && vDone && iDone)) {
          pausePlayback();
          seekAudio(vStem, 0);
          seekAudio(iStem, 0);
          offsetRef.current = 0;
          setCurrentTime(0);
          setIsPlaying(false);
          updatePlayheadVisual(0, duration);
          return;
        }

        if (vStem && iStem && !vStem.audio.paused && !iStem.audio.paused && !iStem.audio.ended) {
          if (Math.abs(iStem.audio.currentTime - t) > 0.05) {
            try {
              iStem.audio.currentTime = t;
            } catch {}
          }
        }

        offsetRef.current = t;
        setCurrentTime(t);
        updatePlayheadVisual(t, duration);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [applyGains, duration, ensureWebAudio, pausePlayback, updatePlayheadVisual]
  );

  const togglePlay = useCallback(() => {
    if (!vocalStemRef.current && !instStemRef.current) return;
    if (isPlaying) {
      pausePlayback();
      setIsPlaying(false);
    } else {
      void startPlaybackAt(offsetRef.current);
    }
  }, [isPlaying, startPlaybackAt, pausePlayback]);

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
      if (vocalStemRef.current && vocalStemRef.current.audio.readyState >= 1) {
        vocalStemRef.current.audio.currentTime = 0;
      }
      if (instStemRef.current && instStemRef.current.audio.readyState >= 1) {
        instStemRef.current.audio.currentTime = 0;
      }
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
    } else {
      if (vocalStemRef.current && vocalStemRef.current.audio.readyState >= 1) {
        vocalStemRef.current.audio.currentTime = nextSec;
      }
      if (instStemRef.current && instStemRef.current.audio.readyState >= 1) {
        instStemRef.current.audio.currentTime = nextSec;
      }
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
  const canPlay = Boolean((vocalStemRef.current || instStemRef.current) && !loading && !loadError);

  return (
    <section className="rq-card" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <button
            type="button"
            className="rq-btn-cta"
            style={{ width: '38px', height: '38px', padding: 0, borderRadius: '9999px' }}
            disabled={!canPlay}
            onClick={togglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <Pause size={15} fill="#050505" /> : <Play size={15} fill="#050505" style={{ marginLeft: '2px' }} />}
          </button>

          <button
            type="button"
            className="rq-btn-ghost"
            style={{ width: '34px', height: '34px', padding: 0 }}
            disabled={!canPlay}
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
              {loading
                ? 'Analyzing waveforms...'
                : loadError
                  ? loadError
                  : `${formatTime(currentTime)} / ${formatTime(duration)}`}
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
          {hasAnyStem && onClear && (
            <button
              type="button"
              className="rq-btn-ghost"
              style={{ height: '32px', padding: '0 10px' }}
              onClick={onClear}
              title="Unload loaded stems"
            >
              <X size={13} />
              <span>Clear</span>
            </button>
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
