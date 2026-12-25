import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bookmark,
  Check,
  Clipboard,
  Copy,
  Download,
  Eye,
  FolderOpen,
  Ghost,
  Globe,
  HardDrive,
  Heart,
  Layers,
  Link2,
  MapPin,
  MessageCircle,
  Music,
  RefreshCw,
  Share2,
  ShieldCheck,
  Square,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { VideoPreviewPlayer } from '../components/VideoPreviewPlayer';
import type {
  AnalyzerCacheState,
  AnalyzerReport,
  AppSettings,
  QueueJob,
} from '../types/requiem';

interface AnalyzerViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  activeDownloadJob: QueueJob | undefined;
  onStartAnalyzerDownload: (params: {
    id: string;
    url: string;
    directUrl?: string | null;
    title?: string | null;
    thumbnail?: string | null;
    platform?: string | null;
  }) => void;
  onCancelDownload: (id: string) => void;
  onNotify: (message: string) => void;
}

const STATS_REFRESH_MS = 25_000;

function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('en-US').format(Math.round(n));
}

function formatCompact(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return '';
}

function formatBitrate(bps: number | undefined): string {
  if (!bps || bps <= 0) return '—';
  return `${(bps / 1_000_000).toFixed(1)} MBps`;
}

function formatSizeMb(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatResBadge(w?: number | null, h?: number | null, fps?: number): string {
  if (!w || !h) return fps && fps > 0 ? `${Math.round(fps)} fps` : 'Auto';
  const shortSide = Math.min(w, h);
  const resTag =
    shortSide >= 2160
      ? '2160p'
      : shortSide >= 1440
        ? '1440p'
        : shortSide >= 1080
          ? '1080p'
          : shortSide >= 720
            ? '720p'
            : `${shortSide}p`;
  const roundedFps = fps && fps > 0 ? Math.round(fps) : 0;
  return roundedFps > 0 ? `${resTag}${roundedFps}` : resTag;
}

function countryDisplay(code: string): { flag: string; name: string } {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) {
    return { flag: '', name: code.trim() || 'Unknown' };
  }
  const flag = String.fromCodePoint(...[...c].map((ch) => 127397 + ch.charCodeAt(0)));
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    return { flag, name: dn.of(c) || c };
  } catch {
    return { flag, name: c };
  }
}

function formatRelativeSeconds(epochSec: number): string {
  if (!epochSec) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - epochSec);
  if (diff < 10) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function formatPostedDate(epochSec: number | null | undefined): string {
  if (!epochSec || epochSec <= 0) return '—';
  try {
    const d = new Date(epochSec * 1000);
    return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} · ${formatRelativeSeconds(epochSec)}`;
  } catch {
    return '—';
  }
}

export const AnalyzerView: React.FC<AnalyzerViewProps> = ({
  settings,
  onUpdateSettings,
  activeDownloadJob,
  onStartAnalyzerDownload,
  onCancelDownload,
  onNotify,
}) => {
  const [urlInput, setUrlInput] = useState('');
  const [cache, setCache] = useState<AnalyzerCacheState | null>(null);
  const [loadingCache, setLoadingCache] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState(false);
  const [tickNow, setTickNow] = useState(() => Math.floor(Date.now() / 1000));
  const [activeDownloadId, setActiveDownloadId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const refreshingRef = useRef(false);

  const runStatsRefresh = useCallback(async (silent = true) => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    if (mountedRef.current) setRefreshing(true);
    try {
      const updated = await requiemApi.analyzer.refreshStats();
      if (mountedRef.current) {
        setCache(updated);
        setTickNow(Math.floor(Date.now() / 1000));
        if (!silent) {
          onNotify('Telemetry & engagement stats updated.');
        }
      }
    } catch (e) {
      if (!silent && mountedRef.current) {
        onNotify(typeof e === 'string' ? e : 'Could not refresh post telemetry.');
      }
    } finally {
      refreshingRef.current = false;
      if (mountedRef.current) setRefreshing(false);
    }
  }, [onNotify]);

  // Load persisted cache on mount, immediately refresh live stats, and poll ONLY while tab is mounted
  useEffect(() => {
    mountedRef.current = true;
    let intervalId: number | undefined;
    let tickId: number | undefined;

    void (async () => {
      try {
        const existing = await requiemApi.analyzer.getCache();
        if (!mountedRef.current) return;
        if (existing) {
          setCache(existing);
          setUrlInput(existing.url);
          setLoadingCache(false);
          void runStatsRefresh(true);
        } else {
          setLoadingCache(false);
        }
      } catch {
        if (mountedRef.current) setLoadingCache(false);
      }
    })();

    intervalId = window.setInterval(() => {
      setCache((cur) => {
        if (cur) {
          void runStatsRefresh(true);
        }
        return cur;
      });
    }, STATS_REFRESH_MS);

    tickId = window.setInterval(() => {
      if (mountedRef.current) {
        setTickNow(Math.floor(Date.now() / 1000));
      }
    }, 5_000);

    return () => {
      mountedRef.current = false;
      if (intervalId !== undefined) window.clearInterval(intervalId);
      if (tickId !== undefined) window.clearInterval(tickId);
    };
  }, [runStatsRefresh]);

  const handleAnalyze = async (rawUrl?: string) => {
    const target = (rawUrl ?? urlInput).trim();
    if (!target) {
      onNotify('Paste a post link first.');
      return;
    }
    setAnalyzing(true);
    setErrorMsg(null);
    try {
      const next = await requiemApi.analyzer.analyzeUrl(target);
      if (!mountedRef.current) return;
      setCache(next);
      setUrlInput(next.url);
      setTickNow(Math.floor(Date.now() / 1000));
    } catch (e) {
      const msg = typeof e === 'string' ? e : 'Failed to analyze post URL.';
      if (mountedRef.current) {
        setErrorMsg(msg);
      }
      onNotify(msg);
    } finally {
      if (mountedRef.current) setAnalyzing(false);
    }
  };

  const handlePasteAndAnalyze = async () => {
    try {
      const clip = (await requiemApi.media.getClipboardText()).trim();
      if (!clip) {
        onNotify('Clipboard is empty.');
        return;
      }
      setUrlInput(clip);
      if (/^https?:\/\//i.test(clip)) {
        void handleAnalyze(clip);
      }
    } catch {
      onNotify('Could not read clipboard.');
    }
  };

  const handleClear = async () => {
    try {
      await requiemApi.analyzer.clearCache();
    } catch {
      // ignore
    }
    setCache(null);
    setUrlInput('');
    setErrorMsg(null);
  };

  const handleCopyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1600);
    } catch {
      onNotify('Could not copy ID.');
    }
  };

  const handleDownloadBest = () => {
    if (!cache) return;
    const report = cache.report;
    const jobId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setActiveDownloadId(jobId);
    onStartAnalyzerDownload({
      id: jobId,
      url: report.url || cache.url,
      directUrl: report.bestDownloadUrl || null,
      title: report.title || `${report.platform}_${report.id}`,
      thumbnail: report.thumbnail || null,
      platform: report.platform,
    });
  };

  const report: AnalyzerReport | null = cache?.report ?? null;

  const engagementRate = useMemo(() => {
    const views = report?.statistics?.views ?? 0;
    if (!views || views <= 0) return null;
    const likes = report?.statistics?.likes ?? 0;
    const comments = report?.statistics?.comments ?? 0;
    const shares = report?.statistics?.shares ?? 0;
    return (((likes + comments + shares) / views) * 100).toFixed(2);
  }, [report]);

  const regionInfo = useMemo(
    () => countryDisplay(report?.region ?? ''),
    [report?.region]
  );

  const isThisJobDownloading = Boolean(
    activeDownloadJob &&
      activeDownloadJob.status === 'running' &&
      (!activeDownloadId || activeDownloadJob.id === activeDownloadId)
  );

  const updatedAgo = useMemo(() => {
    if (!cache?.lastUpdated) return '';
    const diff = Math.max(0, tickNow - cache.lastUpdated);
    if (diff < 8) return 'Updated just now';
    if (diff < 60) return `Updated ${diff}s ago`;
    return `Updated ${Math.floor(diff / 60)}m ago`;
  }, [cache?.lastUpdated, tickNow]);

  const statItems = useMemo(() => {
    const s = report?.statistics;
    return [
      { key: 'views', label: 'Views', value: s?.views, icon: <Eye size={14} /> },
      { key: 'likes', label: 'Likes', value: s?.likes, icon: <Heart size={14} /> },
      { key: 'comments', label: 'Comments', value: s?.comments, icon: <MessageCircle size={14} /> },
      { key: 'favorites', label: 'Favorites', value: s?.favorites, icon: <Bookmark size={14} /> },
      { key: 'shares', label: 'Shares', value: s?.shares, icon: <Share2 size={14} /> },
      { key: 'downloads', label: 'Downloads', value: s?.downloads, icon: <Download size={14} /> },
    ];
  }, [report]);

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">Post Analyzer</h1>
          <p className="rq-page-subtitle">
            Live stats · Shadowban diagnostics · Stream telemetry · Cached post tracking
          </p>
        </div>

        {cache && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button
              type="button"
              className="rq-btn-ghost"
              disabled={refreshing || analyzing}
              onClick={() => void runStatsRefresh(false)}
              title="Refresh engagement stats & shadowban flags now"
            >
              <RefreshCw
                size={13}
                style={{
                  animation: refreshing ? 'rq-spin 0.9s linear infinite' : undefined,
                }}
              />
              <span>{refreshing ? 'Refreshing...' : 'Refresh Stats'}</span>
            </button>
            <button
              type="button"
              className="rq-btn-ghost"
              disabled={analyzing}
              onClick={() => void handleClear()}
              title="Clear cached video and tracked post"
            >
              <Trash2 size={13} />
              <span>Remove</span>
            </button>
          </div>
        )}
      </div>

      {/* Omnibar */}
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
              style={{ paddingLeft: '38px', paddingRight: urlInput ? '36px' : undefined }}
              placeholder="Paste TikTok, YouTube, Instagram, X, or Reddit post link..."
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !analyzing) {
                  void handleAnalyze();
                }
              }}
            />
            {urlInput && (
              <button
                type="button"
                aria-label="Clear link"
                onClick={() => setUrlInput('')}
                style={{
                  position: 'absolute',
                  right: '10px',
                  color: 'var(--ink-muted)',
                  display: 'flex',
                  padding: '4px',
                }}
              >
                <X size={14} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="rq-btn-ghost"
            style={{ height: '38px' }}
            disabled={analyzing}
            onClick={() => void handlePasteAndAnalyze()}
          >
            <Clipboard size={14} />
            <span>Paste</span>
          </button>

          <button
            type="button"
            className="rq-btn-cta"
            disabled={analyzing || !urlInput.trim()}
            onClick={() => void handleAnalyze()}
          >
            <Activity size={15} />
            <span>{analyzing ? 'Analyzing...' : cache ? 'Replace & Analyze' : 'Analyze'}</span>
          </button>
        </div>

        {errorMsg && (
          <div
            style={{
              marginTop: '10px',
              padding: '9px 12px',
              borderRadius: 'var(--radius-control)',
              backgroundColor: 'var(--bg-active)',
              fontSize: '12px',
              color: 'var(--ink-primary)',
            }}
          >
            {errorMsg}
          </div>
        )}
      </section>

      {loadingCache ? (
        <section className="rq-card rq-stagger-2" style={{ padding: '36px', textAlign: 'center' }}>
          <div style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>Loading cached analysis...</div>
        </section>
      ) : !report ? (
        <section
          className="rq-card rq-stagger-2"
          style={{
            padding: '48px 24px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            gap: '10px',
          }}
        >
          <Activity size={28} style={{ color: 'var(--ink-muted)' }} />
          <div style={{ fontSize: '14.5px', fontWeight: 600, color: 'var(--ink-primary)' }}>
            Track a Posted Clip
          </div>
          <p style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', maxWidth: '460px', lineHeight: 1.55 }}>
            Paste any TikTok, YouTube, Instagram, X, or Reddit link above. Requiem caches the playable preview
            on disk so reopening this tab loads the video instantly while refreshing live views, shadowban flags,
            and stream quality automatically.
          </p>
        </section>
      ) : (
        <div className="rq-analyzer-grid">
          {/* Left Column: Cached Playable Video + Highest Quality Download */}
          <div className="rq-col-stack">
            <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div className="rq-card-title" style={{ marginBottom: 0 }}>
                <span>Preview</span>
                <span className="rq-meta-badge">
                  {cache?.cachedVideoPath ? 'Cached Locally' : 'Stream Cover'}
                </span>
              </div>

              {cache?.cachedVideoPath ? (
                <VideoPreviewPlayer
                  filePath={cache.cachedVideoPath}
                  fps={report.quality.fps || null}
                  duration={report.duration}
                  codec={report.quality.codec}
                />
              ) : report.thumbnail ? (
                <div
                  style={{
                    width: '100%',
                    aspectRatio: '16 / 9',
                    borderRadius: 'var(--radius-control)',
                    overflow: 'hidden',
                    backgroundColor: 'var(--bg-void)',
                  }}
                >
                  <img
                    src={report.thumbnail}
                    alt={report.title}
                    style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                  />
                </div>
              ) : (
                <div
                  style={{
                    width: '100%',
                    aspectRatio: '16 / 9',
                    borderRadius: 'var(--radius-control)',
                    backgroundColor: 'var(--bg-rail)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--ink-muted)',
                    fontSize: '12.5px',
                  }}
                >
                  <Video size={22} />
                </div>
              )}

              {/* Creator & Caption */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '2px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  {report.authorAvatar && (
                    <img
                      src={report.authorAvatar}
                      alt={report.authorHandle || report.authorName}
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                      style={{
                        width: '32px',
                        height: '32px',
                        borderRadius: 'var(--radius-full)',
                        objectFit: 'cover',
                        backgroundColor: 'var(--bg-control)',
                        flexShrink: 0,
                      }}
                    />
                  )}
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: '13.5px',
                        fontWeight: 600,
                        color: 'var(--ink-primary)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {report.authorName || (report.authorHandle ? `@${report.authorHandle}` : report.platform)}
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      {report.authorHandle && (
                        <span>
                          {report.authorHandle.startsWith('@') ? report.authorHandle : `@${report.authorHandle}`}
                        </span>
                      )}
                      {report.authorFollowers !== null && (
                        <span className="mono">{formatCompact(report.authorFollowers) || formatCount(report.authorFollowers)} followers</span>
                      )}
                    </div>
                  </div>
                  <span className="rq-meta-badge" style={{ textTransform: 'capitalize' }}>
                    {report.platform}
                  </span>
                </div>

                {report.title && (
                  <div
                    style={{
                      fontSize: '12.5px',
                      color: 'var(--ink-secondary)',
                      lineHeight: 1.5,
                      display: '-webkit-box',
                      WebkitLineClamp: 3,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                    title={report.title}
                  >
                    {report.title}
                  </div>
                )}

                {report.musicTitle && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                    <Music size={12} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {report.musicTitle}
                    </span>
                  </div>
                )}
              </div>
            </section>

            {/* Output Folder + Download Highest Quality CTA */}
            <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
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
                  title={settings.videoDownloadDir}
                >
                  {settings.videoDownloadDir}
                </span>
                <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    onClick={async () => {
                      const picked = await requiemApi.fs.pickDirectory(settings.videoDownloadDir);
                      if (picked) {
                        onUpdateSettings({ ...settings, videoDownloadDir: picked });
                      }
                    }}
                  >
                    Browse
                  </button>
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    title="Open Video Download Folder"
                    onClick={() => void requiemApi.fs.openFolder(settings.videoDownloadDir)}
                  >
                    <FolderOpen size={13} />
                  </button>
                </div>
              </div>

              <button
                type="button"
                className="rq-btn-cta"
                disabled={isThisJobDownloading}
                onClick={handleDownloadBest}
              >
                <Download size={15} />
                <span>
                  {isThisJobDownloading
                    ? 'Downloading Highest Quality...'
                    : `Download Highest Quality (${formatResBadge(report.quality.width, report.quality.height, report.quality.fps)})`}
                </span>
              </button>

              {isThisJobDownloading && activeDownloadJob && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '4px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                    <span style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                      {activeDownloadJob.stage}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className="mono" style={{ fontSize: '12px' }}>
                        {Math.round(activeDownloadJob.progress)}%
                      </span>
                      <button
                        type="button"
                        className="rq-btn-ghost"
                        onClick={() => onCancelDownload(activeDownloadJob.id)}
                      >
                        <Square size={12} />
                        <span>Cancel</span>
                      </button>
                    </div>
                  </div>
                  <div className="rq-progress-track is-running">
                    <div
                      className="rq-progress-fill"
                      style={{ transform: `scaleX(${Math.max(0.02, activeDownloadJob.progress / 100)})` }}
                    />
                  </div>
                </div>
              )}
            </section>
          </div>

          {/* Right Column: Statistics + Information & Shadowban + Quality & Streams */}
          <div className="rq-col-stack">
            {/* 1. Statistics */}
            <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div className="rq-card-title" style={{ marginBottom: 0 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                  <Activity size={13} />
                  <span>Statistics</span>
                </span>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                  {refreshing ? 'Syncing...' : updatedAgo || 'Live'}
                </span>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                  gap: '8px',
                }}
              >
                {statItems.map((item) => {
                  const compact = formatCompact(item.value);
                  return (
                    <div
                      key={item.key}
                      style={{
                        backgroundColor: 'var(--bg-rail)',
                        borderRadius: 'var(--radius-control)',
                        padding: '10px 12px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '11.5px',
                          color: 'var(--ink-secondary)',
                        }}
                      >
                        <span style={{ color: 'var(--ink-muted)', display: 'flex' }}>{item.icon}</span>
                        <span>{item.label}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' }}>
                        <span
                          className="mono"
                          style={{
                            fontSize: '15px',
                            fontWeight: 600,
                            color: 'var(--ink-primary)',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {formatCount(item.value)}
                        </span>
                        {compact && (
                          <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                            {compact}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {engagementRate !== null && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-control)',
                    backgroundColor: 'var(--bg-rail)',
                    fontSize: '12px',
                  }}
                >
                  <span style={{ color: 'var(--ink-secondary)' }}>Engagement Rate</span>
                  <span className="mono" style={{ fontWeight: 600, color: 'var(--ink-primary)' }}>
                    {engagementRate}%
                  </span>
                </div>
              )}
            </section>

            {/* 2. Information & Shadow ban */}
            <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div className="rq-card-title" style={{ marginBottom: 0 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                  <ShieldCheck size={13} />
                  <span>Information</span>
                </span>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                  {report.platform}
                </span>
              </div>

              {/* Shadowban Highlight Box */}
              <div
                style={{
                  backgroundColor: report.shadowban.status === 'flagged' ? 'var(--bg-active)' : 'var(--bg-rail)',
                  borderRadius: 'var(--radius-control)',
                  padding: '11px 12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '5px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', fontWeight: 500 }}>
                    {report.shadowban.status === 'flagged' ? (
                      <AlertTriangle size={14} style={{ color: 'var(--ink-primary)' }} />
                    ) : (
                      <Ghost size={14} style={{ color: 'var(--ink-secondary)' }} />
                    )}
                    <span>Shadow ban</span>
                  </span>
                  <span
                    className="mono"
                    style={{
                      fontSize: '12px',
                      fontWeight: 600,
                      padding: '2px 8px',
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: report.shadowban.status === 'flagged' ? 'var(--bg-cta)' : 'var(--bg-control)',
                      color: report.shadowban.status === 'flagged' ? 'var(--ink-inverse)' : 'var(--ink-primary)',
                    }}
                  >
                    {report.shadowban.label}
                  </span>
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', lineHeight: 1.45 }}>
                  {report.shadowban.detail}
                </div>
              </div>

              {/* Metadata Grid Rows */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-control)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12px', color: 'var(--ink-secondary)' }}>
                    <Layers size={13} style={{ color: 'var(--ink-muted)' }} />
                    <span>ID</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyId(report.id)}
                    title="Copy Post ID"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      color: 'var(--ink-primary)',
                      fontSize: '12px',
                    }}
                  >
                    <span className="mono">{report.id || '—'}</span>
                    {copiedId ? <Check size={12} /> : <Copy size={12} style={{ color: 'var(--ink-muted)' }} />}
                  </button>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-control)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12px', color: 'var(--ink-secondary)' }}>
                    <HardDrive size={13} style={{ color: 'var(--ink-muted)' }} />
                    <span>Source</span>
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-primary)' }}>
                      {report.sourceLabel || report.platform}
                    </span>
                    {report.shoreTags
                      .filter((t) => t !== report.sourceLabel)
                      .map((tag) => (
                        <span key={tag} className="rq-meta-badge">
                          {tag}
                        </span>
                      ))}
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-control)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12px', color: 'var(--ink-secondary)' }}>
                    <MapPin size={13} style={{ color: 'var(--ink-muted)' }} />
                    <span>Region</span>
                  </span>
                  <span style={{ fontSize: '12px', color: 'var(--ink-primary)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    {regionInfo.flag && <span>{regionInfo.flag}</span>}
                    <span>{regionInfo.name}</span>
                    {report.region && (
                      <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                        {report.region.toUpperCase()}
                      </span>
                    )}
                  </span>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-control)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12px', color: 'var(--ink-secondary)' }}>
                    <Globe size={13} style={{ color: 'var(--ink-muted)' }} />
                    <span>Posted</span>
                  </span>
                  <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-primary)' }}>
                    {formatPostedDate(report.createdTime)}
                  </span>
                </div>
              </div>
            </section>

            {/* 3. Quality & Streams */}
            <section className="rq-card rq-stagger-4" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div className="rq-card-title" style={{ marginBottom: 0 }}>
                <span>Quality & Streams</span>
                <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-primary)' }}>
                  {formatResBadge(report.quality.width, report.quality.height, report.quality.fps)}
                </span>
              </div>

              {/* Primary Technical Spec Grid */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                  gap: '8px',
                }}
              >
                <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: 'var(--radius-control)', padding: '8px 10px' }}>
                  <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>Original</div>
                  <div className="mono" style={{ fontSize: '12.5px', fontWeight: 600, marginTop: '2px' }}>
                    {report.quality.width && report.quality.height
                      ? `${report.quality.width}×${report.quality.height}`
                      : '—'}
                  </div>
                </div>

                <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: 'var(--radius-control)', padding: '8px 10px' }}>
                  <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>Bitrate</div>
                  <div className="mono" style={{ fontSize: '12.5px', fontWeight: 600, marginTop: '2px' }}>
                    {formatBitrate(report.quality.bitrateBps)}
                  </div>
                </div>

                <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: 'var(--radius-control)', padding: '8px 10px' }}>
                  <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>Codec · Size</div>
                  <div className="mono" style={{ fontSize: '12.5px', fontWeight: 600, marginTop: '2px', textTransform: 'uppercase' }}>
                    {(report.quality.codec || '—')} · {formatSizeMb(report.quality.bytes)}
                  </div>
                </div>

                <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: 'var(--radius-control)', padding: '8px 10px', gridColumn: 'span 2' }}>
                  <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>Color / Dynamic Range</div>
                  <div className="mono" style={{ fontSize: '12px', fontWeight: 500, marginTop: '2px' }}>
                    {report.quality.hdrSignal || 'SDR · BT.709'}
                  </div>
                </div>

                <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: 'var(--radius-control)', padding: '8px 10px' }}>
                  <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>VQ Score</div>
                  <div className="mono" style={{ fontSize: '12.5px', fontWeight: 600, marginTop: '2px' }}>
                    {report.quality.vqScore !== null && report.quality.vqScore !== undefined
                      ? report.quality.vqScore
                      : '—'}
                  </div>
                </div>
              </div>

              {/* Stream Variants */}
              {report.streams && report.streams.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' }}>
                  {report.streams.slice(0, 6).map((s, idx) => (
                    <div
                      key={`${s.label}_${idx}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        padding: '8px 10px',
                        borderRadius: 'var(--radius-control)',
                        backgroundColor: idx === 0 ? 'var(--bg-control)' : 'var(--bg-rail)',
                      }}
                    >
                      <span
                        className="mono"
                        style={{
                          fontSize: '11.5px',
                          color: idx === 0 ? 'var(--ink-primary)' : 'var(--ink-secondary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {s.label}
                      </span>
                      <span
                        className="mono"
                        style={{
                          fontSize: '11px',
                          color: 'var(--ink-secondary)',
                          flexShrink: 0,
                        }}
                      >
                        {formatResBadge(s.width, s.height, s.fps)}
                        {s.bitrateBps > 0 ? ` · ${formatBitrate(s.bitrateBps)}` : ''}
                        {s.codec ? ` · ${s.codec}` : ''}
                        {s.bytes > 0 ? ` · ${formatSizeMb(s.bytes)}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  );
};
