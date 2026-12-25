import React, { useEffect, useMemo, useState } from 'react';
import { Film, FolderOpen, Gauge, Square, Upload, X } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { VideoPreviewPlayer } from '../components/VideoPreviewPlayer';
import type {
  AppSettings,
  EncoderPreferences,
  EncoderPreset,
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
  queuedCount: number;
  onStartEncoder: (req: EncoderRequest, title: string) => void;
  onCancelEncoder: (id: string) => void;
  onNotify: (msg: string) => void;
}

const PRESETS: Array<{ value: EncoderPreset; label: string; desc: string }> = [
  {
    value: 'xw_tt',
    label: 'XW - TT (TikTok)',
    desc: '1080p short-edge · RF 12 crisp master · Same FPS · 320k 48kHz AAC',
  },
  {
    value: 'xw_ig',
    label: 'XW - IG (Instagram)',
    desc: '4K resolution (up to 2160p) · RF 19 compact size · Same FPS · 320k AAC',
  },
];

const RESOLUTIONS: Array<{ value: EncoderResolution; label: string }> = [
  { value: '1080p', label: '1080p' },
  { value: '4k', label: '4K' },
];

const RATE_MODES: Array<{ value: EncoderRateMode; label: string }> = [
  { value: 'crf', label: 'Constant Quality (RF)' },
  { value: 'bitrate', label: 'Target Bitrate' },
];

const CRF_CHIPS = [12, 16, 19, 22];
const BITRATE_CHIPS = [15, 25, 45, 70];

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
  queuedCount,
  onStartEncoder,
  onCancelEncoder,
  onNotify,
}) => {
  const prefs = settings.uiPreferences.encoder;
  const activePreset: EncoderPreset = prefs.preset === 'xw_ig' ? 'xw_ig' : prefs.preset === 'custom' ? 'custom' : 'xw_tt';
  const activeRes: EncoderResolution = prefs.resolution === '4k' ? '4k' : '1080p';
  const activeRateMode: EncoderRateMode = prefs.rateMode === 'bitrate' ? 'bitrate' : 'crf';
  const activeCrf = Number.isFinite(prefs.crf) ? Math.max(8, Math.min(30, prefs.crf)) : 12;
  const activeBitrate = Number.isFinite(prefs.bitrateMbps) ? Math.max(2, Math.min(180, prefs.bitrateMbps)) : 25;

  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [dragging, setDragging] = useState(false);

  const patchPrefs = (patch: Partial<EncoderPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        encoder: {
          ...prefs,
          preset: activePreset,
          resolution: activeRes,
          rateMode: activeRateMode,
          crf: activeCrf,
          bitrateMbps: activeBitrate,
          ...patch,
        },
      },
    });
  };

  const applyPreset = (preset: 'xw_tt' | 'xw_ig') => {
    if (preset === 'xw_tt') {
      patchPrefs({ preset: 'xw_tt', resolution: '1080p', rateMode: 'crf', crf: 12 });
    } else {
      patchPrefs({ preset: 'xw_ig', resolution: '4k', rateMode: 'crf', crf: 19 });
    }
  };

  const loadVideo = async (filePath: string) => {
    setProbing(true);
    try {
      const res = await requiemApi.media.probeFile(filePath);
      setProbe(res);
    } catch (e) {
      onNotify(typeof e === 'string' ? e : 'Could not inspect selected video.');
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

  const estimatedMb = useMemo(() => {
    if (!probe?.duration || activeRateMode !== 'bitrate') return null;
    const totalKbps = activeBitrate * 1000 + 320;
    return ((totalKbps * 1000) / 8 * probe.duration) / (1024 * 1024);
  }, [probe, activeRateMode, activeBitrate]);

  const handleStart = () => {
    if (!probe) return;
    const dims = targetDims ? `${targetDims[0]}×${targetDims[1]}` : activeRes.toUpperCase();
    const rateTxt = activeRateMode === 'bitrate' ? `${activeBitrate} Mbps` : `RF ${activeCrf}`;
    onStartEncoder(
      {
        id: `enc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        preset: activePreset,
        resolution: activeRes,
        rateMode: activeRateMode,
        crf: activeCrf,
        bitrateMbps: activeBitrate,
        outputDir: settings.encoderDir,
      },
      `${probe.fileName} (${dims} · ${rateTxt})`
    );
  };

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">Encoder</h1>
          <p className="rq-page-subtitle">
            Social Media Mastering · H.264 High@L5.2 · Source FPS & 320k AAC
          </p>
        </div>

        {queuedCount > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="rq-meta-badge">{queuedCount} queued</span>
          </div>
        )}
      </div>

      <div className="rq-svfi-grid">
        {/* Left Column: Preview Card + Separate Folder/CTA Container Below */}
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
                  {probing ? 'Reading video stream...' : 'Drop a video clip or click to browse'}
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
                  {probe.fps && <span className="rq-meta-badge">{formatFps(probe.fps)} fps (Source)</span>}
                  {probe.codec && <span className="rq-meta-badge">{probe.codec}</span>}
                  <span className="rq-meta-badge">
                    {(probe.sizeBytes / (1024 * 1024)).toFixed(1)} MB src
                  </span>
                </div>
              </>
            )}
          </section>

          {/* Separate Container: Output Folder + Start CTA */}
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
                  title="Open Encoder Output Folder"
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
          </section>
        </div>

        {/* Right Column: Platform Presets, 1080p/4K Resolution & Quality/Bitrate */}
        <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* 1. Platform Presets */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>PRESET</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                HANDBRAKE XW MATCH
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {PRESETS.map((p) => {
                const active = activePreset === p.value;
                return (
                  <button
                    key={p.value}
                    type="button"
                    aria-pressed={active}
                    className={`rq-model-item ${active ? 'active' : ''}`}
                    onClick={() => applyPreset(p.value as 'xw_tt' | 'xw_ig')}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '13.5px', fontWeight: 600 }}>{p.label}</div>
                      <div
                        style={{
                          fontSize: '11.5px',
                          color: active ? '#404040' : 'var(--ink-secondary)',
                          marginTop: '3px',
                        }}
                      >
                        {p.desc}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. Target Resolution */}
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
              onChange={(resolution) => patchPrefs({ resolution })}
              variant="subtle"
            />
            <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '6px' }}>
              Preserves portrait (9:16), landscape (16:9), and square (1:1) aspect ratios automatically without upscaling.
            </div>
          </div>

          {/* 3. Rate Control (RF Constant Quality or Target Bitrate) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>QUALITY & BITRATE</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                {activeRateMode === 'crf'
                  ? `RF ${activeCrf}`
                  : `${activeBitrate} Mbps${estimatedMb ? ` (~${estimatedMb.toFixed(1)} MB)` : ''}`}
              </span>
            </div>

            <SegmentedControl
              options={RATE_MODES}
              value={activeRateMode}
              onChange={(rateMode) => patchPrefs({ rateMode })}
              variant="subtle"
            />

            {activeRateMode === 'crf' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px' }}>
                  {CRF_CHIPS.map((rf) => (
                    <button
                      key={rf}
                      type="button"
                      aria-pressed={activeCrf === rf}
                      className={`rq-chip ${activeCrf === rf ? 'active' : ''}`}
                      onClick={() => patchPrefs({ crf: rf })}
                    >
                      RF {rf}
                    </button>
                  ))}
                </div>
                <input
                  type="range"
                  min={8}
                  max={28}
                  step={1}
                  value={activeCrf}
                  onChange={(e) => patchPrefs({ crf: Number(e.target.value) })}
                  aria-label="Constant Quality RF"
                  className="rq-slider"
                />
                <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                  Lower RF = higher bitrate & sharper detail (12 for TikTok 1080p, 19 for compact 4K).
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px' }}>
                  {BITRATE_CHIPS.map((mbps) => (
                    <button
                      key={mbps}
                      type="button"
                      aria-pressed={activeBitrate === mbps}
                      className={`rq-chip ${activeBitrate === mbps ? 'active' : ''}`}
                      onClick={() => patchPrefs({ bitrateMbps: mbps })}
                    >
                      {mbps} Mbps
                    </button>
                  ))}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <input
                    type="range"
                    min={4}
                    max={120}
                    step={1}
                    value={activeBitrate}
                    onChange={(e) => patchPrefs({ bitrateMbps: Number(e.target.value) })}
                    aria-label="Target Bitrate Mbps"
                    className="rq-slider"
                    style={{ flex: 1 }}
                  />
                  <input
                    type="number"
                    min={2}
                    max={200}
                    value={activeBitrate}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v)) patchPrefs({ bitrateMbps: v });
                    }}
                    className="rq-input mono"
                    style={{ width: '82px', textAlign: 'right' }}
                  />
                </div>
              </div>
            )}
          </div>

          <div
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderRadius: 'var(--radius-control)',
              padding: '10px 12px',
              fontSize: '11.5px',
              color: 'var(--ink-secondary)',
              lineHeight: 1.45,
            }}
            className="mono"
          >
            H.264 x264 Medium · High@L5.2 · keyint=30 bframes=2 · BT.709 · Source FPS · 320k 48kHz AAC · Faststart
          </div>
        </section>
      </div>
    </div>
  );
};
