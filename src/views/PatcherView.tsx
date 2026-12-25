import React, { useEffect, useState } from 'react';
import { Film, FolderOpen, ShieldCheck, Square, Upload, X } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { VideoPreviewPlayer } from '../components/VideoPreviewPlayer';
import type {
  AppSettings,
  MediaProbeResult,
  PatcherHdrStrength,
  PatcherMode,
  PatcherPreferences,
  PatcherRequest,
  QueueJob,
} from '../types/requiem';

interface PatcherViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  queuedCount: number;
  latestCompleted: QueueJob | undefined;
  onStartPatcher: (req: PatcherRequest, title: string) => void;
  onCancelPatcher: (id: string) => void;
  onNotify: (msg: string) => void;
}

const MODES: Array<{ value: PatcherMode; label: string; desc: string }> = [
  {
    value: 'no_compression',
    label: 'No Compression 4K 120fps',
    desc: 'Lossless video copy + encoder SEI scrub + AAC tail patch so TikTok skips re-compression (up to 4K, 120 fps).',
  },
  {
    value: 'hdr',
    label: 'HDR',
    desc: 'Converts SDR BT.709 into 10-bit HEVC HDR10 (BT.2020 + PQ LUT + Mastering Display) + TikTok container patch (up to 1080p, 90 fps).',
  },
];

const HDR_STRENGTHS: Array<{ value: PatcherHdrStrength; label: string }> = [
  { value: 'natural', label: 'Natural (800 nits)' },
  { value: 'vivid', label: 'Vivid (1000 nits)' },
];

function formatFps(fps: number): string {
  const r = Math.round(fps * 1000) / 1000;
  return Number.isInteger(r) ? `${r}` : `${r}`.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

export const PatcherView: React.FC<PatcherViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  queuedCount,
  latestCompleted,
  onStartPatcher,
  onCancelPatcher,
  onNotify,
}) => {
  const prefs = settings.uiPreferences.patcher;
  const activeMode: PatcherMode = prefs.mode === 'hdr' ? 'hdr' : 'no_compression';
  const activeStrength: PatcherHdrStrength = prefs.hdrStrength === 'vivid' ? 'vivid' : 'natural';

  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [dragging, setDragging] = useState(false);

  const patchPrefs = (patch: Partial<PatcherPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        patcher: {
          ...prefs,
          ...patch,
        },
      },
    });
  };

  const loadVideo = async (filePath: string) => {
    setProbing(true);
    try {
      const res = await requiemApi.media.probeFile(filePath);
      setProbe(res);
    } catch (e) {
      onNotify(typeof e === 'string' ? e : 'Could not probe video file.');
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

  const limitWarning = React.useMemo(() => {
    if (!probe) return null;
    const w = probe.width || 0;
    const h = probe.height || 0;
    const fps = probe.fps || 0;
    const longEdge = Math.max(w, h);
    const shortEdge = Math.min(w, h);
    if (activeMode === 'no_compression') {
      if (w && h && (longEdge > 3840 || shortEdge > 2160)) {
        return `Clip is ${w}×${h}. No Compression supports up to 4K (3840×2160).`;
      }
      if (fps >= 120.01) {
        return `Clip is ${formatFps(fps)} fps. No Compression supports up to 120 fps.`;
      }
    } else {
      if (w && h && (shortEdge > 1080 || longEdge > 2400)) {
        return `Clip is ${w}×${h}. HDR mode accepts up to 1080p.`;
      }
      if (fps >= 90.01) {
        return `Clip is ${formatFps(fps)} fps. HDR mode accepts up to 90 fps.`;
      }
    }
    return null;
  }, [probe, activeMode]);

  const handleStart = () => {
    if (!probe) return;
    const modeLabel = activeMode === 'hdr' ? `HDR ${activeStrength}` : 'No Compression';
    onStartPatcher(
      {
        id: `patch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        mode: activeMode,
        hdrStrength: activeStrength,
        outputDir: settings.patcherDir,
      },
      `${probe.fileName} (${modeLabel})`
    );
  };

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">Patcher</h1>
          <p className="rq-page-subtitle">
            TikTok Upload Bypass · Zero-Compression Remux & SDR → HDR10 Mastering
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {queuedCount > 0 && <span className="rq-meta-badge">{queuedCount} queued</span>}
          <span className="rq-meta-badge">Shore Core Ready</span>
        </div>
      </div>

      <div className="rq-svfi-grid">
        {/* Left Column: Preview + Folder & Primary CTA Below Preview */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>
              <span>Source Clip</span>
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
                  {probing ? 'Inspecting clip...' : 'Drop a video clip or click to browse'}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                  MP4 · MOV · MKV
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
                  {probe.width && probe.height && (
                    <span className="rq-meta-badge">
                      {probe.width}×{probe.height}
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

            {/* Output Folder & Start Action Directly Below Preview */}
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                paddingTop: '4px',
              }}
            >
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
                  title={settings.patcherDir}
                >
                  {settings.patcherDir}
                </span>
                <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    onClick={async () => {
                      const picked = await requiemApi.fs.pickDirectory(settings.patcherDir);
                      if (picked) {
                        onUpdateSettings({ ...settings, patcherDir: picked });
                      }
                    }}
                  >
                    Browse
                  </button>
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    title="Open Patcher Output Folder"
                    onClick={() => void requiemApi.fs.openFolder(settings.patcherDir)}
                  >
                    <FolderOpen size={13} />
                  </button>
                </div>
              </div>

              <button
                type="button"
                className="rq-btn-cta"
                disabled={!probe || Boolean(limitWarning)}
                onClick={handleStart}
              >
                <ShieldCheck size={15} />
                <span>
                  {activeJob
                    ? activeMode === 'hdr'
                      ? 'Queue HDR Patch'
                      : 'Queue Patch'
                    : activeMode === 'hdr'
                      ? 'Convert HDR & Patch Video'
                      : 'Patch Video (Lossless)'}
                </span>
              </button>
            </div>
          </section>

          {(activeJob || latestCompleted) && (
            <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {activeJob ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '13.5px', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {activeJob.title}
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                        {activeJob.stage}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className="mono" style={{ fontSize: '12px' }}>
                        {Math.round(activeJob.progress)}%
                      </span>
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        onClick={() => onCancelPatcher(activeJob.id)}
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
                </>
              ) : (
                latestCompleted && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '13px', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {latestCompleted.title}
                      </div>
                      <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                        {latestCompleted.status === 'completed'
                          ? 'Ready for TikTok upload'
                          : latestCompleted.error || latestCompleted.status}
                      </div>
                    </div>
                    {latestCompleted.outputPath && (
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        onClick={() => void requiemApi.fs.revealFile(latestCompleted.outputPath!)}
                      >
                        <FolderOpen size={13} />
                        <span>Reveal</span>
                      </button>
                    )}
                  </div>
                )
              )}
            </section>
          )}
        </div>

        {/* Right Column: Two Core Bypass Modes */}
        <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>PATCHING MODE</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                {activeMode === 'no_compression' ? 'UP TO 4K · 120FPS' : 'HDR10 · BT.2020 PQ'}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {MODES.map((m) => {
                const active = activeMode === m.value;
                return (
                  <button
                    key={m.value}
                    type="button"
                    aria-pressed={active}
                    className={`rq-model-item ${active ? 'active' : ''}`}
                    onClick={() => patchPrefs({ mode: m.value })}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '13.5px', fontWeight: 600 }}>{m.label}</div>
                      <div
                        style={{
                          fontSize: '11.5px',
                          color: active ? '#404040' : 'var(--ink-secondary)',
                          marginTop: '3px',
                          lineHeight: 1.4,
                        }}
                      >
                        {m.desc}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {activeMode === 'hdr' && (
            <div>
              <div className="rq-card-title" style={{ marginBottom: '6px' }}>
                <span>HDR TONE PRESET</span>
              </div>
              <SegmentedControl
                options={HDR_STRENGTHS}
                value={activeStrength}
                onChange={(hdrStrength) => patchPrefs({ hdrStrength })}
                variant="subtle"
              />
            </div>
          )}

          {limitWarning && (
            <div
              style={{
                backgroundColor: 'var(--bg-active)',
                borderRadius: 'var(--radius-control)',
                padding: '10px 12px',
                fontSize: '12px',
                color: 'var(--ink-primary)',
                lineHeight: 1.4,
              }}
            >
              {limitWarning}
            </div>
          )}

          <div
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderRadius: 'var(--radius-control)',
              padding: '12px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              fontSize: '11.5px',
              color: 'var(--ink-secondary)',
              lineHeight: 1.45,
            }}
          >
            <div style={{ color: 'var(--ink-primary)', fontWeight: 600 }}>What this does locally</div>
            <div>· Strips encoder watermarks, timestamps, and SEI tags inside MP4 atoms cleanly</div>
            <div>· Applies the side-stereo AAC tail patch used for TikTok high-quality ingest</div>
            <div>· Preserves original H.264 / H.265 / Dolby Vision stream zero-loss (No Compression) or converts SDR to 10-bit PQ HDR10 (HDR)</div>
          </div>
        </section>
      </div>
    </div>
  );
};
