import React, { useEffect, useMemo, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronUp,
  Film,
  FolderOpen,
  FolderPlus,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { formatTimestamp, TrimTimeline } from '../components/TrimTimeline';
import type {
  AppSettings,
  EngineStatus,
  MediaProbeResult,
  QueueJob,
  SvfiEncoder,
  SvfiFactor,
  SvfiModelId,
  SvfiPreferences,
  SvfiRequest,
  SvfiSmoothnessMode,
} from '../types/requiem';

interface SvfiViewProps {
  settings: AppSettings;
  engineStatus: EngineStatus | null;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  queuedCount: number;
  latestCompleted: QueueJob | undefined;
  onStartSvfi: (req: SvfiRequest, fileName: string) => void;
  onCancelSvfi: (id: string) => void;
  onNotify: (msg: string) => void;
}

const FACTORS: SvfiFactor[] = [2, 4, 8, 10, 12, 16];

const ENCODERS: Array<{ value: SvfiEncoder; label: string; ext: string; hint: string }> = [
  { value: 'h264_hw', label: 'H.264', ext: 'mp4', hint: 'Universal · Explorer Thumbnails + AE + Player' },
  { value: 'hevc_hw', label: 'HEVC', ext: 'mp4', hint: 'Compact High-FPS · Hardware NVENC' },
  { value: 'avi_lossless', label: 'AVI Lossless', ext: 'avi', hint: 'Lossless RGB UtVideo · Direct AE / Premiere' },
  { value: 'prores_422_hq', label: 'ProRes 422', ext: 'mov', hint: '10-bit Master MOV · Editing Standard' },
  { value: 'mov', label: 'MOV', ext: 'mov', hint: 'QuickTime High-Profile · Thumbnails + AE' },
  { value: 'png_seq', label: 'PNG Seq', ext: 'png', hint: 'Lossless Frame Sequence Folder' },
];

const SMOOTHNESS_MODES: Array<{ value: SvfiSmoothnessMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'anime', label: 'Anime Dedup' },
];

function basenameNoExt(p: string): string {
  const seg = p.split(/[\\/]/).pop() || 'clip';
  const dot = seg.lastIndexOf('.');
  return dot > 0 ? seg.slice(0, dot) : seg;
}

function basename(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

function sanitizeClipName(raw: string): string {
  const cleaned = raw.trim().replace(/[<>:"/\\|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  return cleaned || 'clip';
}

function computeNtscOutputFps(srcFps: number, factor: number): number {
  const bases = [24, 30, 48, 60, 90, 120, 240];
  for (const b of bases) {
    const ntsc = (b * 1000) / 1001;
    if (Math.abs(srcFps - ntsc) < 0.06) {
      return (b * 1000 * factor) / 1001;
    }
  }
  return srcFps * factor;
}

function formatFps(fps: number): string {
  const r = Math.round(fps * 1000) / 1000;
  return Number.isInteger(r) ? `${r}` : `${r}`.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

function pickValidEncoder(raw: string): SvfiEncoder {
  const match = ENCODERS.find((e) => e.value === raw);
  return match ? match.value : 'h264_hw';
}

export const SvfiView: React.FC<SvfiViewProps> = ({
  settings,
  engineStatus,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  queuedCount,
  latestCompleted,
  onStartSvfi,
  onCancelSvfi,
  onNotify,
}) => {
  const prefs = settings.uiPreferences.svfi;
  const activeEncoder = pickValidEncoder(prefs.encoder);
  const activeSmoothness: SvfiSmoothnessMode = prefs.smoothnessMode === 'anime' ? 'anime' : 'off';

  const [sourceMode, setSourceMode] = useState<'single' | 'folder'>('single');
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [clipName, setClipName] = useState('');

  const [folderPath, setFolderPath] = useState<string>('');
  const [folderVideos, setFolderVideos] = useState<string[]>([]);
  const [previewUrl, setPreviewUrl] = useState<string>('');

  const [trimEnabled, setTrimEnabled] = useState(false);
  const [trimStart, setTrimStart] = useState('00:00');
  const [trimEnd, setTrimEnd] = useState('00:00');
  const [showLog, setShowLog] = useState(prefs.showLog);

  const patchSvfi = (patch: Partial<SvfiPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        svfi: {
          ...prefs,
          fpsMode: 'multiplier',
          model: 'rife-v4.26',
          encoder: activeEncoder,
          smoothnessMode: activeSmoothness,
          ...patch,
        },
      },
    });
  };

  const loadSingleVideo = async (filePath: string) => {
    setSourceMode('single');
    setProbing(true);
    try {
      const res = await requiemApi.media.probeFile(filePath);
      setProbe(res);
      setPreviewUrl(convertFileSrc(res.path));
      setClipName(basenameNoExt(res.path));
      setTrimEnabled(false);
      setTrimStart('00:00');
      setTrimEnd(formatTimestamp(res.duration || 0));
    } catch (e) {
      onNotify(typeof e === 'string' ? e : 'Could not probe video file.');
    } finally {
      setProbing(false);
    }
  };

  const loadFolder = async (dirPath: string) => {
    try {
      const files = await requiemApi.fs.listVideosInFolder(dirPath);
      setSourceMode('folder');
      setFolderPath(dirPath);
      setFolderVideos(files);
      if (files.length === 0) {
        onNotify('No supported videos found in that folder.');
      } else {
        setPreviewUrl(convertFileSrc(files[0]));
      }
    } catch {
      onNotify('Could not read selected folder.');
    }
  };

  useEffect(() => {
    if (incomingFilePath) {
      void loadSingleVideo(incomingFilePath);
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
        if (!first) return;
        const hasVideoExt = /\.(mp4|mov|mkv|avi|webm|m4v|flv|ts)$/i.test(first);
        if (hasVideoExt) {
          void loadSingleVideo(first);
        } else {
          void loadFolder(first);
        }
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleBrowseFile = async () => {
    const picked = await requiemApi.fs.pickMediaFile();
    if (picked) {
      await loadSingleVideo(picked);
    }
  };

  const handleBrowseFolder = async () => {
    const picked = await requiemApi.fs.pickDirectory(folderPath || settings.svfiDir);
    if (picked) {
      await loadFolder(picked);
    }
  };

  const srcFps = probe?.fps && probe.fps > 0.1 ? probe.fps : 60;
  const computedOutFps = computeNtscOutputFps(srcFps, prefs.factor);
  const encoderInfo = ENCODERS.find((e) => e.value === activeEncoder) || ENCODERS[0];

  const predictedFilename = useMemo(() => {
    const stem = sanitizeClipName(clipName || (probe ? basenameNoExt(probe.path) : 'clip'));
    const fpsStr = formatFps(computedOutFps);
    const base = `${stem}-${prefs.factor}x-SVFI-${fpsStr}fps`;
    return activeEncoder === 'png_seq' ? `${base}/%08d.png` : `${base}.${encoderInfo.ext}`;
  }, [clipName, probe, prefs.factor, computedOutFps, activeEncoder, encoderInfo.ext]);

  const bestModel: SvfiModelId = engineStatus?.rifeModels.includes('rife-v4.26')
    ? 'rife-v4.26'
    : engineStatus?.rifeModels.includes('rife-v4.22')
      ? 'rife-v4.22'
      : (engineStatus?.rifeModels[0] as SvfiModelId) || 'rife-v4.26';

  const makeRequest = (inputPath: string, customClipName: string, allowTrim: boolean): SvfiRequest => ({
    id: `svfi_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    inputPath,
    clipName: sanitizeClipName(customClipName || basenameNoExt(inputPath)),
    model: bestModel,
    fpsMode: 'multiplier',
    factor: prefs.factor,
    targetFps: 240,
    encoder: activeEncoder,
    tenBit: false,
    sceneGuard: true,
    sceneSensitivity: 'balanced',
    dedupEnabled: activeSmoothness === 'anime',
    dedupThreshold: 1.8,
    flowScale: 'auto',
    temporalTta: true,
    spatialTta: false,
    deblock: prefs.detailEnhance,
    casSharpen: prefs.detailEnhance,
    detailEnhance: prefs.detailEnhance,
    removeCaptions: prefs.removeCaptions,
    keepAudio: true,
    safeFpsCap: false,
    trimEnabled: allowTrim && trimEnabled && !!probe?.duration,
    trimStart,
    trimEnd,
    outputDir: settings.svfiDir,
  });

  const handleInterpolate = () => {
    if (sourceMode === 'folder') {
      if (folderVideos.length === 0) {
        onNotify('Pick a folder containing video clips first.');
        return;
      }
      folderVideos.forEach((videoPath) => {
        const name = basenameNoExt(videoPath);
        onStartSvfi(makeRequest(videoPath, name, false), `${name} (${prefs.factor}x)`);
      });
      onNotify(`Queued ${folderVideos.length} clip(s) from folder`);
      return;
    }

    if (!probe) {
      onNotify('Select a source video first.');
      return;
    }
    const cleanName = sanitizeClipName(clipName || basenameNoExt(probe.path));
    onStartSvfi(makeRequest(probe.path, cleanName, true), `${cleanName} (${prefs.factor}x)`);
  };

  const canStart = sourceMode === 'folder' ? folderVideos.length > 0 : Boolean(probe);

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">SVFI Interpolation</h1>
          <p className="rq-page-subtitle">
            {bestModel.toUpperCase()} · Scene-Cut Guard · Visually Lossless Output
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {queuedCount > 0 && (
            <span className="rq-meta-badge">{queuedCount} queued</span>
          )}
          <span className="rq-meta-badge">
            {engineStatus?.rifeReady ? 'RIFE Vulkan Ready' : 'Engine Offline'}
          </span>
        </div>
      </div>

      <div className="rq-svfi-grid">
        {/* LEFT COLUMN: Horizontal 16:9 Source Preview OR Folder Queue */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
              <div style={{ width: '210px' }}>
                <SegmentedControl
                  options={[
                    { value: 'single' as const, label: 'Single Clip' },
                    { value: 'folder' as const, label: 'Full Folder' },
                  ]}
                  value={sourceMode}
                  onChange={(m) => setSourceMode(m)}
                  variant="subtle"
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                {sourceMode === 'single' ? (
                  <>
                    <button type="button" className="rq-btn-ghost" onClick={() => void handleBrowseFile()}>
                      <Film size={13} />
                      <span>{probe ? 'Replace' : 'Browse File'}</span>
                    </button>
                    {probe && (
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        title="Clear clip"
                        onClick={() => {
                          setProbe(null);
                          setPreviewUrl('');
                          setClipName('');
                        }}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </>
                ) : (
                  <button type="button" className="rq-btn-ghost" onClick={() => void handleBrowseFolder()}>
                    <FolderPlus size={13} />
                    <span>{folderPath ? 'Change Folder' : 'Pick Folder'}</span>
                  </button>
                )}
              </div>
            </div>

            {sourceMode === 'single' ? (
              !probe ? (
                <div
                  className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                  style={{ aspectRatio: '16 / 9', minHeight: '220px' }}
                  onClick={() => void handleBrowseFile()}
                >
                  <Upload size={26} style={{ color: 'var(--ink-secondary)' }} />
                  <div style={{ fontSize: '14px', fontWeight: 500 }}>
                    {probing ? 'Reading video stream...' : 'Drop a video clip or click to browse'}
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                    MP4 · MOV · MKV · AVI · WEBM
                  </div>
                </div>
              ) : (
                <>
                  {/* Horizontal 16:9 Playable Preview */}
                  <div className="rq-preview-stage">
                    <video
                      key={previewUrl}
                      src={previewUrl}
                      controls
                      preload="metadata"
                      playsInline
                    />
                  </div>

                  {/* Clean Metadata Row */}
                  <div className="rq-meta-pills" style={{ marginTop: 0 }}>
                    {probe.width && probe.height && (
                      <span className="rq-meta-badge">
                        {probe.width}×{probe.height}
                      </span>
                    )}
                    {probe.fps && (
                      <span className="rq-meta-badge">{formatFps(probe.fps)} fps</span>
                    )}
                    {probe.duration > 0 && (
                      <span className="rq-meta-badge">{formatTimestamp(probe.duration)}</span>
                    )}
                    <span className="rq-meta-badge">
                      → {formatFps(computedOutFps)} fps
                    </span>
                  </div>

                  {/* Clip Name + Output Filename Preview */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                      <span style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>Clip Name</span>
                      <span
                        className="mono"
                        style={{
                          fontSize: '11px',
                          color: 'var(--ink-muted)',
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
                      placeholder="s3"
                    />
                  </div>

                  {/* Compact Trim Range Toggle */}
                  {probe.duration > 0.25 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>Trim Clip Range</span>
                        <ToggleSwitch checked={trimEnabled} onChange={setTrimEnabled} label="Trim Clip Range" />
                      </div>
                      {trimEnabled && (
                        <TrimTimeline
                          durationSec={probe.duration}
                          trimStart={trimStart}
                          trimEnd={trimEnd}
                          onChange={(s, e) => {
                            setTrimStart(s);
                            setTrimEnd(e);
                          }}
                        />
                      )}
                    </div>
                  )}
                </>
              )
            ) : !folderPath ? (
              <div
                className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                style={{ aspectRatio: '16 / 9', minHeight: '220px' }}
                onClick={() => void handleBrowseFolder()}
              >
                <FolderPlus size={26} style={{ color: 'var(--ink-secondary)' }} />
                <div style={{ fontSize: '14px', fontWeight: 500 }}>
                  Drop a folder or click to select clips directory
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                  Interpolates every clip in the folder sequentially with SVFI naming
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    backgroundColor: 'var(--bg-rail)',
                    borderRadius: 'var(--radius-control)',
                    padding: '10px 12px',
                  }}
                >
                  <span
                    className="mono"
                    style={{ fontSize: '12px', color: 'var(--ink-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={folderPath}
                  >
                    {folderPath}
                  </span>
                  <span className="rq-meta-badge">{folderVideos.length} clips</span>
                </div>

                {previewUrl && (
                  <div className="rq-preview-stage">
                    <video key={previewUrl} src={previewUrl} controls preload="metadata" playsInline />
                  </div>
                )}

                {folderVideos.length > 0 && (
                  <div
                    style={{
                      maxHeight: '160px',
                      overflowY: 'auto',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      backgroundColor: 'var(--bg-rail)',
                      borderRadius: 'var(--radius-control)',
                      padding: '8px',
                    }}
                  >
                    {folderVideos.map((fp, i) => {
                      const url = convertFileSrc(fp);
                      const isSelected = previewUrl === url;
                      return (
                        <button
                          key={fp}
                          type="button"
                          onClick={() => setPreviewUrl(url)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '6px 10px',
                            borderRadius: '6px',
                            backgroundColor: isSelected ? 'var(--bg-hover)' : 'transparent',
                            color: isSelected ? 'var(--ink-primary)' : 'var(--ink-secondary)',
                            fontSize: '12px',
                            textAlign: 'left',
                          }}
                        >
                          <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {i + 1}. {basename(fp)}
                          </span>
                          <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', flexShrink: 0, marginLeft: '8px' }}>
                            {prefs.factor}x · .{encoderInfo.ext}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Active or Recent Progress Strip */}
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
                        onClick={() => onCancelSvfi(activeJob.id)}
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
                      <div style={{ fontSize: '11.5px', color: latestCompleted.status === 'failed' ? 'var(--ink-secondary)' : 'var(--ink-muted)' }}>
                        {latestCompleted.status === 'completed'
                          ? 'Ready for editing'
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

              {(activeJob?.logs.length || latestCompleted?.logs.length) ? (
                <div>
                  <button
                    type="button"
                    className="rq-accordion-trigger"
                    onClick={() => {
                      const next = !showLog;
                      setShowLog(next);
                      patchSvfi({ showLog: next });
                    }}
                  >
                    <span>Process Log</span>
                    {showLog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                  <div className={`rq-accordion ${showLog ? 'open' : ''}`}>
                    <div className="rq-accordion-inner">
                      <div className="rq-log-panel">
                        {(activeJob || latestCompleted)?.logs.map((line, i) => (
                          <div key={i}>{line}</div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}
            </section>
          )}
        </div>

        {/* RIGHT COLUMN: Focused Controls */}
        <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Multiplier */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>MULTIPLIER</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                {probe ? `${prefs.factor}x → ${formatFps(computedOutFps)} fps` : `${prefs.factor}x`}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '6px' }}>
              {FACTORS.map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`rq-seg-btn ${prefs.factor === f ? 'active' : ''}`}
                  style={{ height: '32px' }}
                  onClick={() => patchSvfi({ factor: f })}
                >
                  {f}x
                </button>
              ))}
            </div>
          </div>

          {/* Output Encoder */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>OUTPUT ENCODER</span>
              <span style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>{encoderInfo.ext.toUpperCase()}</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
              {ENCODERS.map((enc) => (
                <button
                  key={enc.value}
                  type="button"
                  className={`rq-flag-chip ${activeEncoder === enc.value ? 'active' : ''}`}
                  style={{ justifyContent: 'center', fontWeight: 500 }}
                  onClick={() => patchSvfi({ encoder: enc.value })}
                >
                  <span>{enc.label}</span>
                </button>
              ))}
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '6px' }}>
              {encoderInfo.hint}
            </div>
          </div>

          {/* Smoothness Optimization */}
          <div>
            <div className="rq-card-title">SMOOTHNESS OPTIMIZATION</div>
            <SegmentedControl
              options={SMOOTHNESS_MODES}
              value={activeSmoothness}
              onChange={(m) =>
                patchSvfi({
                  smoothnessMode: m,
                  dedupEnabled: m === 'anime',
                  dedupThreshold: 1.8,
                })
              }
              variant="subtle"
            />
          </div>

          {/* Clean Quality & Caption Removal Toggles */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              backgroundColor: 'var(--bg-rail)',
              borderRadius: 'var(--radius-control)',
              padding: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
              <div>
                <div style={{ fontSize: '13px', fontWeight: 500 }}>Enhance Details</div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                  Clean source compression & crisp edge restore
                </div>
              </div>
              <ToggleSwitch
                checked={prefs.detailEnhance}
                onChange={(v) => patchSvfi({ detailEnhance: v, deblock: v, casSharpen: v })}
                label="Enhance Details"
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
              <div>
                <div style={{ fontSize: '13px', fontWeight: 500 }}>Remove Captions & Text</div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                  Auto-detect subtitles, UIDs & corner watermarks cleanly
                </div>
              </div>
              <ToggleSwitch
                checked={prefs.removeCaptions}
                onChange={(v) => patchSvfi({ removeCaptions: v })}
                label="Remove Captions & Text"
              />
            </div>
          </div>

          {/* Dedicated SVFI Output Folder */}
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
              title={settings.svfiDir}
            >
              {settings.svfiDir}
            </span>
            <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
              <button
                type="button"
                className="rq-btn-ghost"
                onClick={async () => {
                  const picked = await requiemApi.fs.pickDirectory(settings.svfiDir);
                  if (picked) {
                    onUpdateSettings({ ...settings, svfiDir: picked });
                  }
                }}
              >
                Browse
              </button>
              <button
                type="button"
                className="rq-btn-ghost"
                title="Open SVFI Output Folder"
                onClick={() => void requiemApi.fs.openFolder(settings.svfiDir)}
              >
                <FolderOpen size={13} />
              </button>
            </div>
          </div>

          {/* Primary CTA */}
          <button
            type="button"
            className="rq-btn-cta"
            disabled={!canStart}
            onClick={handleInterpolate}
          >
            <Sparkles size={15} />
            <span>
              {sourceMode === 'folder'
                ? folderVideos.length > 0
                  ? `Interpolate ${folderVideos.length} Clips (${prefs.factor}x)`
                  : 'Select Folder to Interpolate'
                : probe
                  ? `Interpolate ${prefs.factor}x → ${formatFps(computedOutFps)} fps`
                  : 'Select Source Video'}
            </span>
          </button>
        </section>
      </div>
    </div>
  );
};
