import React, { useEffect, useState } from 'react';
import {
  AudioLines,
  Check,
  Download,
  FileAudio,
  Film,
  FolderOpen,
  Square,
  Upload,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { DualStemPlayer } from '../components/DualStemPlayer';
import { SegmentedControl } from '../components/SegmentedControl';
import type {
  AppSettings,
  EngineStatus,
  MediaProbeResult,
  QueueJob,
  SeparationFormat,
  SeparationModelId,
  SeparationRequest,
  VocalRemoverPreferences,
} from '../types/requiem';

interface VocalRemoverViewProps {
  settings: AppSettings;
  engineStatus: EngineStatus | null;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  loadedStems: { vocalsPath?: string; instrumentalPath?: string; outputDir?: string };
  onLoadStems: (stems: { vocalsPath?: string; instrumentalPath?: string; outputDir?: string }) => void;
  onClearStems?: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartSeparation: (req: SeparationRequest, fileName: string) => void;
  onCancelSeparation: (id: string) => void;
  onMarkStemSaved?: (savedPath: string, outputDir: string, stemSourcePath: string) => void;
  onNotify: (message: string, actionLabel?: string, onAction?: () => void) => void;
}

const MODELS: Array<{ id: SeparationModelId; name: string; desc: string }> = [
  { id: 'mel_band_roformer', name: 'Mel-Band RoFormer', desc: 'Cleanest vocal & instrumental separation' },
  { id: 'mdx_inst_hq', name: 'MDX-Net Inst HQ 3', desc: 'Fast GPU separation via DirectML' },
  { id: 'htdemucs_ft', name: 'HTDemucs v4 FT', desc: 'Balanced hybrid transformer model' },
];

const FORMATS: Array<{ value: SeparationFormat; label: string }> = [
  { value: 'wav', label: 'WAV (Lossless)' },
  { value: 'mp3', label: 'MP3 (320k)' },
];

function formatDuration(sec: number): string {
  if (!sec || !Number.isFinite(sec)) return '--:--';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const VocalRemoverView: React.FC<VocalRemoverViewProps> = ({
  settings,
  engineStatus,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  loadedStems,
  onLoadStems,
  onClearStems,
  activeJob,
  latestCompleted,
  onStartSeparation,
  onCancelSeparation,
  onMarkStemSaved,
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [dragging, setDragging] = useState(false);
  const [savingStem, setSavingStem] = useState<'vocals' | 'instrumental' | null>(null);
  const [savedKeys, setSavedKeys] = useState<Record<string, boolean>>({});

  const prefs = settings.uiPreferences.vocalRemover;
  const activeModel: SeparationModelId =
    MODELS.some((m) => m.id === prefs.model) ? prefs.model : 'mel_band_roformer';
  const activeFormat: SeparationFormat = prefs.format === 'mp3' ? 'mp3' : 'wav';

  const updatePrefs = (patch: Partial<VocalRemoverPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        vocalRemover: {
          ...prefs,
          ...patch,
        },
      },
    });
  };

  const loadFile = async (filePath: string) => {
    try {
      const info = await requiemApi.media.probeFile(filePath);
      setProbe(info);
    } catch {
      onNotify('Could not read selected file.');
    }
  };

  useEffect(() => {
    if (incomingFilePath) {
      void loadFile(incomingFilePath);
      onClearIncomingFile();
    }
  }, [incomingFilePath]);

  // Native Tauri drag-drop listener
  useEffect(() => {
    return requiemApi.window.onFileDrop((ev) => {
      if (ev.type === 'enter' || ev.type === 'over') {
        setDragging(true);
      } else if (ev.type === 'leave') {
        setDragging(false);
      } else if (ev.type === 'drop') {
        setDragging(false);
        const paths = ev.paths.filter(Boolean);
        if (paths.length === 1) {
          void loadFile(paths[0]);
        } else if (paths.length > 1) {
          void loadFile(paths[0]);
          paths.forEach((p) => {
            const name = p.split(/[\\/]/).pop() || 'Track';
            onStartSeparation(
              {
                id: `sep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                inputPath: p,
                model: activeModel,
                format: activeFormat,
                outputMode: 'both',
              },
              name
            );
          });
          onNotify(`Queued ${paths.length} tracks for separation`);
        }
      }
    });
  }, [activeModel, activeFormat]);

  useEffect(() => {
    if (latestCompleted?.status === 'completed' && (latestCompleted.vocalsPath || latestCompleted.instrumentalPath)) {
      onLoadStems({
        vocalsPath: latestCompleted.vocalsPath,
        instrumentalPath: latestCompleted.instrumentalPath,
        outputDir: latestCompleted.outputDir,
      });
    }
  }, [latestCompleted?.id, latestCompleted?.status]);

  useEffect(() => {
    setSavedKeys({});
  }, [loadedStems.vocalsPath, loadedStems.instrumentalPath, activeFormat, settings.separationDir]);

  const handlePickFile = async () => {
    const picked = await requiemApi.fs.pickMediaFile();
    if (picked) void loadFile(picked);
  };

  const handleSeparate = () => {
    if (!probe) return;
    onStartSeparation(
      {
        id: `sep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        model: activeModel,
        format: activeFormat,
        outputMode: 'both',
      },
      probe.fileName
    );
  };

  const handleChangeFolder = async () => {
    const picked = await requiemApi.fs.pickDirectory(settings.separationDir);
    if (picked) {
      onUpdateSettings({ ...settings, separationDir: picked });
    }
  };

  const handleSaveStem = async (kind: 'vocals' | 'instrumental') => {
    const srcPath = kind === 'vocals' ? loadedStems.vocalsPath : loadedStems.instrumentalPath;
    if (!srcPath || savingStem) return;
    setSavingStem(kind);
    try {
      const savedPath = await requiemApi.jobs.saveSeparatedStem(
        srcPath,
        settings.separationDir,
        activeFormat
      );
      setSavedKeys((prev) => ({ ...prev, [kind]: true }));
      onMarkStemSaved?.(savedPath, settings.separationDir, srcPath);
      const savedName = savedPath.split(/[\\/]/).pop() || 'stem';
      onNotify(`Saved ${savedName}`, 'Reveal', () =>
        void requiemApi.fs.revealFile(savedPath, settings.separationDir)
      );
    } catch (e) {
      onNotify(typeof e === 'string' ? e : 'Failed to save stem.');
    } finally {
      setSavingStem(null);
    }
  };

  const shownJob = activeJob || latestCompleted;
  const hasFailed = !activeJob && shownJob?.status === 'failed' && Boolean(shownJob.error);
  const vocalsSaved = Boolean(savedKeys.vocals);
  const instSaved = Boolean(savedKeys.instrumental);

  const exportFooter = (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        flexWrap: 'wrap',
        paddingTop: '4px',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          minWidth: 0,
          flex: '1 1 280px',
        }}
      >
        <div
          className="mono"
          style={{
            backgroundColor: 'var(--bg-control)',
            borderRadius: '8px',
            padding: '0 12px',
            height: '34px',
            lineHeight: '34px',
            fontSize: '12px',
            color: 'var(--ink-secondary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: 0,
            flex: '1 1 auto',
          }}
          title={settings.separationDir}
        >
          {settings.separationDir}
        </div>
        <button
          type="button"
          className="rq-btn-ghost"
          style={{ height: '34px', padding: '0 12px', flexShrink: 0 }}
          onClick={handleChangeFolder}
        >
          Change
        </button>
        <button
          type="button"
          className="rq-btn-ghost"
          style={{ height: '34px', padding: '0 10px', flexShrink: 0 }}
          onClick={() => void requiemApi.fs.openFolder(settings.separationDir)}
          title="Open output folder"
        >
          <FolderOpen size={14} />
        </button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="rq-btn-ghost"
          style={{
            height: '34px',
            padding: '0 14px',
            backgroundColor: loadedStems.instrumentalPath ? 'var(--bg-active)' : undefined,
            color: loadedStems.instrumentalPath ? 'var(--ink-primary)' : undefined,
          }}
          disabled={!loadedStems.instrumentalPath || Boolean(savingStem)}
          onClick={() => void handleSaveStem('instrumental')}
        >
          {instSaved ? <Check size={14} /> : <Download size={14} />}
          <span>
            {savingStem === 'instrumental'
              ? 'Saving...'
              : instSaved
                ? 'Saved Instrumental'
                : 'Save Instrumental'}
          </span>
        </button>

        <button
          type="button"
          className="rq-btn-cta"
          style={{ height: '34px', padding: '0 16px' }}
          disabled={!loadedStems.vocalsPath || Boolean(savingStem)}
          onClick={() => void handleSaveStem('vocals')}
        >
          {vocalsSaved ? <Check size={14} /> : <Download size={14} />}
          <span>
            {savingStem === 'vocals'
              ? 'Saving...'
              : vocalsSaved
                ? 'Saved Vocals'
                : 'Save Vocals'}
          </span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Vocal Remover</h1>
          <p className="rq-page-subtitle">Separate, preview, and save vocals or instrumentals</p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        {/* Left: Source Input (+ Live Progress only while active/errored) */}
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Source Track</span>
            {probe && (
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  className="rq-btn-ghost"
                  style={{ height: '26px', padding: '0 10px', fontSize: '11.5px' }}
                  onClick={() => void handlePickFile()}
                >
                  Replace
                </button>
                <button
                  type="button"
                  className="rq-btn-ghost"
                  style={{ height: '26px', padding: '0 10px', fontSize: '11.5px' }}
                  onClick={() => setProbe(null)}
                >
                  Remove
                </button>
              </div>
            )}
          </div>

          {!probe ? (
            <button
              type="button"
              className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
              style={{ flex: 1, minHeight: '210px' }}
              onClick={() => void handlePickFile()}
            >
              <Upload size={22} aria-hidden="true" style={{ color: 'var(--ink-secondary)' }} />
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop audio or video here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                MP3, WAV, FLAC, M4A · MP4, MKV, MOV
              </div>
              <span className="rq-btn-ghost" style={{ marginTop: '4px', pointerEvents: 'none' }}>
                Browse File
              </span>
            </button>
          ) : (
            <button
              type="button"
              className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
              style={{
                flex: 1,
                minHeight: '160px',
                alignItems: 'stretch',
                justifyContent: 'space-between',
                textAlign: 'left',
                padding: '18px',
              }}
              onClick={() => void handlePickFile()}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '10px',
                    backgroundColor: 'var(--bg-card)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  {probe.isVideo ? <Film size={18} aria-hidden="true" /> : <FileAudio size={18} aria-hidden="true" />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: '14px',
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {probe.fileName}
                  </div>
                  <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                    {probe.isVideo ? 'Video Source' : 'Audio Source'} · {probe.codec}
                  </div>
                </div>
              </div>

              <div className="rq-meta-pills" style={{ marginTop: '10px' }}>
                <span className="rq-meta-badge">{formatDuration(probe.duration)}</span>
                <span className="rq-meta-badge">{(probe.sampleRate / 1000).toFixed(1)} kHz</span>
                <span className="rq-meta-badge">{probe.channels}ch</span>
                <span className="rq-meta-badge">{formatMb(probe.sizeBytes)}</span>
              </div>
            </button>
          )}

          {activeJob && (
            <div
              style={{
                backgroundColor: 'var(--bg-rail)',
                borderRadius: '10px',
                padding: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-primary)' }}>
                  {activeJob.stage} · {Math.round(activeJob.progress)}%
                </span>
                <button
                  type="button"
                  className="rq-btn-ghost"
                  style={{ height: '26px', padding: '0 10px', fontSize: '11.5px' }}
                  onClick={() => onCancelSeparation(activeJob.id)}
                >
                  <Square size={11} />
                  <span>Cancel</span>
                </button>
              </div>
              <div className="rq-progress-track is-running">
                <div
                  className="rq-progress-fill"
                  style={{ transform: `scaleX(${activeJob.progress / 100})` }}
                />
              </div>
            </div>
          )}

          {hasFailed && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                backgroundColor: 'var(--bg-active)',
                fontSize: '12px',
                color: 'var(--ink-primary)',
              }}
            >
              {shownJob?.error}
            </div>
          )}
        </section>

        {/* Right: Clean Model + Export Format + Separate CTA */}
        <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: '-2px' }}>
            <span>Separation Model</span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {MODELS.map((m) => {
              const active = activeModel === m.id;
              const cached = Boolean(engineStatus?.cachedModels?.[m.id]);
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={active}
                  className={`rq-model-item ${active ? 'active' : ''}`}
                  onClick={() => updatePrefs({ model: m.id })}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600 }}>{m.name}</span>
                      {cached && (
                        <span
                          className="mono"
                          style={{
                            fontSize: '9.5px',
                            padding: '1px 5px',
                            borderRadius: '4px',
                            backgroundColor: active ? 'rgba(0,0,0,0.14)' : 'var(--bg-active)',
                            color: active ? '#050505' : 'var(--ink-secondary)',
                          }}
                        >
                          READY
                        </span>
                      )}
                    </div>
                    <div
                      className="rq-model-sub"
                      style={{ fontSize: '11.5px', color: active ? '#404040' : 'var(--ink-secondary)' }}
                    >
                      {m.desc}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          <div>
            <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
              FORMAT
            </div>
            <SegmentedControl
              options={FORMATS}
              value={activeFormat}
              onChange={(format) => updatePrefs({ format })}
              variant="subtle"
            />
          </div>

          <button
            type="button"
            className="rq-btn-cta"
            style={{ width: '100%', marginTop: 'auto' }}
            disabled={!probe || Boolean(activeJob)}
            onClick={handleSeparate}
          >
            <AudioLines size={15} />
            <span>{activeJob ? 'Separating...' : 'Separate Vocals'}</span>
          </button>
        </section>
      </div>

      <div className="rq-stagger-3">
        <DualStemPlayer
          vocalsPath={loadedStems.vocalsPath}
          instrumentalPath={loadedStems.instrumentalPath}
          outputDir={loadedStems.outputDir || settings.separationDir}
          onClear={onClearStems}
          footer={exportFooter}
        />
      </div>
    </div>
  );
};
