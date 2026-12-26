import React, { useEffect, useMemo, useState } from 'react';
import { Film, FolderOpen, Gauge, Square, Upload, X } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { VideoPreviewPlayer } from '../components/VideoPreviewPlayer';
import type {
  AppSettings,
  EncoderPreferences,
  EncoderRateMode,
  EncoderRequest,
  EncoderResolution,
  MediaProbeResult,
  QueueJob,
} from '../types/requiem';

interface EncoderViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted?: QueueJob;
  queuedCount: number;
  onStartEncoder: (req: EncoderRequest, title: string) => void;
  onCancelEncoder: (id: string) => void;
  onNotify: (msg: string) => void;
}

const RESOLUTIONS: Array<{ value: EncoderResolution; label: string }> = [
  { value: '1080p', label: '1080p' },
  { value: '4k', label: '4K' },
];

const RATE_MODES: Array<{ value: EncoderRateMode; label: string }> = [
  { value: 'crf', label: 'Constant Quality (RF)' },
  { value: 'bitrate', label: 'Average Bitrate' },
];

function makeEven(n: number): number {
  return Math.max(2, Math.floor(n / 2) * 2);
}

function computeTargetDimensions(w: number, h: number, resolution: EncoderResolution): [number, number] {
  const short = Math.min(w, h);
  const long = Math.max(w, h);
  if (resolution === '1080p') {
    if (short > 1080) {
      const s = 1080 / short;
      return [makeEven(Math.round(w * s)), makeEven(Math.round(h * s))];
    }
    return [makeEven(w), makeEven(h)];
  }
  if (short > 2160 || long > 3840) {
    const s = Math.min(2160 / short, 3840 / long);
    return [makeEven(Math.round(w * s)), makeEven(Math.round(h * s))];
  }
  return [makeEven(w), makeEven(h)];
}

function basenameNoExt(p: string): string {
  const seg = p.split(/[\\/]/).pop() || 'clip';
  const dot = seg.lastIndexOf('.');
  return dot > 0 ? seg.slice(0, dot) : seg;
}

function sanitizeClipName(raw: string): string {
  const cleaned = raw.trim().replace(/[<>:"/\\|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  return cleaned || 'clip';
}

function formatFps(fps: number): string {
  const r = Math.round(fps * 1000) / 1000;
  return Number.isInteger(r) ? `${r}` : `${r}`.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

export const EncoderView: React.FC<EncoderViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  queuedCount,
  onStartEncoder,
  onCancelEncoder,
  onNotify,
}) => {
  const prefs = settings.uiPreferences.encoder;
  const activeRes: EncoderResolution = prefs.resolution === '4k' ? '4k' : '1080p';
  const preset1080p = prefs.preset1080p ?? { rateMode: 'crf' as const, crf: 12, bitrateKbps: 9000 };
  const preset4k = prefs.preset4k ?? { rateMode: 'crf' as const, crf: 19, bitrateKbps: 25000 };
  const savedResPreset = activeRes === '4k' ? preset4k : preset1080p;

  const activeRateMode: EncoderRateMode = prefs.rateMode === 'bitrate' ? 'bitrate' : 'crf';
  const activeCrf = Number.isFinite(prefs.crf) ? Math.max(0, Math.min(40, prefs.crf)) : savedResPreset.crf;
  const savedKbps =
    prefs.bitrateKbps && prefs.bitrateKbps > 0
      ? prefs.bitrateKbps
      : Math.round((prefs.bitrateMbps || savedResPreset.bitrateKbps / 1000) * 1000);

  const [kbpsDraft, setKbpsDraft] = useState<string>(String(savedKbps));
  const [clipName, setClipName] = useState('');
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    setKbpsDraft(String(savedKbps));
  }, [savedKbps]);

  const patchPrefs = (patch: Partial<EncoderPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        encoder: {
          ...prefs,
          preset: '',
          resolution: activeRes,
          rateMode: activeRateMode,
          crf: activeCrf,
          bitrateMbps: savedKbps / 1000,
          bitrateKbps: savedKbps,
          preset1080p,
          preset4k,
          ...patch,
        },
      },
    });
  };

  const handleSelectResolution = (nextRes: EncoderResolution) => {
    const targetPreset = nextRes === '4k' ? preset4k : preset1080p;
    const clampedCrf = Math.max(0, Math.min(40, Math.round(targetPreset.crf)));
    const clampedKbps = Math.max(250, Math.min(300000, Math.round(targetPreset.bitrateKbps)));
    setKbpsDraft(String(clampedKbps));
    patchPrefs({
      resolution: nextRes,
      rateMode: targetPreset.rateMode === 'bitrate' ? 'bitrate' : 'crf',
      crf: clampedCrf,
      bitrateKbps: clampedKbps,
      bitrateMbps: clampedKbps / 1000,
    });
  };

  const loadVideo = async (filePath: string) => {
    setProbing(true);
    try {
      const res = await requiemApi.media.probeFile(filePath);
      setProbe(res);
    } catch (e) {
      onNotify(typeof e === 'string' ? e : 'Could not inspect video file.');
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => {
    if (incomingFilePath) {
      void loadVideo(incomingFilePath);
      onClearIncomingFile();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingFilePath]);

  useEffect(() => {
    return requiemApi.window.onFileDrop((ev) => {
      if (ev.type === 'enter' || ev.type === 'over') {
        setDragging(true);
      } else if (ev.type === 'leave') {
        setDragging(false);
      } else if (ev.type === 'drop') {
        setDragging(false);
        const first = ev.paths[0];
        if (first) void loadVideo(first);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleBrowse = async () => {
    const picked = await requiemApi.fs.pickMediaFile();
    if (picked) await loadVideo(picked);
  };

  const targetDims = useMemo(() => {
    if (!probe?.width || !probe?.height) return null;
    return computeTargetDimensions(probe.width, probe.height, activeRes);
  }, [probe, activeRes]);

  const parsedKbps = useMemo(() => {
    const v = parseInt(kbpsDraft.replace(/[^\d]/g, ''), 10);
    return Number.isFinite(v) && v > 0 ? Math.max(250, Math.min(300000, v)) : savedKbps;
  }, [kbpsDraft, savedKbps]);

  const matchesSavedPreset =
    savedResPreset.rateMode === activeRateMode &&
    (activeRateMode === 'crf'
      ? Math.round(savedResPreset.crf) === activeCrf
      : Math.round(savedResPreset.bitrateKbps) === parsedKbps);

  const handleSaveAsDefault = () => {
    const updatedPreset = {
      rateMode: activeRateMode,
      crf: activeCrf,
      bitrateKbps: parsedKbps,
    };
    patchPrefs(
      activeRes === '4k'
        ? { preset4k: updatedPreset }
        : { preset1080p: updatedPreset }
    );
    onNotify(`Saved ${activeRes === '4k' ? '4K' : '1080p'} default preset.`);
  };

  const estimatedMb = useMemo(() => {
    if (!probe?.duration || activeRateMode !== 'bitrate') return null;
    const totalKbps = parsedKbps + 320;
    return ((totalKbps * 1000) / 8 * probe.duration) / (1024 * 1024);
  }, [probe, activeRateMode, parsedKbps]);

  const resolvedStem = useMemo(() => {
    if (clipName.trim()) return sanitizeClipName(clipName);
    if (probe) return sanitizeClipName(basenameNoExt(probe.path));
    return 'clip';
  }, [clipName, probe]);

  const predictedFilename = `${resolvedStem}.mp4`;

  const handleStart = () => {
    if (!probe) return;
    const dims = targetDims ? `${targetDims[0]}×${targetDims[1]}` : activeRes.toUpperCase();
    const rateTxt =
      activeRateMode === 'bitrate' ? `${parsedKbps} kbps` : `RF ${activeCrf}`;
    const cleanName = clipName.trim() ? sanitizeClipName(clipName) : '';
    onStartEncoder(
      {
        id: `enc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        clipName: cleanName,
        preset: '',
        resolution: activeRes,
        rateMode: activeRateMode,
        crf: activeCrf,
        bitrateMbps: parsedKbps / 1000,
        bitrateKbps: parsedKbps,
        outputDir: settings.encoderDir,
      },
      `${cleanName || probe.fileName} (${dims} · ${rateTxt})`
    );
  };

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">Encoder</h1>
          <p className="rq-page-subtitle">H.264 · Source FPS · 320k AAC</p>
        </div>

        {queuedCount > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="rq-meta-badge">{queuedCount} queued</span>
          </div>
        )}
      </div>

      <div className="rq-svfi-grid">
        {/* Left Column: Preview + Output & Encode CTA */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>
              <span>Source Video</span>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button type="button" className="rq-btn-ghost" onClick={() => void handleBrowse()}>
                  <Film size={13} />
                  <span>{probe ? 'Replace' : 'Browse File'}</span>
                </button>
                {probe && (
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    aria-label="Clear clip"
                    onClick={() => setProbe(null)}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>

            {!probe ? (
              <button
                type="button"
                className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                style={{ aspectRatio: '16 / 9', minHeight: '220px' }}
                onClick={() => void handleBrowse()}
              >
                <Upload size={26} aria-hidden="true" style={{ color: 'var(--ink-secondary)' }} />
                <div style={{ fontSize: '14px', fontWeight: 500 }}>
                  {probing ? 'Reading video stream...' : 'Drop a video or click to browse'}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                  MP4 · MOV · MKV · AVI · WEBM
                </div>
              </button>
            ) : (
              <>
                <VideoPreviewPlayer
                  filePath={probe.path}
                  fps={probe.fps}
                  duration={probe.duration}
                  codec={probe.codec}
                />

                <div className="rq-meta-pills" style={{ marginTop: 0 }}>
                  {probe.width && probe.height && targetDims && (
                    <span className="rq-meta-badge">
                      {probe.width}×{probe.height} → {targetDims[0]}×{targetDims[1]}
                    </span>
                  )}
                  {probe.fps && <span className="rq-meta-badge">{formatFps(probe.fps)} fps</span>}
                  {probe.codec && <span className="rq-meta-badge">{probe.codec}</span>}
                  <span className="rq-meta-badge">
                    {(probe.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                  </span>
                </div>
              </>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '2px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <span className="rq-card-title" style={{ marginBottom: 0 }}>CLIP</span>
                <span
                  className="mono"
                  style={{
                    fontSize: '11px',
                    color: 'var(--ink-secondary)',
                    maxWidth: '280px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={predictedFilename}
                >
                  {predictedFilename}
                </span>
              </div>
              <input
                className="rq-input mono"
                value={clipName}
                onChange={(e) => setClipName(e.target.value)}
              />
            </div>
          </section>

          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                backgroundColor: 'var(--bg-rail)',
                borderRadius: 'var(--radius-control)',
                padding: '8px 10px',
              }}
            >
              <span
                className="mono"
                style={{
                  fontSize: '11.5px',
                  color: 'var(--ink-secondary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={settings.encoderDir}
              >
                {settings.encoderDir}
              </span>
              <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                <button
                  type="button"
                  className="rq-btn-ghost"
                  onClick={async () => {
                    const picked = await requiemApi.fs.pickDirectory(settings.encoderDir);
                    if (picked) {
                      onUpdateSettings({ ...settings, encoderDir: picked });
                    }
                  }}
                >
                  Browse
                </button>
                <button
                  type="button"
                  className="rq-btn-ghost"
                  title="Open Folder"
                  onClick={() => void requiemApi.fs.openFolder(settings.encoderDir)}
                >
                  <FolderOpen size={13} />
                </button>
              </div>
            </div>

            <button
              type="button"
              className="rq-btn-cta"
              disabled={!probe}
              onClick={handleStart}
            >
              <Gauge size={15} />
              <span>
                {activeJob
                  ? 'Queue Encode'
                  : probe && targetDims
                    ? `Encode ${targetDims[0]}×${targetDims[1]} MP4`
                    : 'Encode Video'}
              </span>
            </button>

            {activeJob && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '4px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '13px', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {activeJob.title}
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                      {activeJob.stage}
                      {activeJob.speed ? ` · ${activeJob.speed}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="mono" style={{ fontSize: '12px' }}>
                      {Math.round(activeJob.progress)}%
                    </span>
                    <button
                      type="button"
                      className="rq-btn-ghost"
                      onClick={() => onCancelEncoder(activeJob.id)}
                    >
                      <Square size={12} />
                      <span>Cancel</span>
                    </button>
                  </div>
                </div>
                <div className="rq-progress-track is-running">
                  <div
                    className="rq-progress-fill"
                    style={{ transform: `scaleX(${Math.max(0.02, activeJob.progress / 100)})` }}
                  />
                </div>
              </div>
            )}

            {!activeJob && latestCompleted?.status === 'completed' && latestCompleted.outputPath && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', paddingTop: '2px' }}>
                <button
                  type="button"
                  className="rq-btn-ghost"
                  onClick={() => void requiemApi.fs.revealFile(latestCompleted.outputPath!, latestCompleted.outputDir)}
                >
                  <FolderOpen size={13} />
                  <span>Open Folder</span>
                </button>
              </div>
            )}
          </section>
        </div>

        {/* Right Column: Clean Resolution & Bitrate Control */}
        <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {/* 1. Target Resolution */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>RESOLUTION</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                {targetDims ? `${targetDims[0]}×${targetDims[1]}` : activeRes.toUpperCase()}
              </span>
            </div>
            <SegmentedControl
              options={RESOLUTIONS}
              value={activeRes}
              onChange={handleSelectResolution}
              variant="subtle"
            />
          </div>

          {/* 2. Rate Control (RF 0..40 or Average Bitrate in kbps) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span>RATE CONTROL</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                  {activeRateMode === 'crf'
                    ? `RF ${activeCrf}`
                    : `${parsedKbps} kbps (${(parsedKbps / 1000).toFixed(1)} Mbps)${estimatedMb ? ` · ~${estimatedMb.toFixed(1)} MB` : ''}`}
                </span>
                {!matchesSavedPreset && (
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    style={{ height: '24px', padding: '0 8px', fontSize: '10.5px', textTransform: 'none', letterSpacing: 0 }}
                    onClick={handleSaveAsDefault}
                    title={`Save as ${activeRes === '4k' ? '4K' : '1080p'} default preset`}
                  >
                    Save Preset
                  </button>
                )}
              </div>
            </div>

            <SegmentedControl
              options={RATE_MODES}
              value={activeRateMode}
              onChange={(rateMode) => patchPrefs({ rateMode })}
              variant="subtle"
            />

            {activeRateMode === 'crf' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '2px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <input
                    type="range"
                    min={0}
                    max={40}
                    step={1}
                    value={activeCrf}
                    onChange={(e) => patchPrefs({ crf: Number(e.target.value) })}
                    aria-label="Constant Quality RF"
                    className="rq-slider"
                    style={{ flex: 1 }}
                  />
                  <input
                    type="number"
                    min={0}
                    max={40}
                    value={activeCrf}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v)) {
                        patchPrefs({ crf: Math.max(0, Math.min(40, Math.round(v))) });
                      }
                    }}
                    className="rq-input mono"
                    style={{ width: '76px', textAlign: 'right' }}
                  />
                </div>
                <div
                  className="mono"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '11px',
                    color: 'var(--ink-muted)',
                  }}
                >
                  <span>0</span>
                  <span>20</span>
                  <span>40</span>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '2px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={kbpsDraft}
                    onChange={(e) => {
                      const cleaned = e.target.value.replace(/[^\d]/g, '');
                      setKbpsDraft(cleaned);
                      const parsed = parseInt(cleaned, 10);
                      if (Number.isFinite(parsed) && parsed >= 250) {
                        const clamped = Math.min(300000, parsed);
                        patchPrefs({ bitrateKbps: clamped, bitrateMbps: clamped / 1000 });
                      }
                    }}
                    onBlur={() => {
                      setKbpsDraft(String(parsedKbps));
                      patchPrefs({ bitrateKbps: parsedKbps, bitrateMbps: parsedKbps / 1000 });
                    }}
                    placeholder="9000"
                    className="rq-input mono"
                    style={{ flex: 1 }}
                  />
                  <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)', flexShrink: 0 }}>
                    kbps ({(parsedKbps / 1000).toFixed(1)} Mbps)
                  </span>
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
