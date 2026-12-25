import React, { useEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';

interface VideoPreviewPlayerProps {
  filePath: string;
  fps?: number | null;
  duration?: number;
  codec?: string;
}

function isLikelyWebViewPlayable(filePath: string, codec?: string): boolean {
  const lowerPath = filePath.toLowerCase();
  const extOk = lowerPath.endsWith('.mp4') || lowerPath.endsWith('.m4v') || lowerPath.endsWith('.webm');
  if (!extOk) return false;
  const c = (codec || '').toUpperCase();
  if (!c) return true;
  return c.includes('H264') || c.includes('AVC') || c.includes('VP8') || c.includes('VP9') || c.includes('AV1');
}

function formatTimecode(sec: number): string {
  if (!sec || !Number.isFinite(sec) || sec < 0) return '00:00.00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec - Math.floor(sec)) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export const VideoPreviewPlayer: React.FC<VideoPreviewPlayerProps> = ({
  filePath,
  fps,
  duration = 0,
  codec,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [srcUrl, setSrcUrl] = useState<string>('');
  const [preparing, setPreparing] = useState(false);
  const [proxyTried, setProxyTried] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [zoomFit, setZoomFit] = useState<'contain' | 'cover'>('contain');
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(duration || 0);

  const effectiveFps = fps && fps > 0.1 ? fps : 60;
  const effectiveDur = videoDuration > 0 ? videoDuration : duration;

  const buildProxy = async (pathToConvert: string, cancelledRef: { cancelled: boolean }) => {
    setPreparing(true);
    setPreviewError(null);
    setProxyTried(true);
    try {
      const proxyPath = await requiemApi.media.prepareVideoPreview(pathToConvert);
      if (!cancelledRef.cancelled) {
        setSrcUrl(convertFileSrc(proxyPath));
      }
    } catch (e) {
      if (!cancelledRef.cancelled) {
        setPreviewError(typeof e === 'string' ? e : 'Could not prepare preview stream.');
      }
    } finally {
      if (!cancelledRef.cancelled) {
        setPreparing(false);
      }
    }
  };

  useEffect(() => {
    const token = { cancelled: false };
    setPlaying(false);
    setCurrentTime(0);
    setVideoDuration(duration || 0);
    setPreviewError(null);

    if (!filePath) {
      setSrcUrl('');
      setPreparing(false);
      return;
    }

    if (isLikelyWebViewPlayable(filePath, codec)) {
      setProxyTried(false);
      setPreparing(false);
      setSrcUrl(convertFileSrc(filePath));
    } else {
      setSrcUrl('');
      void buildProxy(filePath, token);
    }

    return () => {
      token.cancelled = true;
    };
  }, [filePath, codec]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || !srcUrl) return;
    if (v.paused) {
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const stepFrame = (dir: -1 | 1) => {
    const v = videoRef.current;
    if (!v || !srcUrl) return;
    if (!v.paused) v.pause();
    const step = 1 / effectiveFps;
    const target = Math.max(0, Math.min(effectiveDur || v.duration || 0, v.currentTime + dir * step));
    v.currentTime = target;
    setCurrentTime(target);
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value);
    const v = videoRef.current;
    if (v) {
      v.currentTime = val;
    }
    setCurrentTime(val);
  };

  const totalFrames = effectiveDur > 0 ? Math.max(1, Math.round(effectiveDur * effectiveFps)) : 0;
  const curFrame = Math.min(totalFrames, Math.max(0, Math.round(currentTime * effectiveFps)));
  const progressRatio = effectiveDur > 0 ? Math.min(1, currentTime / effectiveDur) : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div className="rq-preview-stage" style={{ position: 'relative' }}>
        {srcUrl ? (
          <video
            ref={videoRef}
            key={srcUrl}
            src={srcUrl}
            muted={muted}
            playsInline
            preload="auto"
            onClick={togglePlay}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setVideoDuration(d);
            }}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onError={() => {
              if (!proxyTried && filePath) {
                const token = { cancelled: false };
                void buildProxy(filePath, token);
              } else {
                setPreviewError('Preview decode unavailable for this stream.');
              }
            }}
            style={{
              width: '100%',
              height: '100%',
              objectFit: zoomFit,
              cursor: 'pointer',
              backgroundColor: '#000000',
            }}
          />
        ) : (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              color: 'var(--ink-secondary)',
              fontSize: '12px',
            }}
          >
            <span>
              {previewError
                ? previewError
                : preparing
                  ? 'Preparing playable preview proxy...'
                  : 'Loading preview...'}
            </span>
          </div>
        )}

        {/* Top-Right Subtle Viewport Mode Controls */}
        {srcUrl && (
          <div
            style={{
              position: 'absolute',
              top: '8px',
              right: '8px',
              display: 'flex',
              gap: '4px',
            }}
          >
            <button
              type="button"
              onClick={() => setZoomFit((z) => (z === 'contain' ? 'cover' : 'contain'))}
              title={zoomFit === 'contain' ? 'Fill Viewport' : 'Fit Frame'}
              style={{
                backgroundColor: 'rgba(0,0,0,0.68)',
                color: 'var(--ink-primary)',
                borderRadius: '6px',
                padding: '4px 7px',
                fontSize: '10.5px',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
              }}
              className="mono"
            >
              {zoomFit === 'contain' ? <Maximize2 size={11} /> : <Minimize2 size={11} />}
              <span>{zoomFit === 'contain' ? 'FIT' : 'FILL'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Advanced Transport & Frame-Step Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          backgroundColor: 'var(--bg-rail)',
          borderRadius: '8px',
          padding: '6px 10px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '3px', flexShrink: 0 }}>
          <button
            type="button"
            className="rq-btn-ghost"
            style={{ height: '26px', width: '26px', padding: 0 }}
            onClick={() => stepFrame(-1)}
            disabled={!srcUrl}
            title="Previous frame"
            aria-label="Previous frame"
          >
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            className="rq-btn-ghost"
            style={{
              height: '26px',
              width: '28px',
              padding: 0,
              backgroundColor: 'var(--bg-active)',
              color: 'var(--ink-primary)',
            }}
            onClick={togglePlay}
            disabled={!srcUrl}
            title={playing ? 'Pause' : 'Play'}
            aria-label={playing ? 'Pause' : 'Play'}
          >
            {playing ? <Pause size={12} /> : <Play size={12} />}
          </button>
          <button
            type="button"
            className="rq-btn-ghost"
            style={{ height: '26px', width: '26px', padding: 0 }}
            onClick={() => stepFrame(1)}
            disabled={!srcUrl}
            title="Next frame"
            aria-label="Next frame"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        <input
          type="range"
          min={0}
          max={effectiveDur || 1}
          step={1 / effectiveFps}
          value={Math.min(currentTime, effectiveDur || 1)}
          disabled={!srcUrl || effectiveDur <= 0}
          onChange={handleSeek}
          aria-label="Seek video preview"
          className="rq-slider"
          style={{
            flex: 1,
            background: `linear-gradient(to right, #ffffff ${progressRatio * 100}%, #272727 ${progressRatio * 100}%)`,
          }}
        />

        <span
          className="mono"
          style={{
            fontSize: '10.5px',
            color: 'var(--ink-secondary)',
            flexShrink: 0,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {formatTimecode(currentTime)} · F{curFrame}
          {totalFrames > 0 ? `/${totalFrames}` : ''}
        </span>

        <button
          type="button"
          className="rq-btn-ghost"
          style={{ height: '26px', width: '26px', padding: 0, flexShrink: 0 }}
          onClick={() => setMuted((m) => !m)}
          disabled={!srcUrl}
          title={muted ? 'Unmute' : 'Mute'}
          aria-label={muted ? 'Unmute' : 'Mute'}
        >
          {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </button>
      </div>
    </div>
  );
};
