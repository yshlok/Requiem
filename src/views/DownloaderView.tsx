import React, { useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  ChevronDown,
  ChevronUp,
  Clipboard,
  Copy,
  Download,
  FolderOpen,
  Gauge,
  Layers,
  Link2,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { formatTimestamp, TrimTimeline } from '../components/TrimTimeline';
import type {
  AppSettings,
  DownloaderPreferences,
  DownloadFormat,
  DownloadRequest,
  MediaInspectResult,
  QualityPreset,
  QueueJob,
} from '../types/requiem';

interface DownloaderViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  activeJob: QueueJob | undefined;
  queuedJobs: QueueJob[];
  latestCompleted: QueueJob | undefined;
  onStartDownload: (req: DownloadRequest, meta?: MediaInspectResult | null) => void;
  onUpdateDownloadMeta: (url: string, meta: MediaInspectResult) => void;
  onUpdateQueuedFormat: (id: string, format: DownloadFormat) => void;
  onCancelDownload: (id: string) => void;
  onSendToVocalRemover: (filePath: string) => void;
  onSendToSvfi?: (filePath: string) => void;
  onSendToPatcher?: (filePath: string) => void;
  onSendToEncoder?: (filePath: string) => void;
  onNotify: (message: string) => void;
}

const QUALITY_OPTIONS: Array<{ value: QualityPreset; label: string }> = [
  { value: 'lossless', label: 'Max' },
  { value: '2160', label: '4K' },
  { value: '1440', label: '1440p' },
  { value: '1080', label: '1080p' },
  { value: '720', label: '720p' },
  { value: 'audio', label: 'Audio' },
];

const FORMAT_CHIPS: Array<{ value: DownloadFormat; label: string; hint: string }> = [
  { value: 'mp4', label: 'MP4', hint: 'Best Video + 320k AAC' },
  { value: 'mov', label: 'MOV', hint: 'H.264 + 320k AAC' },
  { value: 'mkv', label: 'MKV', hint: 'Lossless Container' },
  { value: 'webm', label: 'WEBM', hint: 'VP9 / AV1 + Opus' },
  { value: 'wav', label: 'WAV', hint: 'Uncompressed PCM' },
  { value: 'flac', label: 'FLAC', hint: 'Lossless Audio' },
  { value: 'm4a', label: 'M4A', hint: '320k AAC Audio' },
  { value: 'mp3', label: 'MP3', hint: '320k CBR Audio' },
];

const AUDIO_FORMATS = new Set<DownloadFormat>(['wav', 'flac', 'm4a', 'mp3']);

function formatBytes(bytes: number | null): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const DownloaderView: React.FC<DownloaderViewProps> = ({
  settings,
  onUpdateSettings,
  activeJob,
  queuedJobs,
  latestCompleted,
  onStartDownload,
  onUpdateDownloadMeta,
  onUpdateQueuedFormat,
  onCancelDownload,
  onSendToVocalRemover,
  onSendToSvfi,
  onSendToPatcher,
  onSendToEncoder,
  onNotify,
}) => {
  const [url, setUrl] = useState('');
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [preview, setPreview] = useState<MediaInspectResult | null>(null);
  const lastClipSeenRef = useRef<string>('');
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const urlRef = useRef(url);
  urlRef.current = url;
  const inspectSeqRef = useRef(0);

  const prefs = settings.uiPreferences.downloader;
  const isAudioMode = prefs.quality === 'audio' || AUDIO_FORMATS.has(prefs.format);
  const activeOutputDir = isAudioMode ? settings.audioDownloadDir : settings.videoDownloadDir;
  const matchedPreview = preview && preview.url.trim() === url.trim() ? preview : null;

  const updatePrefs = (patch: Partial<DownloaderPreferences>) => {
    const latest = settingsRef.current;
    onUpdateSettings({
      ...latest,
      uiPreferences: {
        ...latest.uiPreferences,
        downloader: {
          ...latest.uiPreferences.downloader,
          ...patch,
        },
      },
    });
  };

  const inspectLink = async (targetUrl: string) => {
    const trimmed = targetUrl.trim();
    if (!trimmed) return;
    const seq = ++inspectSeqRef.current;
    setInspecting(true);
    setInspectError(null);
    if (preview && preview.url.trim() !== trimmed) {
      setPreview(null);
    }
    try {
      const info = await requiemApi.media.inspectUrl(trimmed, settingsRef.current.cookieBrowser);
      onUpdateDownloadMeta(trimmed, info);
      if (urlRef.current.trim() === trimmed && inspectSeqRef.current === seq) {
        setPreview(info);
        if (info.duration && info.duration > 0) {
          updatePrefs({
            trimStart: '00:00',
            trimEnd: formatTimestamp(Math.min(info.duration, 15)),
          });
        }
      }
    } catch (err) {
      if (urlRef.current.trim() === trimmed && inspectSeqRef.current === seq) {
        setInspectError(err instanceof Error ? err.message : 'Could not inspect URL.');
      }
    } finally {
      if (inspectSeqRef.current === seq) {
        setInspecting(false);
      }
    }
  };

  const handlePaste = async () => {
    const clip = (await requiemApi.media.getClipboardText()).trim();
    if (!clip) return;
    lastClipSeenRef.current = clip;
    setUrl(clip);
    setPreview(null);
    setInspectError(null);
    if (/^https?:\/\//i.test(clip)) {
      void inspectLink(clip);
    }
  };

  useEffect(() => {
    if (!prefs.clipboardWatch) return;
    const onFocus = async () => {
      const clip = (await requiemApi.media.getClipboardText()).trim();
      if (
        clip &&
        clip !== lastClipSeenRef.current &&
        clip !== url.trim() &&
        /^https?:\/\/(www\.)?(youtube\.com|youtu\.be|tiktok\.com|vm\.tiktok\.com|instagram\.com|x\.com|twitter\.com|reddit\.com|redd\.it|twitch\.tv|clips\.twitch\.tv|soundcloud\.com|vimeo\.com)/i.test(
          clip
        )
      ) {
        lastClipSeenRef.current = clip;
        setUrl(clip);
        setPreview(null);
        setInspectError(null);
        void inspectLink(clip);
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [prefs.clipboardWatch, url]);

  const handlePasteRef = useRef(handlePaste);
  handlePasteRef.current = handlePaste;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        void handlePasteRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const buildReq = (targetUrl: string, meta?: MediaInspectResult | null): DownloadRequest => {
    const latest = settingsRef.current;
    const p = latest.uiPreferences.downloader;
    const audioMode = p.quality === 'audio' || AUDIO_FORMATS.has(p.format);
    const dir = audioMode ? latest.audioDownloadDir : latest.videoDownloadDir;
    const validMeta = meta && meta.url.trim() === targetUrl.trim() ? meta : null;
    return {
      id: `dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      url: targetUrl,
      title: validMeta?.title,
      thumbnail: validMeta?.thumbnail,
      extractor: validMeta?.extractor,
      quality: p.quality,
      format: p.format,
      noWatermark: p.noWatermark,
      clipTrim: p.clipTrim,
      trimStart: p.trimStart,
      trimEnd: p.trimEnd,
      outputDir: dir,
    };
  };

  const handleDownload = (_autoInspect = false) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    const validPreview = preview && preview.url.trim() === trimmed ? preview : null;
    onStartDownload(buildReq(trimmed, validPreview), validPreview);
  };

  const handleQueueBatch = () => {
    const links = batchText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^https?:\/\//i.test(l));
    if (links.length === 0) {
      onNotify('Paste at least one valid http(s) link.');
      return;
    }
    links.forEach((link) => {
      onStartDownload(buildReq(link, null), null);
    });
    setBatchText('');
    setBatchOpen(false);
    onNotify(`Queued ${links.length} download${links.length > 1 ? 's' : ''}`);
  };

  const handleChangeFolder = async () => {
    const picked = await requiemApi.fs.pickDirectory(activeOutputDir);
    if (picked) {
      onUpdateSettings(
        isAudioMode
          ? { ...settings, audioDownloadDir: picked }
          : { ...settings, videoDownloadDir: picked }
      );
    }
  };

  const shownJob = activeJob || latestCompleted;
  const estSize = formatBytes(matchedPreview?.filesizeApprox ?? null);
  const activeFormatHint = FORMAT_CHIPS.find((f) => f.value === prefs.format)?.hint ?? '';

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">Downloader</h1>
          <p className="rq-page-subtitle">Video & audio downloads across platforms</p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            className={`rq-option-pill ${prefs.clipboardWatch ? 'on' : ''}`}
            style={{ height: '32px', fontSize: '12px' }}
            onClick={() => updatePrefs({ clipboardWatch: !prefs.clipboardWatch })}
            title="Auto-detect media links copied to clipboard when returning to Requiem"
          >
            <span>Auto-Clipboard</span>
            <span className={`rq-status-dot ${prefs.clipboardWatch ? 'ready' : 'idle'}`} />
          </button>

          <button
            type="button"
            className={`rq-option-pill ${batchOpen ? 'on' : ''}`}
            style={{ height: '32px', fontSize: '12px' }}
            onClick={() => setBatchOpen((b) => !b)}
          >
            <Layers size={13} />
            <span>Batch Links</span>
          </button>
        </div>
      </div>

      {/* Unified Omnibar */}
      <section className="rq-card rq-stagger-1" style={{ padding: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', flex: 1, minWidth: '240px', display: 'flex', alignItems: 'center' }}>
            <Link2
              size={15}
              style={{ position: 'absolute', left: '14px', color: 'var(--ink-muted)', pointerEvents: 'none' }}
            />
            <input
              type="text"
              className="rq-input"
              style={{ paddingLeft: '38px' }}
              value={url}
              onChange={(e) => {
                const next = e.target.value;
                setUrl(next);
                if (preview && preview.url.trim() !== next.trim()) {
                  setPreview(null);
                }
                if (inspectError) setInspectError(null);
              }}
              onPaste={(e) => {
                const pasted = e.clipboardData.getData('text').trim();
                if (/^https?:\/\//i.test(pasted)) {
                  e.preventDefault();
                  lastClipSeenRef.current = pasted;
                  setUrl(pasted);
                  setPreview(null);
                  setInspectError(null);
                  void inspectLink(pasted);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleDownload(true);
              }}
              placeholder="Paste URL or press Ctrl+V anywhere..."
            />
          </div>

          <button type="button" className="rq-btn-ghost" onClick={handlePaste}>
            <Clipboard size={14} />
            <span>Paste</span>
          </button>

          <button
            type="button"
            className="rq-btn-ghost"
            disabled={!url.trim() || inspecting}
            onClick={() => void inspectLink(url)}
          >
            <Search size={14} />
            <span>{inspecting ? 'Inspecting...' : 'Inspect'}</span>
          </button>

          <button
            type="button"
            className="rq-btn-cta"
            disabled={!url.trim()}
            onClick={() => handleDownload(true)}
          >
            <Download size={15} />
            <span>Download</span>
          </button>
        </div>

        <div className={`rq-accordion ${batchOpen ? 'open' : ''}`}>
          <div className="rq-accordion-inner">
            <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <textarea
                className="rq-batch-textarea"
                value={batchText}
                onChange={(e) => setBatchText(e.target.value)}
                placeholder={'Paste multiple links (one per line):\nhttps://www.tiktok.com/...\nhttps://www.youtube.com/watch?v=...'}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                  {batchText.split(/\r?\n/).filter((l) => /^https?:\/\//i.test(l.trim())).length} valid URLs detected
                </span>
                <button type="button" className="rq-btn-cta" style={{ height: '32px' }} onClick={handleQueueBatch}>
                  <Plus size={14} />
                  <span>Queue All</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        {inspectError && (
          <div style={{ marginTop: '10px', padding: '10px 12px', borderRadius: '8px', backgroundColor: 'var(--bg-active)', color: 'var(--ink-primary)', fontSize: '12.5px' }}>
            {inspectError}
          </div>
        )}
      </section>

      {/* Studio Stage + Clean Export Rack */}
      <div className="rq-downloader-grid">
        <div className="rq-col-stack">
          <section className="rq-card rq-card-elevate rq-stagger-2">
            <div className="rq-card-title">
              <span>Source Preview</span>
              {matchedPreview && <span className="mono">{matchedPreview.extractor}</span>}
            </div>

            <div className="rq-preview-stage">
              {matchedPreview?.thumbnail ? (
                <img src={matchedPreview.thumbnail} alt={matchedPreview.title} />
              ) : (
                <div style={{ textAlign: 'center', padding: '20px', color: 'var(--ink-muted)', fontSize: '13px' }}>
                  {inspecting
                    ? 'Fetching stream metadata...'
                    : 'Paste a link above to preview source streams and unlock visual trim'}
                </div>
              )}
              {matchedPreview && <span className="rq-duration-pill">{matchedPreview.durationText}</span>}
            </div>

            <div style={{ marginTop: '14px' }}>
              <div
                style={{
                  fontSize: '15px',
                  fontWeight: 600,
                  color: matchedPreview ? 'var(--ink-primary)' : 'var(--ink-muted)',
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                {matchedPreview ? matchedPreview.title : 'No media loaded'}
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                {matchedPreview ? matchedPreview.uploader : 'Waiting for source link'}
              </div>

              {matchedPreview && (
                <div className="rq-meta-pills">
                  {matchedPreview.width && matchedPreview.height && (
                    <span className="rq-meta-badge">
                      {matchedPreview.width}x{matchedPreview.height}
                    </span>
                  )}
                  {matchedPreview.fps && (
                    <span className="rq-meta-badge">{Math.round(matchedPreview.fps)} fps</span>
                  )}
                  {matchedPreview.vcodec && (
                    <span className="rq-meta-badge">{matchedPreview.vcodec.split('.')[0]}</span>
                  )}
                  {matchedPreview.acodec && (
                    <span className="rq-meta-badge">{matchedPreview.acodec.split('.')[0]}</span>
                  )}
                  {estSize && <span className="rq-meta-badge">~{estSize}</span>}
                </div>
              )}
            </div>
          </section>

          <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>
              <span>Transfer Console</span>
              <span className="mono" style={{ color: shownJob ? 'var(--ink-primary)' : 'var(--ink-muted)' }}>
                {shownJob ? shownJob.stage.toUpperCase() : 'STANDBY'}
                {queuedJobs.length > 0 ? ` · ${queuedJobs.length} QUEUED` : ''}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px' }}>
              <span className="mono" style={{ fontSize: '28px', fontWeight: 600, letterSpacing: '-0.03em' }}>
                {shownJob ? `${Math.round(shownJob.progress)}%` : '0%'}
              </span>
              <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)', display: 'flex', gap: '14px' }}>
                {shownJob?.speed && <span>{shownJob.speed}</span>}
                {shownJob?.eta && <span>ETA {shownJob.eta}</span>}
                {shownJob?.sizeText && <span>{shownJob.sizeText}</span>}
              </div>
            </div>

            <div className={`rq-progress-track ${shownJob?.status === 'running' ? 'is-running' : ''}`}>
              <div
                className="rq-progress-fill"
                style={{ transform: `scaleX(${(shownJob?.progress ?? 0) / 100})` }}
              />
            </div>

            {shownJob?.error && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: 'var(--bg-active)', fontSize: '12.5px' }}>
                {shownJob.error}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {activeJob && (
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    onClick={() => onCancelDownload(activeJob.id)}
                  >
                    <Square size={13} />
                    <span>Cancel</span>
                  </button>
                )}

                {shownJob?.status === 'completed' && shownJob.outputPath && (
                  <>
                    {onSendToSvfi && (
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        onClick={() => onSendToSvfi(shownJob.outputPath!)}
                        title="Send to Interpolation"
                      >
                        <Sparkles size={13} />
                        <span>Interpolate</span>
                      </button>
                    )}
                    {onSendToEncoder && (
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        onClick={() => onSendToEncoder(shownJob.outputPath!)}
                        title="Send to Encoder"
                      >
                        <Gauge size={13} />
                        <span>Encode</span>
                      </button>
                    )}
                    {onSendToPatcher && (
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        onClick={() => onSendToPatcher(shownJob.outputPath!)}
                        title="Send to Patcher"
                      >
                        <ShieldCheck size={13} />
                        <span>Patch</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="rq-btn-ghost"
                      onClick={() => onSendToVocalRemover(shownJob.outputPath!)}
                    >
                      <AudioLines size={13} />
                      <span>Vocals</span>
                    </button>
                    <button
                      type="button"
                      className="rq-btn-ghost"
                      onClick={() =>
                        void requiemApi.fs.revealFile(shownJob.outputPath!, shownJob.outputDir)
                      }
                    >
                      <FolderOpen size={13} />
                      <span>Reveal</span>
                    </button>
                    <button
                      type="button"
                      className="rq-btn-ghost"
                      onClick={() => {
                        void navigator.clipboard.writeText(shownJob.outputPath!);
                        onNotify('File path copied');
                      }}
                      title="Copy file path"
                    >
                      <Copy size={13} />
                    </button>
                  </>
                )}
              </div>

              <button
                type="button"
                className="rq-btn-ghost"
                style={{ height: '30px', fontSize: '12px', color: 'var(--ink-secondary)' }}
                onClick={() => updatePrefs({ showLog: !prefs.showLog })}
              >
                <span>Raw Log</span>
                {prefs.showLog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            </div>

            {queuedJobs.length > 0 && (
              <div
                style={{
                  backgroundColor: 'var(--bg-rail)',
                  borderRadius: '10px',
                  padding: '10px 12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '7px',
                }}
              >
                <div
                  className="mono"
                  style={{ fontSize: '10.5px', color: 'var(--ink-muted)', letterSpacing: '0.06em' }}
                >
                  UP NEXT IN QUEUE ({queuedJobs.length})
                </div>
                {queuedJobs.map((q, idx) => (
                  <div
                    key={q.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      backgroundColor: 'var(--bg-control)',
                      borderRadius: '8px',
                      padding: '6px 10px',
                    }}
                  >
                    <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                      #{idx + 1}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: '12px',
                        fontWeight: 500,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {q.title}
                    </span>
                    <select
                      value={q.downloadFormat || 'mp4'}
                      onChange={(e) => onUpdateQueuedFormat(q.id, e.target.value as DownloadFormat)}
                      aria-label="Queued format"
                      className="mono"
                      style={{
                        height: '26px',
                        borderRadius: '6px',
                        backgroundColor: 'var(--bg-card)',
                        color: 'var(--ink-primary)',
                        padding: '0 8px',
                        fontSize: '11px',
                        cursor: 'pointer',
                      }}
                    >
                      {FORMAT_CHIPS.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => onCancelDownload(q.id)}
                      style={{
                        color: 'var(--ink-secondary)',
                        display: 'flex',
                        padding: '4px',
                        borderRadius: '6px',
                      }}
                      title="Remove from queue"
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className={`rq-accordion ${prefs.showLog ? 'open' : ''}`}>
              <div className="rq-accordion-inner">
                <div
                  className="mono"
                  style={{
                    backgroundColor: 'var(--bg-rail)',
                    borderRadius: '8px',
                    padding: '10px 12px',
                    maxHeight: '140px',
                    overflowY: 'auto',
                    fontSize: '11.5px',
                    color: 'var(--ink-secondary)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '3px',
                  }}
                >
                  {shownJob && shownJob.logs.length > 0 ? (
                    shownJob.logs.slice(-30).map((line, idx) => <div key={idx}>{line}</div>)
                  ) : (
                    <div style={{ color: 'var(--ink-muted)' }}>Waiting for transfer output...</div>
                  )}
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* Right Column: Clean Minimal Export Rack + Separate Video/Audio Output Dock */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Export Configuration</span>
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '7px', fontWeight: 600 }}>
                QUALITY PRESET
              </div>
              <SegmentedControl
                options={QUALITY_OPTIONS}
                value={prefs.quality}
                onChange={(val) => {
                  const nextFormat =
                    val === 'audio' && !AUDIO_FORMATS.has(prefs.format)
                      ? 'wav'
                      : val !== 'audio' && AUDIO_FORMATS.has(prefs.format)
                        ? 'mp4'
                        : prefs.format;
                  updatePrefs({ quality: val, format: nextFormat });
                }}
              />
            </div>

            <div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '7px',
                }}
              >
                <span style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', fontWeight: 600 }}>
                  FORMAT
                </span>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                  {activeFormatHint}
                </span>
              </div>
              <div className="rq-chip-grid">
                {FORMAT_CHIPS.map((chip) => (
                  <button
                    key={chip.value}
                    type="button"
                    className={`rq-chip ${prefs.format === chip.value ? 'active' : ''}`}
                    onClick={() => {
                      const nextQuality = AUDIO_FORMATS.has(chip.value)
                        ? 'audio'
                        : prefs.quality === 'audio'
                          ? 'lossless'
                          : prefs.quality;
                      updatePrefs({ format: chip.value, quality: nextQuality });
                    }}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '7px', fontWeight: 600 }}>
                OPTIONS
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px' }}>
                <button
                  type="button"
                  className={`rq-option-pill ${prefs.clipTrim ? 'on' : ''}`}
                  onClick={() => updatePrefs({ clipTrim: !prefs.clipTrim })}
                >
                  <span>Clip Trim</span>
                  <span className={`rq-status-dot ${prefs.clipTrim ? 'ready' : 'idle'}`} />
                </button>
                <button
                  type="button"
                  className={`rq-option-pill ${prefs.noWatermark ? 'on' : ''}`}
                  onClick={() => updatePrefs({ noWatermark: !prefs.noWatermark })}
                >
                  <span>No Watermark</span>
                  <span className={`rq-status-dot ${prefs.noWatermark ? 'ready' : 'idle'}`} />
                </button>
              </div>

              <div className={`rq-accordion ${prefs.clipTrim ? 'open' : ''}`}>
                <div className="rq-accordion-inner">
                  <TrimTimeline
                    durationSec={matchedPreview?.duration}
                    trimStart={prefs.trimStart}
                    trimEnd={prefs.trimEnd}
                    onChange={(trimStart, trimEnd) => updatePrefs({ trimStart, trimEnd })}
                  />
                </div>
              </div>
            </div>
          </section>

          {/* Independent Video / Audio Output Dock */}
          <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>
              <span>{isAudioMode ? 'Audio Output Folder' : 'Video Output Folder'}</span>
              <span className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-muted)' }}>
                {isAudioMode ? 'AUDIO STATE' : 'VIDEO STATE'}
              </span>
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
              title={activeOutputDir}
            >
              {activeOutputDir}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" className="rq-btn-ghost" style={{ flex: 1 }} onClick={handleChangeFolder}>
                <span>Change</span>
              </button>
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ flex: 1 }}
                onClick={() => void requiemApi.fs.openFolder(activeOutputDir)}
              >
                <FolderOpen size={14} />
                <span>Open</span>
              </button>
              <button
                type="button"
                className="rq-btn-ghost"
                disabled={!url.trim()}
                onClick={() => handleDownload(true)}
                title="Add to Queue"
              >
                <Plus size={14} />
                <span>Queue</span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
