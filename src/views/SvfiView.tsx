import React, { useEffect, useMemo, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronUp,
  Film,
  FolderOpen,
  FolderPlus,
  SlidersHorizontal,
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
  SvfiFlowScale,
  SvfiModelId,
  SvfiPreferences,
  SvfiRequest,
  SvfiSceneSensitivity,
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

const MODELS: Array<{ id: SvfiModelId; label: string; hint: string }> = [
  {
    id: 'rife-v4.26',
    label: 'RIFE v4.26',
    hint: 'Default · Best face & line stability with lower warp distortion',
  },
  {
    id: 'rife-v4.22',
    label: 'RIFE v4.22',
    hint: 'Classic Flagship · Snappy in-between motion on fast edits',
  },
  {
    id: 'rife-v4.13',
    label: 'RIFE v4.13',
    hint: 'Anime Sharp · Crisp cel-shaded edges on 2D animation',
  },
];

const FACTORS: SvfiFactor[] = [2, 4, 8, 10, 12, 16];

const ENCODERS: Array<{ value: SvfiEncoder; label: string; ext: string; hint: string }> = [
  { value: 'h264_hw', label: 'H.264', ext: 'mp4', hint: 'MP4 High Profile · Explorer Thumbnails + AE + Media Player' },
  { value: 'hevc_hw', label: 'HEVC', ext: 'mp4', hint: 'Compact High-FPS MP4 · Hardware NVENC constqp 4' },
  { value: 'avi_lossless', label: 'AVI', ext: 'avi', hint: 'Lossless RGB (UtVideo) · Direct After Effects / Premiere' },
  { value: 'prores_422_hq', label: 'ProRes', ext: 'mov', hint: 'Apple ProRes 422 HQ 10-bit · Editing Master MOV' },
  { value: 'mov', label: 'MOV', ext: 'mov', hint: 'QuickTime High-Profile · Explorer Thumbnails + AE' },
  { value: 'png_seq', label: 'PNG Seq', ext: 'png', hint: 'Lossless Frame Sequence Folder (%08d.png)' },
];

const SMOOTHNESS_MODES: Array<{ value: SvfiSmoothnessMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'anime', label: 'Anime Dedup' },
];

const FLOW_SCALES: Array<{ value: SvfiFlowScale; label: string }> = [
  { value: 'auto', label: 'Auto (>1080p)' },
  { value: 'full', label: '1.0x Full' },
  { value: 'half', label: '0.5x UHD' },
];

const SCENE_SENS_OPTIONS: Array<{ value: SvfiSceneSensitivity; label: string }> = [
  { value: 'balanced', label: 'Balanced' },
  { value: 'strict', label: 'Strict' },
  { value: 'relaxed', label: 'Relaxed' },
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
    if (Math.abs(srcFps - ntsc) < b * 0.0004) {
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

function pickValidModel(raw: string, available: string[] | undefined): SvfiModelId {
  const listed = MODELS.find((m) => m.id === raw);
  if (listed && (!available || available.length === 0 || available.includes(listed.id))) {
    return listed.id;
  }
  if (available?.includes('rife-v4.26')) return 'rife-v4.26';
  if (available?.includes('rife-v4.22')) return 'rife-v4.22';
  return 'rife-v4.26';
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
  const activeModel = pickValidModel(prefs.model, engineStatus?.rifeModels);
  const activeSmoothness: SvfiSmoothnessMode =
    prefs.smoothnessMode === 'anime' || prefs.dedupEnabled ? 'anime' : 'off';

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
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showLog, setShowLog] = useState(prefs.showLog);

  const patchSvfi = (patch: Partial<SvfiPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        svfi: {
          ...prefs,
          fpsMode: 'multiplier',
          model: activeModel,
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
  const effectiveFactor =
    prefs.safeFpsCap && srcFps * prefs.factor > 480.05
      ? Math.max(2, Math.floor(480.05 / srcFps))
      : prefs.factor;
  const computedOutFps = computeNtscOutputFps(srcFps, effectiveFactor);
  const encoderInfo = ENCODERS.find((e) => e.value === activeEncoder) || ENCODERS[0];
  const modelInfo = MODELS.find((m) => m.id === activeModel) || MODELS[0];

  const resolvedSingleStem = useMemo(() => {
    if (clipName.trim()) return sanitizeClipName(clipName);
    if (probe) return sanitizeClipName(basenameNoExt(probe.path));
    return 'clip';
  }, [clipName, probe]);

  const predictedFilename = useMemo(() => {
    const fpsStr = formatFps(computedOutFps);
    const base = `${resolvedSingleStem}-${effectiveFactor}x-SVFI-${fpsStr}fps`;
    return activeEncoder === 'png_seq' ? `${base}/%08d.png` : `${base}.${encoderInfo.ext}`;
  }, [resolvedSingleStem, effectiveFactor, computedOutFps, activeEncoder, encoderInfo.ext]);

  const makeRequest = (inputPath: string, customClipName: string, allowTrim: boolean): SvfiRequest => ({
    id: `svfi_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    inputPath,
    clipName: sanitizeClipName(customClipName || basenameNoExt(inputPath)),
    model: activeModel,
    fpsMode: 'multiplier',
    factor: prefs.factor,
    targetFps: 240,
    encoder: activeEncoder,
    tenBit: prefs.tenBit,
    sceneGuard: prefs.sceneGuard,
    sceneSensitivity: prefs.sceneSensitivity || 'balanced',
    dedupEnabled: activeSmoothness === 'anime',
    dedupThreshold: 1.8,
    flowScale: prefs.flowScale || 'auto',
    temporalTta: prefs.temporalTta,
    spatialTta: prefs.spatialTta,
    deblock: prefs.detailEnhance,
    casSharpen: prefs.detailEnhance,
    detailEnhance: prefs.detailEnhance,
    removeCaptions: prefs.removeCaptions,
    keepAudio: prefs.keepAudio,
    safeFpsCap: prefs.safeFpsCap,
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
      const prefix = clipName.trim() ? `${sanitizeClipName(clipName)}-` : '';
      folderVideos.forEach((videoPath) => {
        const name = `${prefix}${basenameNoExt(videoPath)}`;
        onStartSvfi(makeRequest(videoPath, name, false), `${name} (${prefs.factor}x)`);
      });
      onNotify(`Queued ${folderVideos.length} clip(s) from folder`);
      return;
    }

    if (!probe) {
      onNotify('Select a source video first.');
      return;
    }
    const cleanName = resolvedSingleStem;
    onStartSvfi(makeRequest(probe.path, cleanName, true), `${cleanName} (${prefs.factor}x)`);
  };

  const canStart = sourceMode === 'folder' ? folderVideos.length > 0 : Boolean(probe);

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">SVFI Interpolation</h1>
          <p className="rq-page-subtitle">
            {modelInfo.label} · Optical Flow Frame Interpolation
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {queuedCount > 0 && <span className="rq-meta-badge">{queuedCount} queued</span>}
          <span className="rq-meta-badge">
            {engineStatus?.rifeReady ? 'RIFE Vulkan Ready' : 'Engine Offline'}
          </span>
        </div>
      </div>

      <div className="rq-svfi-grid">
        {/* LEFT COLUMN: 16:9 Source Preview / Folder Stage + Always-Visible Clip Name */}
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
                        aria-label="Clear clip"
                        title="Clear clip"
                        onClick={() => {
                          setProbe(null);
                          setPreviewUrl('');
                        }}
                      >
                        <X size={13} aria-hidden="true" />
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
                <button
                  type="button"
                  className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                  style={{ aspectRatio: '16 / 9', minHeight: '220px' }}
                  onClick={() => void handleBrowseFile()}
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
                  <div className="rq-preview-stage">
                    <video
                      key={previewUrl}
                      src={previewUrl}
                      controls
                      preload="metadata"
                      playsInline
                    />
                  </div>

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
                    <span className="rq-meta-badge">→ {formatFps(computedOutFps)} fps</span>
                  </div>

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
              <button
                type="button"
                className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                style={{ aspectRatio: '16 / 9', minHeight: '220px' }}
                onClick={() => void handleBrowseFolder()}
              >
                <FolderPlus size={26} aria-hidden="true" style={{ color: 'var(--ink-secondary)' }} />
                <div style={{ fontSize: '14px', fontWeight: 500 }}>
                  Drop a folder or click to select clips directory
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                  Interpolates every clip in the folder sequentially with SVFI naming
                </div>
              </button>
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
                      maxHeight: '150px',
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
                          className="rq-svfi-folder-row"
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

            {/* Always-Visible Clip Name Field (blank = auto uses source clip filename) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '2px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                  Clip Name <span style={{ color: 'var(--ink-muted)' }}>(blank = clip name)</span>
                </span>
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
                  {sourceMode === 'folder' && !clipName.trim()
                    ? `<clip>-${prefs.factor}x-SVFI-${formatFps(computedOutFps)}fps.${encoderInfo.ext}`
                    : predictedFilename}
                </span>
              </div>
              <input
                className="rq-input mono"
                value={clipName}
                onChange={(e) => setClipName(e.target.value)}
                placeholder={
                  probe
                    ? `${basenameNoExt(probe.path)} (leave blank to auto-use)`
                    : 'Leave blank to use source clip filename'
                }
              />
            </div>
          </section>

          {/* Active / Recent Progress Strip */}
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
                    aria-expanded={showLog}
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

        {/* RIGHT COLUMN: Focused, Transparent & Testable Controls */}
        <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
          {/* 1. Interpolation Model */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>INTERPOLATION ENGINE</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>VULKAN</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
              {MODELS.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={activeModel === m.id}
                  className={`rq-chip ${activeModel === m.id ? 'active' : ''}`}
                  onClick={() => patchSvfi({ model: m.id })}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '6px' }}>
              {modelInfo.hint}
            </div>
          </div>

          {/* 2. Multiplier */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>MULTIPLIER</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                {probe
                  ? effectiveFactor !== prefs.factor
                    ? `${prefs.factor}x → ${effectiveFactor}x · ${formatFps(computedOutFps)} fps (Safe Cap)`
                    : `${effectiveFactor}x → ${formatFps(computedOutFps)} fps`
                  : `${prefs.factor}x selected`}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, minmax(0, 1fr))', gap: '6px' }}>
              {FACTORS.map((f) => (
                <button
                  key={f}
                  type="button"
                  aria-pressed={prefs.factor === f}
                  className={`rq-chip ${prefs.factor === f ? 'active' : ''}`}
                  onClick={() => patchSvfi({ factor: f })}
                >
                  {f}x
                </button>
              ))}
            </div>
          </div>

          {/* 3. Output Encoder */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>OUTPUT ENCODER</span>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                {encoderInfo.label} · .{encoderInfo.ext}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
              {ENCODERS.map((enc) => (
                <button
                  key={enc.value}
                  type="button"
                  aria-pressed={activeEncoder === enc.value}
                  className={`rq-chip ${activeEncoder === enc.value ? 'active' : ''}`}
                  onClick={() => patchSvfi({ encoder: enc.value })}
                >
                  {enc.label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '6px' }}>
              {encoderInfo.hint}
            </div>
          </div>

          {/* 4. Smoothness Optimization (Plain Explanation) */}
          <div>
            <div className="rq-card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>SMOOTHNESS OPTIMIZATION</span>
              <span style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                {activeSmoothness === 'anime' ? 'Merges repeated frames' : 'Standard 1:1 flow'}
              </span>
            </div>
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
            <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '6px', lineHeight: 1.4 }}>
              Anime clips often repeat frames (animated on 2s/3s). Keep <strong>Off</strong> for 30/60fps video, or use <strong>Anime Dedup</strong> to remove duplicate frames so RIFE generates smooth continuous motion.
            </div>
          </div>

          {/* 5. Processing & Quality Switches (Best Defaults ON, Testable) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>QUALITY & PROCESSING</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px' }}>
              <button
                type="button"
                aria-pressed={prefs.sceneGuard}
                className={`rq-option-pill ${prefs.sceneGuard ? 'on' : ''}`}
                title="Prevents morphing/warping across hard scene edits"
                onClick={() => patchSvfi({ sceneGuard: !prefs.sceneGuard })}
              >
                <span>Scene-Cut Guard</span>
                <span className={`rq-status-dot ${prefs.sceneGuard ? 'ready' : 'idle'}`} />
              </button>

              <button
                type="button"
                aria-pressed={prefs.temporalTta}
                className={`rq-option-pill ${prefs.temporalTta ? 'on' : ''}`}
                title="Temporal TTA (-z) checks forward & backward motion for cleaner flow"
                onClick={() => patchSvfi({ temporalTta: !prefs.temporalTta })}
              >
                <span>Temporal TTA (-z)</span>
                <span className={`rq-status-dot ${prefs.temporalTta ? 'ready' : 'idle'}`} />
              </button>

              <button
                type="button"
                aria-pressed={prefs.detailEnhance}
                className={`rq-option-pill ${prefs.detailEnhance ? 'on' : ''}`}
                title="OpenProteus Compact Neural GPU restoration — removes compression artifacts and restores crisp detail before RIFE"
                onClick={() => patchSvfi({ detailEnhance: !prefs.detailEnhance, deblock: !prefs.detailEnhance, casSharpen: !prefs.detailEnhance })}
              >
                <span>Enhance Details</span>
                <span className={`rq-status-dot ${prefs.detailEnhance ? 'ready' : 'idle'}`} />
              </button>

              <button
                type="button"
                aria-pressed={prefs.keepAudio}
                className={`rq-option-pill ${prefs.keepAudio ? 'on' : ''}`}
                title="Preserves audio track in output container"
                onClick={() => patchSvfi({ keepAudio: !prefs.keepAudio })}
              >
                <span>Keep Audio</span>
                <span className={`rq-status-dot ${prefs.keepAudio ? 'ready' : 'idle'}`} />
              </button>
            </div>

            {/* Caption / Watermark Remover Toggle */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                backgroundColor: 'var(--bg-rail)',
                borderRadius: 'var(--radius-control)',
                padding: '10px 12px',
              }}
            >
              <div>
                <div style={{ fontSize: '13px', fontWeight: 500 }}>Remove Captions & Text</div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                  Auto-detect subtitles, UIDs & corner watermarks before RIFE
                </div>
              </div>
              <ToggleSwitch
                checked={prefs.removeCaptions}
                onChange={(v) => patchSvfi({ removeCaptions: v })}
                label="Remove Captions & Text"
              />
            </div>

            {/* Compact Collapsible Advanced Tuning */}
            <div>
              <button
                type="button"
                aria-expanded={advancedOpen}
                className="rq-accordion-trigger"
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <SlidersHorizontal size={12} />
                  <span>Advanced Tuning</span>
                </span>
                {advancedOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
              <div className={`rq-accordion ${advancedOpen ? 'open' : ''}`}>
                <div className="rq-accordion-inner" style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '8px' }}>
                  <div>
                    <div style={{ fontSize: '11px', color: 'var(--ink-muted)', marginBottom: '4px' }}>OPTICAL FLOW SCALE</div>
                    <SegmentedControl
                      options={FLOW_SCALES}
                      value={prefs.flowScale || 'auto'}
                      onChange={(flowScale) => patchSvfi({ flowScale })}
                      variant="subtle"
                    />
                  </div>
                  <div>
                    <div style={{ fontSize: '11px', color: 'var(--ink-muted)', marginBottom: '4px' }}>CUT SENSITIVITY</div>
                    <SegmentedControl
                      options={SCENE_SENS_OPTIONS}
                      value={prefs.sceneSensitivity || 'balanced'}
                      onChange={(sceneSensitivity) => patchSvfi({ sceneSensitivity })}
                      variant="subtle"
                    />
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
                    <button
                      type="button"
                      aria-pressed={prefs.safeFpsCap}
                      className={`rq-option-pill ${prefs.safeFpsCap ? 'on' : ''}`}
                      title="Caps extreme outputs (e.g. 600–960 fps) cleanly at 480 fps so After Effects Time Remap never stalls"
                      onClick={() => patchSvfi({ safeFpsCap: !prefs.safeFpsCap })}
                    >
                      <span>Safe 480fps Cap</span>
                      <span className={`rq-status-dot ${prefs.safeFpsCap ? 'ready' : 'idle'}`} />
                    </button>
                    <button
                      type="button"
                      aria-pressed={prefs.spatialTta}
                      className={`rq-option-pill ${prefs.spatialTta ? 'on' : ''}`}
                      onClick={() => patchSvfi({ spatialTta: !prefs.spatialTta })}
                    >
                      <span>Spatial TTA (-x)</span>
                      <span className={`rq-status-dot ${prefs.spatialTta ? 'ready' : 'idle'}`} />
                    </button>
                    <button
                      type="button"
                      aria-pressed={prefs.tenBit}
                      className={`rq-option-pill ${prefs.tenBit ? 'on' : ''}`}
                      onClick={() => patchSvfi({ tenBit: !prefs.tenBit })}
                    >
                      <span>10-Bit Output</span>
                      <span className={`rq-status-dot ${prefs.tenBit ? 'ready' : 'idle'}`} />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* 6. Output Folder */}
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

          {/* 7. Primary CTA */}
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
                  ? `Interpolate ${folderVideos.length} Clips (${effectiveFactor}x)`
                  : 'Select Folder to Interpolate'
                : probe
                  ? `Interpolate ${effectiveFactor}x → ${formatFps(computedOutFps)} fps`
                  : 'Select Source Video'}
            </span>
          </button>
        </section>
      </div>
    </div>
  );
};
