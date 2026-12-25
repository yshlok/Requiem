import React, { useMemo } from 'react';
import {
  AudioLines,
  Check,
  Clock,
  FolderOpen,
  Gauge,
  Play,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import type { DownloadFormat, QueueFilter, QueueJob } from '../types/requiem';

interface QueueViewProps {
  jobs: QueueJob[];
  filter: QueueFilter;
  onChangeFilter: (next: QueueFilter) => void;
  onCancelJob: (job: QueueJob) => void;
  onUpdateQueuedDownloadFormat?: (id: string, format: DownloadFormat) => void;
  onRemoveJob: (id: string) => void;
  onClearCompleted: () => void;
  onSendToVocalRemover: (filePath: string) => void;
  onSendToSvfi: (filePath: string) => void;
  onSendToPatcher: (filePath: string) => void;
  onSendToEncoder: (filePath: string) => void;
  onLoadStemsInPlayer: (job: QueueJob) => void;
}

const QUEUED_DL_FORMATS: DownloadFormat[] = [
  'mp4',
  'mov',
  'mkv',
  'webm',
  'wav',
  'flac',
  'm4a',
  'mp3',
];

const FILTERS: Array<{ value: QueueFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'completed', label: 'Done' },
  { value: 'download', label: 'Downloads' },
  { value: 'svfi', label: 'Interpolation' },
  { value: 'patcher', label: 'Patcher' },
  { value: 'encoder', label: 'Encoder' },
  { value: 'separation', label: 'Vocals' },
];

export const QueueView: React.FC<QueueViewProps> = ({
  jobs,
  filter,
  onChangeFilter,
  onCancelJob,
  onUpdateQueuedDownloadFormat,
  onRemoveJob,
  onClearCompleted,
  onSendToVocalRemover,
  onSendToSvfi,
  onSendToPatcher,
  onSendToEncoder,
  onLoadStemsInPlayer,
}) => {
  const filtered = useMemo(() => {
    return jobs.filter((j) => {
      if (filter === 'active') return j.status === 'running' || j.status === 'queued';
      if (filter === 'completed') return j.status === 'completed';
      if (filter === 'download') return j.kind === 'download';
      if (filter === 'svfi') return j.kind === 'svfi';
      if (filter === 'patcher') return j.kind === 'patcher';
      if (filter === 'encoder') return j.kind === 'encoder';
      if (filter === 'separation') return j.kind === 'separation';
      return true;
    });
  }, [jobs, filter]);

  const hasFinished = jobs.some(
    (j) => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled'
  );

  const renderIcon = (job: QueueJob) => {
    if (job.thumbnail) {
      return (
        <img
          src={job.thumbnail}
          alt={job.title}
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
      );
    }
    const style = { color: 'var(--ink-secondary)' };
    switch (job.kind) {
      case 'svfi':
        return <Sparkles size={17} style={style} />;
      case 'patcher':
        return <ShieldCheck size={17} style={style} />;
      case 'encoder':
        return <Gauge size={17} style={style} />;
      default:
        return <AudioLines size={17} style={style} />;
    }
  };

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">Queue & Library</h1>
          <p className="rq-page-subtitle">
            Manage active jobs and route finished media between Downloader, Interpolation, Patcher, Encoder, and Vocal Remover
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <div style={{ width: '540px' }}>
            <SegmentedControl options={FILTERS} value={filter} onChange={onChangeFilter} variant="subtle" />
          </div>
          {hasFinished && (
            <button type="button" className="rq-btn-ghost" onClick={onClearCompleted}>
              Clear History
            </button>
          )}
        </div>
      </div>

      {filtered.length === 0 ? (
        <section
          className="rq-card"
          style={{
            minHeight: '240px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            color: 'var(--ink-muted)',
          }}
        >
          <div style={{ fontSize: '14px', fontWeight: 500, color: 'var(--ink-secondary)' }}>
            No items in this view
          </div>
          <div style={{ fontSize: '12.5px' }}>
            Downloads, voiceovers, captions, analysis, mattes, and clips appear here automatically.
          </div>
        </section>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {filtered.map((job) => (
            <div key={job.id} className="rq-queue-row">
              <div
                style={{
                  width: '68px',
                  height: '40px',
                  borderRadius: '8px',
                  backgroundColor: 'var(--bg-void)',
                  overflow: 'hidden',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                {renderIcon(job)}
              </div>

              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span
                    style={{
                      fontSize: '13.5px',
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {job.title}
                  </span>
                  {job.status === 'queued' && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', color: 'var(--ink-secondary)', flexShrink: 0 }}>
                      <Clock size={12} /> Queued
                    </span>
                  )}
                  {job.status === 'completed' && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', color: 'var(--ink-secondary)', flexShrink: 0 }}>
                      <Check size={12} /> Done
                    </span>
                  )}
                  {(job.status === 'failed' || job.status === 'cancelled') && (
                    <span
                      style={{
                        padding: '2px 7px',
                        borderRadius: '6px',
                        backgroundColor: 'var(--bg-active)',
                        fontSize: '11px',
                        color: 'var(--ink-primary)',
                        flexShrink: 0,
                      }}
                    >
                      {job.status === 'failed' ? 'Failed' : 'Cancelled'}
                    </span>
                  )}
                </div>

                <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                  {job.subtitle}
                  {job.status === 'running' ? ` · ${Math.round(job.progress)}% · ${job.stage}` : ''}
                  {job.speed ? ` · ${job.speed}` : ''}
                </div>

                {job.error && (
                  <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>{job.error}</div>
                )}

                {job.status === 'running' && (
                  <div className="rq-progress-track is-running" style={{ height: '3px', marginTop: '2px' }}>
                    <div
                      className="rq-progress-fill"
                      style={{ transform: `scaleX(${job.progress / 100})` }}
                    />
                  </div>
                )}
              </div>

              <div className="rq-queue-actions">
                {job.status === 'queued' && job.kind === 'download' && onUpdateQueuedDownloadFormat && (
                  <select
                    value={job.downloadFormat || 'mp4'}
                    onChange={(e) =>
                      onUpdateQueuedDownloadFormat(job.id, e.target.value as DownloadFormat)
                    }
                    aria-label="Queued format"
                    className="mono"
                    style={{
                      height: '32px',
                      borderRadius: '8px',
                      backgroundColor: 'var(--bg-control)',
                      color: 'var(--ink-primary)',
                      padding: '0 10px',
                      fontSize: '11.5px',
                      cursor: 'pointer',
                    }}
                  >
                    {QUEUED_DL_FORMATS.map((fmt) => (
                      <option key={fmt} value={fmt}>
                        {fmt.toUpperCase()}
                      </option>
                    ))}
                  </select>
                )}

                {job.status === 'running' || job.status === 'queued' ? (
                  <button type="button" className="rq-btn-ghost" onClick={() => onCancelJob(job)}>
                    <Square size={13} />
                    <span>Cancel</span>
                  </button>
                ) : (
                  <>
                    {job.status === 'completed' && job.outputPath && job.kind !== 'separation' && (
                      <>
                        <button
                          type="button"
                          className="rq-btn-ghost"
                          onClick={() => onSendToSvfi(job.outputPath!)}
                          title="Send to Interpolation"
                        >
                          <Sparkles size={14} />
                        </button>
                        <button
                          type="button"
                          className="rq-btn-ghost"
                          onClick={() => onSendToPatcher(job.outputPath!)}
                          title="Send to Patcher"
                        >
                          <ShieldCheck size={14} />
                        </button>
                        <button
                          type="button"
                          className="rq-btn-ghost"
                          onClick={() => onSendToEncoder(job.outputPath!)}
                          title="Send to Encoder"
                        >
                          <Gauge size={14} />
                        </button>
                        <button
                          type="button"
                          className="rq-btn-ghost"
                          onClick={() => onSendToVocalRemover(job.outputPath!)}
                          title="Send to Vocal Remover"
                        >
                          <AudioLines size={14} />
                        </button>
                      </>
                    )}

                    {job.kind === 'separation' &&
                      job.status === 'completed' &&
                      (job.vocalsPath || job.instrumentalPath) && (
                        <button
                          type="button"
                          className="rq-btn-ghost"
                          onClick={() => onLoadStemsInPlayer(job)}
                        >
                          <Play size={13} />
                          <span>Load in Player</span>
                        </button>
                      )}

                    {(job.outputPath || job.outputDir) && (
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        style={{ padding: '0 10px' }}
                        onClick={() =>
                          job.outputPath
                            ? void requiemApi.fs.revealFile(job.outputPath, job.outputDir)
                            : void requiemApi.fs.openFolder(job.outputDir!)
                        }
                        title="Open Folder / Reveal File"
                      >
                        <FolderOpen size={14} />
                      </button>
                    )}

                    <button
                      type="button"
                      className="rq-btn-ghost"
                      style={{ padding: '0 10px' }}
                      onClick={() => onRemoveJob(job.id)}
                      title="Remove from list"
                    >
                      <Trash2 size={14} />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
