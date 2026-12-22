import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, FolderOpen, Pause, Play, Square, Volume2 } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import type { QueueJob } from '../types/requiem';

interface WorkerTelemetryWellProps {
  shownJob: QueueJob | undefined;
  activeJob: QueueJob | undefined;
  showLog: boolean;
  onToggleLog: () => void;
  onCancel: (id: string) => void;
  revealLabel?: string;
  idleLogText?: string;
}

export const WorkerTelemetryWell: React.FC<WorkerTelemetryWellProps> = ({
  shownJob,
  activeJob,
  showLog,
  onToggleLog,
  onCancel,
  revealLabel = 'Reveal Output',
  idleLogText = 'Waiting for studio worker...',
}) => {
  return (
    <div
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderRadius: '10px',
        padding: '14px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        marginTop: 'auto',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span className="mono" style={{ fontSize: '22px', fontWeight: 600 }}>
          {shownJob ? `${Math.round(shownJob.progress)}%` : '0%'}
        </span>
        <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
          {shownJob ? shownJob.stage.toUpperCase() : 'STANDBY'}
        </span>
      </div>

      <div className={`rq-progress-track ${shownJob?.status === 'running' ? 'is-running' : ''}`}>
        <div
          className="rq-progress-fill"
          style={{ transform: `scaleX(${(shownJob?.progress ?? 0) / 100})` }}
        />
      </div>

      {shownJob?.error && (
        <div style={{ padding: '8px 10px', borderRadius: '8px', backgroundColor: 'var(--bg-active)', fontSize: '12px' }}>
          {shownJob.error}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <div style={{ display: 'flex', gap: '8px' }}>
          {activeJob && (
            <button
              type="button"
              className="rq-btn-ghost"
              style={{ height: '30px', fontSize: '12px' }}
              onClick={() => onCancel(activeJob.id)}
            >
              <Square size={12} />
              <span>Cancel</span>
            </button>
          )}
          {shownJob?.status === 'completed' && shownJob.outputPath && (
            <button
              type="button"
              className="rq-btn-ghost"
              style={{ height: '30px', fontSize: '12px' }}
              onClick={() => void requiemApi.fs.revealFile(shownJob.outputPath!)}
            >
              <FolderOpen size={13} />
              <span>{revealLabel}</span>
            </button>
          )}
        </div>

        <button
          type="button"
          className="rq-btn-ghost"
          style={{ height: '28px', fontSize: '11.5px', color: 'var(--ink-secondary)' }}
          onClick={onToggleLog}
        >
          <span>Worker Log</span>
          {showLog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
      </div>

      <div className={`rq-accordion ${showLog ? 'open' : ''}`}>
        <div className="rq-accordion-inner">
          <div
            className="mono"
            style={{
              backgroundColor: 'var(--bg-void)',
              borderRadius: '8px',
              padding: '10px',
              maxHeight: '120px',
              overflowY: 'auto',
              fontSize: '11px',
              color: 'var(--ink-secondary)',
              display: 'flex',
              flexDirection: 'column',
              gap: '3px',
            }}
          >
            {shownJob && shownJob.logs.length > 0 ? (
              shownJob.logs.slice(-25).map((l, i) => <div key={i}>{l}</div>)
            ) : (
              <div style={{ color: 'var(--ink-muted)' }}>{idleLogText}</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

interface OutputFolderDockProps {
  title: string;
  dirPath: string;
  onChangeDir: (nextPath: string) => void;
}

export const OutputFolderDock: React.FC<OutputFolderDockProps> = ({
  title,
  dirPath,
  onChangeDir,
}) => {
  return (
    <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div className="rq-card-title" style={{ marginBottom: 0 }}>
        <span>{title}</span>
      </div>
      <div
        className="mono"
        style={{
          backgroundColor: 'var(--bg-control)',
          borderRadius: '8px',
          padding: '9px 12px',
          fontSize: '12px',
          color: 'var(--ink-secondary)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
        title={dirPath}
      >
        {dirPath}
      </div>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button
          type="button"
          className="rq-btn-ghost"
          style={{ flex: 1 }}
          onClick={async () => {
            const picked = await requiemApi.fs.pickDirectory(dirPath);
            if (picked) onChangeDir(picked);
          }}
        >
          <span>Change</span>
        </button>
        <button
          type="button"
          className="rq-btn-ghost"
          style={{ flex: 1 }}
          onClick={() => void requiemApi.fs.openFolder(dirPath)}
        >
          <FolderOpen size={14} />
          <span>Open</span>
        </button>
      </div>
    </section>
  );
};

interface AudioPreviewCardProps {
  filePath: string | null | undefined;
  title?: string;
}

export const AudioPreviewCard: React.FC<AudioPreviewCardProps> = ({ filePath, title = 'Generated Output Preview' }) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let createdUrl: string | null = null;
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);

    if (!filePath) {
      setBlobUrl(null);
      return;
    }

    const lower = filePath.toLowerCase();
    const mime = lower.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav';
    void requiemApi.media
      .readBytes(filePath)
      .then((bytes) => {
        if (cancelled) return;
        const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
        createdUrl = url;
        setBlobUrl(url);
      })
      .catch(() => {
        if (!cancelled) setBlobUrl(null);
      });

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [filePath]);

  if (!filePath || !blobUrl) return null;

  const fmt = (s: number) => {
    if (!Number.isFinite(s) || s <= 0) return '00:00';
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  };

  const toggle = () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      el.pause();
      setPlaying(false);
    } else {
      void el.play();
      setPlaying(true);
    }
  };

  return (
    <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div className="rq-card-title" style={{ marginBottom: 0 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <Volume2 size={13} />
          {title}
        </span>
        <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', textTransform: 'none' }}>
          {filePath.split(/[\\/]/).pop()}
        </span>
      </div>

      <audio
        ref={audioRef}
        src={blobUrl}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
        onEnded={() => setPlaying(false)}
      />

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        <button
          type="button"
          className="rq-btn-cta"
          style={{ width: '36px', height: '36px', padding: 0, flexShrink: 0 }}
          onClick={toggle}
          aria-label={playing ? 'Pause audio' : 'Play audio'}
        >
          {playing ? <Pause size={15} /> : <Play size={15} />}
        </button>

        <input
          type="range"
          className="rq-slider"
          min={0}
          max={duration || 1}
          step={0.05}
          value={currentTime}
          onChange={(e) => {
            const val = Number(e.target.value);
            if (audioRef.current) audioRef.current.currentTime = val;
            setCurrentTime(val);
          }}
        />

        <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', flexShrink: 0 }}>
          {fmt(currentTime)} / {fmt(duration)}
        </span>

        <button
          type="button"
          className="rq-btn-ghost"
          style={{ height: '32px', flexShrink: 0 }}
          onClick={() => void requiemApi.fs.revealFile(filePath)}
        >
          <FolderOpen size={13} />
        </button>
      </div>
    </section>
  );
};
