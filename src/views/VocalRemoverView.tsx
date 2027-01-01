import React, { useEffect, useState } from 'react';
import {
  AudioLines,
  ChevronDown,
  ChevronUp,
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
  SeparationOutputMode,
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
  onNotify: (message: string) => void;
}

const MODELS: Array<{ id: SeparationModelId; name: string; desc: string; tag: string }> = [
  { id: 'mel_band_roformer', name: 'Mel-Band RoFormer', desc: 'Cleanest vocal & instrumental isolation (Best)', tag: 'BEST' },
  { id: 'mdx_inst_hq', name: 'MDX-Net Inst HQ 3', desc: 'Fast GPU separation via DirectML ONNX', tag: 'FAST GPU' },
  { id: 'htdemucs_ft', name: 'HTDemucs v4 FT', desc: 'Hybrid transformer, strong bass & drum balance', tag: 'BALANCED' },
];

const FORMATS: Array<{ value: SeparationFormat; label: string }> = [
  { value: 'wav', label: 'WAV (Lossless)' },
  { value: 'mp3', label: 'MP3 (320k)' },
];

const MODES: Array<{ value: SeparationOutputMode; label: string }> = [
  { value: 'both', label: 'Both Stems' },
  { value: 'vocals', label: 'Vocals Only' },
  { value: 'instrumental', label: 'Inst Only' },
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
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [dragging, setDragging] = useState(false);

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
                outputMode: prefs.outputMode,
                outputDir: settings.separationDir,
              },
              name
            );
          });
          onNotify(`Queued ${paths.length} tracks for separation`);
        }
      }
    });
  }, [activeModel, activeFormat, prefs.outputMode, settings.separationDir]);

  useEffect(() => {
    if (latestCompleted?.status === 'completed' && (latestCompleted.vocalsPath || latestCompleted.instrumentalPath)) {
      onLoadStems({
        vocalsPath: latestCompleted.vocalsPath,
        instrumentalPath: latestCompleted.instrumentalPath,
        outputDir: latestCompleted.outputDir,
      });
    }
  }, [latestCompleted?.id, latestCompleted?.status]);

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
        outputMode: prefs.outputMode,
        outputDir: settings.separationDir,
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

  const shownJob = activeJob || latestCompleted;

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Vocal Remover</h1>
          <p className="rq-page-subtitle">Separate vocals & instrumentals</p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        {/* Left: Source & Worker Console */}
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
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
              style={{ flex: 1 }}
              onClick={() => void handlePickFile()}
            >
              <Upload size={22} aria-hidden="true" style={{ color: 'var(--ink-secondary)' }} />
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop audio or video here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                MP3, WAV, FLAC, M4A, OGG · MP4, MKV, MOV, WEBM
              </div>
              <span className="rq-btn-ghost" style={{ marginTop: '6px', pointerEvents: 'none' }}>
                Browse File
              </span>
            </button>
          ) : (
            <button
              type="button"
              className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
              style={{
                minHeight: '132px',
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

              <div className="rq-meta-pills" style={{ marginTop: '8px' }}>
                <span className="rq-meta-badge">{formatDuration(probe.duration)}</span>
                <span className="rq-meta-badge">{(probe.sampleRate / 1000).toFixed(1)} kHz</span>
                <span className="rq-meta-badge">{probe.channels}ch</span>
                <span className="rq-meta-badge">{formatMb(probe.sizeBytes)}</span>
              </div>
            </button>
          )}

          {/* Worker Telemetry Well */}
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
                    onClick={() => onCancelSeparation(activeJob.id)}
                  >
                    <Square size={12} />
                    <span>Cancel</span>
                  </button>
                )}
              </div>

              <button
                type="button"
                aria-expanded={prefs.showLog}
                className="rq-btn-ghost"
                style={{ height: '28px', fontSize: '11.5px', color: 'var(--ink-secondary)' }}
                onClick={() => updatePrefs({ showLog: !prefs.showLog })}
              >
                <span>Engine Log</span>
                {prefs.showLog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            </div>

            <div className={`rq-accordion ${prefs.showLog ? 'open' : ''}`}>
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
                    <div style={{ color: 'var(--ink-muted)' }}>No active worker output.</div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Right Column: Clean Separation Engine + Dedicated Output Folder */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Separation Engine</span>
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
                            CACHED
                          </span>
                        )}
                      </div>
                      <div className="rq-model-sub" style={{ fontSize: '11.5px', color: active ? '#404040' : 'var(--ink-secondary)' }}>
                        {m.desc}
                      </div>
                    </div>
                    <span
                      className="mono"
                      style={{
                        fontSize: '10.5px',
                        fontWeight: 600,
                        padding: '3px 7px',
                        borderRadius: '6px',
                        backgroundColor: active ? 'rgba(0,0,0,0.12)' : 'var(--bg-card)',
                        color: active ? '#050505' : 'var(--ink-secondary)',
                        flexShrink: 0,
                      }}
                    >
                      {m.tag}
                    </span>
                  </button>
                );
              })}
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                EXPORT FORMAT
              </div>
              <SegmentedControl
                options={FORMATS}
                value={activeFormat}
                onChange={(format) => updatePrefs({ format })}
                variant="subtle"
              />
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                STEMS TO SAVE
              </div>
              <SegmentedControl
                options={MODES}
                value={prefs.outputMode}
                onChange={(outputMode) => updatePrefs({ outputMode })}
                variant="subtle"
              />
            </div>

            <button
              type="button"
              className="rq-btn-cta"
              style={{ width: '100%' }}
              disabled={!probe || Boolean(activeJob)}
              onClick={handleSeparate}
            >
              <AudioLines size={15} />
              <span>{activeJob ? 'Separating...' : 'Separate Vocals'}</span>
            </button>
          </section>

          {/* Dedicated Vocals Output Folder Dock */}
          <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>
              <span>Vocals Output Folder</span>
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
              title={settings.separationDir}
            >
              {settings.separationDir}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" className="rq-btn-ghost" style={{ flex: 1 }} onClick={handleChangeFolder}>
                <span>Change</span>
              </button>
              <button
                type="button"
                aria-expanded={prefs.showLog}
                className="rq-btn-ghost"
                style={{ flex: 1 }}
                onClick={() => void requiemApi.fs.openFolder(settings.separationDir)}
              >
                <FolderOpen size={14} />
                <span>Open</span>
              </button>
            </div>
          </section>
        </div>
      </div>

      <div className="rq-stagger-3">
        <DualStemPlayer
          vocalsPath={loadedStems.vocalsPath}
          instrumentalPath={loadedStems.instrumentalPath}
          outputDir={loadedStems.outputDir || settings.separationDir}
          onClear={onClearStems}
        />
      </div>
    </div>
  );
};
