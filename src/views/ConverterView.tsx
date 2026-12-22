import React, { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  FileAudio,
  Film,
  FolderOpen,
  Square,
  Upload,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import type {
  AppSettings,
  ConverterPreferences,
  ConvertFps,
  ConvertPreset,
  ConvertRequest,
  ConvertResolution,
  EngineStatus,
  MediaProbeResult,
  QueueJob,
} from '../types/requiem';

interface ConverterViewProps {
  settings: AppSettings;
  engineStatus: EngineStatus | null;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartConvert: (req: ConvertRequest, fileName: string) => void;
  onCancelJob: (id: string) => void;
  onNotify: (msg: string) => void;
}

const PRESETS: Array<{ id: ConvertPreset; name: string; desc: string; tag: string }> = [
  { id: 'mp4_h264', name: 'MP4 · H.264 High', desc: 'Universal TikTok, Instagram & Premiere Pro export', tag: 'NLE SAFE' },
  { id: 'mp4_hevc', name: 'MP4 · HEVC (H.265)', desc: 'High efficiency 4K compression with sharp detail', tag: 'COMPACT' },
  { id: 'prores', name: 'MOV · ProRes 422', desc: 'All-intra editing intermediate for AE / Resolve', tag: 'PRO EDIT' },
  { id: 'wav', name: 'WAV · 24-bit PCM', desc: 'Extract uncompressed lossless audio track', tag: 'LOSSLESS' },
  { id: 'mp3', name: 'MP3 · 320 kbps', desc: 'Extract lightweight high-bitrate audio', tag: 'AUDIO' },
];

const RESOLUTIONS: Array<{ value: ConvertResolution; label: string }> = [
  { value: 'original', label: 'Original' },
  { value: '1080', label: '1080p' },
  { value: '720', label: '720p' },
];

const FPS_OPTS: Array<{ value: ConvertFps; label: string }> = [
  { value: 'original', label: 'Original' },
  { value: '60', label: '60 fps' },
  { value: '30', label: '30 fps' },
];

function formatDuration(sec: number): string {
  if (!sec || !Number.isFinite(sec)) return '--:--';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const ConverterView: React.FC<ConverterViewProps> = ({
  settings,
  engineStatus,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  onStartConvert,
  onCancelJob,
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [dragging, setDragging] = useState(false);

  const prefs = settings.uiPreferences.converter;
  const isAudioPreset = prefs.preset === 'wav' || prefs.preset === 'mp3';

  const updatePrefs = (patch: Partial<ConverterPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        converter: { ...prefs, ...patch },
      },
    });
  };

  const loadFile = async (p: string) => {
    try {
      const info = await requiemApi.media.probeFile(p);
      setProbe(info);
    } catch {
      onNotify('Could not read file.');
    }
  };

  useEffect(() => {
    if (incomingFilePath) {
      void loadFile(incomingFilePath);
      onClearIncomingFile();
    }
  }, [incomingFilePath]);

  useEffect(() => {
    return requiemApi.window.onFileDrop((ev) => {
      if (ev.type === 'enter' || ev.type === 'over') setDragging(true);
      else if (ev.type === 'leave') setDragging(false);
      else if (ev.type === 'drop') {
        setDragging(false);
        if (ev.paths[0]) void loadFile(ev.paths[0]);
      }
    });
  }, []);

  const handlePickFile = async () => {
    const picked = await requiemApi.fs.pickMediaFile();
    if (picked) void loadFile(picked);
  };

  const handleConvert = () => {
    if (!probe) return;
    onStartConvert(
      {
        id: `conv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        preset: prefs.preset,
        resolution: prefs.resolution,
        fps: prefs.fps,
        outputDir: settings.converterDir,
      },
      probe.fileName
    );
  };

  const shownJob = activeJob || latestCompleted;

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Media Converter</h1>
          <p className="rq-page-subtitle">
            {engineStatus?.nvencReady
              ? 'Hardware NVENC GPU acceleration active · Lossless & NLE-ready exports'
              : 'FFmpeg native encoder · NLE-ready video & lossless audio'}
          </p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        {/* Left: Source & Progress Console */}
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Source Media</span>
            {probe && (
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ height: '26px', padding: '0 10px', fontSize: '11.5px' }}
                onClick={() => void handlePickFile()}
              >
                Replace
              </button>
            )}
          </div>

          {!probe ? (
            <div
              className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
              style={{ flex: 1 }}
              onClick={() => void handlePickFile()}
            >
              <Upload size={22} style={{ color: 'var(--ink-secondary)' }} />
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop video or audio here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                Convert MKV / WEBM / MOV / AV1 to Premiere-ready H.264, ProRes, or WAV
              </div>
              <button type="button" className="rq-btn-ghost" style={{ marginTop: '6px' }}>
                Browse File
              </button>
            </div>
          ) : (
            <div
              className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
              style={{ minHeight: '132px', alignItems: 'stretch', justifyContent: 'space-between', textAlign: 'left', padding: '18px' }}
              onClick={() => void handlePickFile()}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div style={{ width: '42px', height: '42px', borderRadius: '10px', backgroundColor: 'var(--bg-card)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  {probe.isVideo ? <Film size={18} /> : <FileAudio size={18} />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '14px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {probe.fileName}
                  </div>
                  <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                    {probe.codec} · {(probe.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                  </div>
                </div>
              </div>

              <div className="rq-meta-pills" style={{ marginTop: '8px' }}>
                <span className="rq-meta-badge">{formatDuration(probe.duration)}</span>
                {probe.width && probe.height && <span className="rq-meta-badge">{probe.width}x{probe.height}</span>}
                {probe.fps && <span className="rq-meta-badge">{Math.round(probe.fps)} fps</span>}
              </div>
            </div>
          )}

          {/* Worker Well */}
          <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px', marginTop: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span className="mono" style={{ fontSize: '22px', fontWeight: 600 }}>
                {shownJob ? `${Math.round(shownJob.progress)}%` : '0%'}
              </span>
              <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                {shownJob ? shownJob.stage.toUpperCase() : 'STANDBY'}
              </span>
            </div>

            <div className={`rq-progress-track ${shownJob?.status === 'running' ? 'is-running' : ''}`}>
              <div className="rq-progress-fill" style={{ transform: `scaleX(${(shownJob?.progress ?? 0) / 100})` }} />
            </div>

            {shownJob?.error && (
              <div style={{ padding: '8px 10px', borderRadius: '8px', backgroundColor: 'var(--bg-active)', fontSize: '12px' }}>
                {shownJob.error}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <div style={{ display: 'flex', gap: '8px' }}>
                {activeJob && (
                  <button type="button" className="rq-btn-ghost" style={{ height: '30px', fontSize: '12px' }} onClick={() => onCancelJob(activeJob.id)}>
                    <Square size={12} />
                    <span>Cancel</span>
                  </button>
                )}
                {shownJob?.status === 'completed' && shownJob.outputPath && (
                  <button type="button" className="rq-btn-ghost" style={{ height: '30px', fontSize: '12px' }} onClick={() => void requiemApi.fs.revealFile(shownJob.outputPath!)}>
                    <FolderOpen size={13} />
                    <span>Reveal File</span>
                  </button>
                )}
              </div>

              <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px', color: 'var(--ink-secondary)' }} onClick={() => updatePrefs({ showLog: !prefs.showLog })}>
                <span>Encoder Log</span>
                {prefs.showLog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            </div>

            <div className={`rq-accordion ${prefs.showLog ? 'open' : ''}`}>
              <div className="rq-accordion-inner">
                <div className="mono" style={{ backgroundColor: 'var(--bg-void)', borderRadius: '8px', padding: '10px', maxHeight: '120px', overflowY: 'auto', fontSize: '11px', color: 'var(--ink-secondary)', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                  {shownJob && shownJob.logs.length > 0 ? shownJob.logs.slice(-25).map((l, i) => <div key={i}>{l}</div>) : <div style={{ color: 'var(--ink-muted)' }}>Waiting for encoder...</div>}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Right: Format Presets & Dedicated Output Dock */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Encoder Preset</span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {PRESETS.map((p) => {
                const active = prefs.preset === p.id;
                return (
                  <button key={p.id} type="button" className={`rq-model-item ${active ? 'active' : ''}`} onClick={() => updatePrefs({ preset: p.id })}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '13px', fontWeight: 600 }}>{p.name}</div>
                      <div className="rq-model-sub" style={{ fontSize: '11.5px', color: active ? '#404040' : 'var(--ink-secondary)' }}>
                        {p.desc}
                      </div>
                    </div>
                    <span className="mono" style={{ fontSize: '10.5px', fontWeight: 600, padding: '3px 7px', borderRadius: '6px', backgroundColor: active ? 'rgba(0,0,0,0.12)' : 'var(--bg-card)', color: active ? '#050505' : 'var(--ink-secondary)', flexShrink: 0 }}>
                      {p.tag}
                    </span>
                  </button>
                );
              })}
            </div>

            {!isAudioPreset && (
              <>
                <div>
                  <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                    RESOLUTION
                  </div>
                  <SegmentedControl options={RESOLUTIONS} value={prefs.resolution} onChange={(resolution) => updatePrefs({ resolution })} variant="subtle" />
                </div>

                <div>
                  <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                    FRAME RATE
                  </div>
                  <SegmentedControl options={FPS_OPTS} value={prefs.fps} onChange={(fps) => updatePrefs({ fps })} variant="subtle" />
                </div>
              </>
            )}

            <button type="button" className="rq-btn-cta" style={{ width: '100%' }} disabled={!probe || Boolean(activeJob)} onClick={handleConvert}>
              <Film size={15} />
              <span>{activeJob ? 'Converting...' : 'Convert Media'}</span>
            </button>
          </section>

          <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>
              <span>Converter Output Folder</span>
            </div>
            <div className="mono" style={{ backgroundColor: 'var(--bg-control)', borderRadius: '8px', padding: '9px 12px', fontSize: '12px', color: 'var(--ink-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={settings.converterDir}>
              {settings.converterDir}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ flex: 1 }}
                onClick={async () => {
                  const picked = await requiemApi.fs.pickDirectory(settings.converterDir);
                  if (picked) onUpdateSettings({ ...settings, converterDir: picked });
                }}
              >
                <span>Change</span>
              </button>
              <button type="button" className="rq-btn-ghost" style={{ flex: 1 }} onClick={() => void requiemApi.fs.openFolder(settings.converterDir)}>
                <FolderOpen size={14} />
                <span>Open</span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
