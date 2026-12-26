import React, { useEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { Play, Volume2, VolumeX } from 'lucide-react';
import { requiemApi } from '../api/tauri';

interface VideoPreviewPlayerProps {
  filePath: string;
  remoteStreamUrl?: string;
  fps?: number | null;
  duration?: number;
  codec?: string;
  posterUrl?: string;
  statusNote?: string;
}

function isLikelyWebViewPlayable(filePath: string, codec?: string): boolean {
  const lowerPath = filePath.toLowerCase();
  const extOk = lowerPath.endsWith('.mp4') || lowerPath.endsWith('.m4v') || lowerPath.endsWith('.webm');
  if (!extOk) return false;
  const c = (codec || '').toUpperCase();
  if (!c) return true;
  return c.includes('H264') || c.includes('AVC') || c.includes('VP8') || c.includes('VP9') || c.includes('AV1');
}

function formatClock(sec: number): string {
  if (!sec || !Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const VideoPreviewPlayer: React.FC<VideoPreviewPlayerProps> = ({
  filePath,
  remoteStreamUrl,
  fps,
  duration = 0,
  codec,
  posterUrl,
  statusNote,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingResumeRef = useRef<{ time: number; play: boolean } | null>(null);
  const [srcUrl, setSrcUrl] = useState<string>('');
  const [usingRemote, setUsingRemote] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [proxyTried, setProxyTried] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(duration || 0);
  const [videoDim, setVideoDim] = useState<{ w: number; h: number } | null>(null);

  const effectiveFps = fps && fps > 0.1 ? fps : 60;
  const effectiveDur = videoDuration > 0 ? videoDuration : duration;
  const isVertical = Boolean(videoDim && videoDim.h > videoDim.w);

  const buildProxy = async (pathToConvert: string, cancelledRef: { cancelled: boolean }) => {
    setPreparing(true);
    setPreviewError(null);
    setProxyTried(true);
    try {
      const proxyPath = await requiemApi.media.prepareVideoPreview(pathToConvert);
      if (!cancelledRef.cancelled) {
        setUsingRemote(false);
        setSrcUrl(convertFileSrc(proxyPath));
      }
    } catch (e) {
      if (!cancelledRef.cancelled) {
        setPreviewError(typeof e === 'string' ? e : 'Preview unavailable.');
      }
    } finally {
      if (!cancelledRef.cancelled) {
        setPreparing(false);
      }
    }
  };

  useEffect(() => {
    const token = { cancelled: false };
    setPreviewError(null);

    if (filePath) {
      // Capture position if seamlessly upgrading from remote stream to local cache
      const curEl = videoRef.current;
      if (usingRemote && curEl && curEl.currentTime > 0.1) {
        pendingResumeRef.current = {
          time: curEl.currentTime,
          play: !curEl.paused,
        };
      }
      if (isLikelyWebViewPlayable(filePath, codec)) {
        setProxyTried(false);
        setPreparing(false);
        setUsingRemote(false);
        setSrcUrl(convertFileSrc(filePath));
      } else {
        setSrcUrl('');
        setUsingRemote(false);
        void buildProxy(filePath, token);
      }
      return () => {
        token.cancelled = true;
      };
    }

    if (remoteStreamUrl) {
      pendingResumeRef.current = null;
      setPlaying(false);
      setCurrentTime(0);
      setVideoDuration(duration || 0);
      setProxyTried(false);
      setPreparing(false);
      setUsingRemote(true);
      setSrcUrl(remoteStreamUrl);
      return () => {
        token.cancelled = true;
      };
    }

    pendingResumeRef.current = null;
    setPlaying(false);
    setCurrentTime(0);
    setVideoDuration(duration || 0);
    setVideoDim(null);
    setUsingRemote(false);
    setSrcUrl('');
    setPreparing(false);

    return () => {
      token.cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, remoteStreamUrl, codec]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || !srcUrl) return;
    if (v.paused) {
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value);
    const v = videoRef.current;
    if (v) {
      v.currentTime = val;
    }
    setCurrentTime(val);
  };

  const progressRatio = effectiveDur > 0 ? Math.min(1, currentTime / effectiveDur) : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div
        className="rq-preview-stage"
        style={{
          aspectRatio: videoDim ? `${videoDim.w} / ${videoDim.h}` : '16 / 9',
          maxHeight: isVertical ? '480px' : '380px',
          minHeight: '190px',
        }}
      >
        {srcUrl ? (
          <>
            <video
              ref={videoRef}
              key={srcUrl}
              src={srcUrl}
              poster={posterUrl}
              muted={muted}
              playsInline
              preload="auto"
              onClick={togglePlay}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
              onLoadedMetadata={(e) => {
                const el = e.currentTarget;
                if (Number.isFinite(el.duration) && el.duration > 0) {
                  setVideoDuration(el.duration);
                }
                if (el.videoWidth > 0 && el.videoHeight > 0) {
                  setVideoDim({ w: el.videoWidth, h: el.videoHeight });
                }
                if (pendingResumeRef.current) {
                  const { time, play } = pendingResumeRef.current;
                  pendingResumeRef.current = null;
                  el.currentTime = Math.min(time, el.duration || time);
                  if (play) {
                    void el.play().catch(() => {});
                  }
                }
              }}
              onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
              onError={() => {
                if (usingRemote) {
                  setUsingRemote(false);
                  setSrcUrl('');
                } else if (!proxyTried && filePath) {
                  const token = { cancelled: false };
                  void buildProxy(filePath, token);
                } else {
                  setPreviewError('Preview unavailable.');
                }
              }}
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'contain',
                cursor: 'pointer',
                backgroundColor: '#000000',
              }}
            />
            {!playing && (
              <button
                type="button"
                onClick={togglePlay}
                aria-label="Play video"
                style={{
                  position: 'absolute',
                  width: '44px',
                  height: '44px',
                  borderRadius: '9999px',
                  backgroundColor: 'rgba(0, 0, 0, 0.58)',
                  color: '#ffffff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  pointerEvents: 'auto',
                  transition: 'transform 140ms var(--ease-spring), background-color 140ms ease',
                }}
              >
                <Play size={18} fill="#ffffff" style={{ marginLeft: '2px' }} />
              </button>
            )}
          </>
        ) : posterUrl ? (
          <div style={{ width: '100%', height: '100%', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <img
              src={posterUrl}
              alt="Preview"
              referrerPolicy="no-referrer"
              style={{ width: '100%', height: '100%', objectFit: 'contain', opacity: 0.72 }}
            />
            {statusNote && (
              <span
                className="mono"
                style={{
                  position: 'absolute',
                  padding: '4px 10px',
                  borderRadius: '9999px',
                  backgroundColor: 'rgba(0, 0, 0, 0.72)',
                  color: 'var(--ink-primary)',
                  fontSize: '11px',
                }}
              >
                {statusNote}
              </span>
            )}
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--ink-muted)',
              fontSize: '12px',
            }}
          >
            <span>
              {previewError
                ? previewError
                : preparing
                  ? 'Preparing preview...'
                  : statusNote || 'No preview loaded'}
            </span>
          </div>
        )}
      </div>

      {/* Minimal Transport Bar: Scrollbar + Time + Volume Only */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          backgroundColor: 'var(--bg-rail)',
          borderRadius: '8px',
          padding: '6px 10px',
        }}
      >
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
            fontSize: '11px',
            color: 'var(--ink-secondary)',
            flexShrink: 0,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {formatClock(currentTime)} / {formatClock(effectiveDur)}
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
