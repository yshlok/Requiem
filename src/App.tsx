import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { requiemApi } from './api/tauri';
import { NavRail } from './components/NavRail';
import { Titlebar } from './components/Titlebar';
import type {
  AppSettings,
  AppView,
  DownloadFormat,
  DownloadRequest,
  EncoderRequest,
  EngineStatus,
  JobEvent,
  MediaInspectResult,
  PatcherRequest,
  QualityPreset,
  QueueJob,
  SeparationRequest,
  SvfiRequest,
} from './types/requiem';

const AUDIO_DL_FORMATS = new Set<DownloadFormat>(['wav', 'flac', 'm4a', 'mp3']);

function inferPlatformFromUrl(rawUrl: string): string {
  const u = rawUrl.trim().toLowerCase();
  if (/https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//.test(u)) return 'Youtube';
  if (/https?:\/\/(www\.|vm\.|vt\.)?tiktok\.com\//.test(u)) return 'Tiktok';
  if (/https?:\/\/(www\.)?instagram\.com\//.test(u)) return 'Instagram';
  if (/https?:\/\/(www\.|mobile\.)?(x\.com|twitter\.com)\//.test(u)) return 'Twitter';
  if (/https?:\/\/(www\.|old\.)?(reddit\.com|redd\.it)\//.test(u)) return 'Reddit';
  if (/https?:\/\/(www\.|clips\.)?twitch\.tv\//.test(u)) return 'Twitch';
  if (/https?:\/\/(www\.|m\.)?soundcloud\.com\//.test(u)) return 'Soundcloud';
  if (/https?:\/\/(www\.|player\.)?vimeo\.com\//.test(u)) return 'Vimeo';
  return 'Universal';
}

function inferYoutubeThumbFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const shortMatch = trimmed.match(/https?:\/\/youtu\.be\/([A-Za-z0-9_-]{11})/i);
  if (shortMatch?.[1]) return `https://i.ytimg.com/vi/${shortMatch[1]}/hqdefault.jpg`;
  const watchMatch = trimmed.match(/[?&]v=([A-Za-z0-9_-]{11})/i);
  if (watchMatch?.[1]) return `https://i.ytimg.com/vi/${watchMatch[1]}/hqdefault.jpg`;
  const pathMatch = trimmed.match(/youtube\.com\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/i);
  if (pathMatch?.[1]) return `https://i.ytimg.com/vi/${pathMatch[1]}/hqdefault.jpg`;
  return null;
}

function cleanTitleFromPath(outputPath?: string | null): string | null {
  if (!outputPath) return null;
  const parts = outputPath.split(/[/\\]/);
  const file = parts[parts.length - 1] || '';
  const dot = file.lastIndexOf('.');
  const stem = (dot > 0 ? file.slice(0, dot) : file).trim();
  if (!stem) return null;
  const stripped = stem.replace(/\s+\[[A-Za-z0-9_-]{6,}\]$/, '').trim();
  return stripped.replace(/_/g, ' ').trim() || null;
}

function formatDownloadSubtitle(
  extractor: string,
  quality: string,
  format: string
): string {
  return `${extractor} · ${quality.toUpperCase()} · ${format.toUpperCase()}`;
}

function replaceSubtitleExtractor(subtitle: string, extractor: string): string {
  const parts = subtitle.split(' · ');
  if (parts.length <= 1) return extractor;
  return [extractor, ...parts.slice(1)].join(' · ');
}
import { AnalyzerView } from './views/AnalyzerView';
import { DownloaderView } from './views/DownloaderView';
import { EncoderView } from './views/EncoderView';
import { PatcherView } from './views/PatcherView';
import { QueueView } from './views/QueueView';
import { SettingsView } from './views/SettingsView';
import { SvfiView } from './views/SvfiView';
import { VocalRemoverView } from './views/VocalRemoverView';

interface ToastItem {
  id: string;
  title: string;
  actionLabel?: string;
  onAction?: () => void;
}

const VALID_VIEWS: ReadonlyArray<AppView> = [
  'downloader',
  'svfi',
  'patcher',
  'encoder',
  'vocal-remover',
  'analyzer',
  'queue',
  'settings',
];

export const App: React.FC = () => {
  const [view, setView] = useState<AppView>('downloader');
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const [jobs, setJobs] = useState<QueueJob[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const [incomingVocalFile, setIncomingVocalFile] = useState<string | null>(null);
  const [incomingSvfiFile, setIncomingSvfiFile] = useState<string | null>(null);
  const [incomingPatcherFile, setIncomingPatcherFile] = useState<string | null>(null);
  const [incomingEncoderFile, setIncomingEncoderFile] = useState<string | null>(null);

  const [loadedStems, setLoadedStems] = useState<{
    vocalsPath?: string;
    instrumentalPath?: string;
    outputDir?: string;
  }>({});

  const jobsRef = useRef<QueueJob[]>([]);
  jobsRef.current = jobs;
  const historyLoadedRef = useRef(false);

  const pushToast = useCallback((title: string, actionLabel?: string, onAction?: () => void) => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    setToasts((prev) => [...prev.slice(-2), { id, title, actionLabel, onAction }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const refreshEngine = useCallback(async () => {
    const status = await requiemApi.engine.status();
    setEngineStatus(status);
  }, []);

  useEffect(() => {
    void requiemApi.settings.get().then((loaded) => {
      setSettings(loaded);
      const savedView = loaded.uiPreferences?.activeView;
      if (savedView && VALID_VIEWS.includes(savedView)) {
        setView(savedView);
      } else {
        setView('downloader');
      }
    });
    void requiemApi.history.get().then((hist) => {
      if (hist.length > 0) {
        const repaired = hist.map((job) => {
          if (job.kind !== 'download') return job;
          const loggedUrl =
            job.sourceUrl ||
            (job.logs.find((l) => l.startsWith('$ yt-dlp '))?.slice('$ yt-dlp '.length).trim() ??
              '');
          const inferredPlatform = loggedUrl ? inferPlatformFromUrl(loggedUrl) : 'Universal';
          const needsTitleFix = /^https?:\/\//i.test(job.title);
          const repairedTitle = needsTitleFix
            ? cleanTitleFromPath(job.outputPath) || job.title
            : job.title;
          const repairedThumb =
            job.thumbnail || (loggedUrl ? inferYoutubeThumbFromUrl(loggedUrl) : null);
          const repairedSubtitle =
            job.subtitle.startsWith('Universal · ') && inferredPlatform !== 'Universal'
              ? replaceSubtitleExtractor(job.subtitle, inferredPlatform)
              : job.subtitle;
          return {
            ...job,
            sourceUrl: job.sourceUrl || (loggedUrl || undefined),
            title: repairedTitle,
            thumbnail: repairedThumb,
            subtitle: repairedSubtitle,
          };
        });
        setJobs(repaired);
      }
      historyLoadedRef.current = true;
    });
    void refreshEngine();
  }, [refreshEngine]);

  useEffect(() => {
    if (historyLoadedRef.current) {
      void requiemApi.history.save(jobs);
    }
  }, [jobs]);

  useEffect(() => {
    return requiemApi.jobs.onEvent((ev: JobEvent) => {
      const targetJob = jobsRef.current.find((j) => j.id === ev.id);
      const wasActive = targetJob?.status === 'running' || targetJob?.status === 'queued';

      setJobs((prev) =>
        prev.map((j) => {
          if (j.id !== ev.id) return j;
          const nextLogs = ev.logLine ? [...j.logs.slice(-120), ev.logLine] : j.logs;
          const nextOutputPath = ev.outputPath ?? j.outputPath;
          let nextTitle = ev.title ?? j.title;
          if (!ev.title && nextOutputPath && /^https?:\/\//i.test(nextTitle)) {
            nextTitle = cleanTitleFromPath(nextOutputPath) || nextTitle;
          }
          const nextSubtitle =
            ev.extractor && j.kind === 'download'
              ? replaceSubtitleExtractor(j.subtitle, ev.extractor)
              : j.subtitle;

          return {
            ...j,
            status: ev.status,
            title: nextTitle,
            subtitle: nextSubtitle,
            thumbnail: ev.thumbnail !== undefined && ev.thumbnail !== null ? ev.thumbnail : j.thumbnail,
            progress: ev.progress !== undefined ? ev.progress : j.progress,
            stage: ev.stage ?? j.stage,
            speed: ev.speed !== undefined ? ev.speed : j.speed,
            eta: ev.eta !== undefined ? ev.eta : j.eta,
            sizeText: ev.sizeText !== undefined ? ev.sizeText : j.sizeText,
            outputPath: nextOutputPath,
            outputDir: ev.outputDir ?? j.outputDir,
            vocalsPath: ev.vocalsPath ?? j.vocalsPath,
            instrumentalPath: ev.instrumentalPath ?? j.instrumentalPath,
            extraJson: ev.extraJson ?? j.extraJson,
            error: ev.error ?? j.error,
            logs: nextLogs,
          };
        })
      );

      if (wasActive && ev.status === 'completed') {
        const displayTitle = ev.title || targetJob?.title || 'Media';
        if (ev.kind === 'separation') {
          void refreshEngine();
          pushToast(
            `Vocals separated: ${displayTitle}`,
            'Open',
            ev.outputDir ? () => void requiemApi.fs.openFolder(ev.outputDir!) : undefined
          );
        } else {
          pushToast(
            `Finished: ${displayTitle}`,
            ev.outputPath ? 'Reveal' : undefined,
            ev.outputPath
              ? () => void requiemApi.fs.revealFile(ev.outputPath!, ev.outputDir)
              : undefined
          );
        }
      } else if (wasActive && ev.status === 'failed') {
        pushToast(`${ev.kind} failed`);
      }
    });
  }, [pushToast, refreshEngine]);

  const updateSettings = useCallback(async (next: AppSettings) => {
    setSettings(next);
    const saved = await requiemApi.settings.save(next);
    setSettings(saved);
  }, []);

  const handleSelectView = useCallback(
    (nextView: AppView) => {
      setView(nextView);
      if (settings) {
        void updateSettings({
          ...settings,
          uiPreferences: {
            ...settings.uiPreferences,
            activeView: nextView,
          },
        });
      }
    },
    [settings, updateSettings]
  );

  const enqueueJob = useCallback((job: QueueJob) => {
    setJobs((prev) => [job, ...prev]);
  }, []);

  const handleStartDownload = useCallback((req: DownloadRequest, meta?: MediaInspectResult | null) => {
    const reqUrl = req.url.trim();
    const matchedMeta = meta && meta.url.trim() === reqUrl ? meta : null;
    const hasActiveDownload = jobsRef.current.some(
      (j) => j.kind === 'download' && (j.status === 'running' || j.status === 'queued')
    );
    const platform = matchedMeta?.extractor || inferPlatformFromUrl(reqUrl);
    enqueueJob({
      id: req.id,
      kind: 'download',
      title: matchedMeta?.title || req.title || reqUrl,
      subtitle: formatDownloadSubtitle(platform, req.quality, req.format),
      status: hasActiveDownload ? 'queued' : 'running',
      progress: hasActiveDownload ? 0 : 2,
      stage: hasActiveDownload ? 'Queued' : 'Connecting',
      thumbnail: matchedMeta?.thumbnail ?? req.thumbnail ?? inferYoutubeThumbFromUrl(reqUrl),
      outputDir: req.outputDir,
      sourceUrl: reqUrl,
      downloadQuality: req.quality,
      downloadFormat: req.format,
      logs: [],
      createdAt: Date.now(),
    });
    void requiemApi.jobs.startDownload(req);
  }, [enqueueJob]);

  const handleUpdateDownloadMeta = useCallback((targetUrl: string, meta: MediaInspectResult) => {
    const normTarget = targetUrl.trim();
    setJobs((prev) =>
      prev.map((j) => {
        if (j.kind !== 'download' || j.sourceUrl?.trim() !== normTarget) return j;
        const nextTitle = /^https?:\/\//i.test(j.title) ? meta.title : j.title;
        const nextThumb = meta.thumbnail ?? j.thumbnail;
        const nextSubtitle = meta.extractor
          ? replaceSubtitleExtractor(j.subtitle, meta.extractor)
          : j.subtitle;
        return {
          ...j,
          title: nextTitle,
          thumbnail: nextThumb,
          subtitle: nextSubtitle,
        };
      })
    );
  }, []);

  const handleUpdateQueuedDownloadFormat = useCallback(
    async (id: string, format: DownloadFormat) => {
      if (!settings) return;
      const target = jobsRef.current.find((j) => j.id === id);
      if (!target || target.kind !== 'download' || target.status !== 'queued') return;
      const isAudio = AUDIO_DL_FORMATS.has(format);
      const nextQuality: QualityPreset = isAudio
        ? 'audio'
        : target.downloadQuality && target.downloadQuality !== 'audio'
          ? target.downloadQuality
          : 'lossless';
      const nextDir = isAudio ? settings.audioDownloadDir : settings.videoDownloadDir;
      const updated = await requiemApi.jobs.updateQueuedDownload(id, nextQuality, format, nextDir);
      if (!updated) return;
      setJobs((prev) =>
        prev.map((j) => {
          if (j.id !== id || j.status !== 'queued') return j;
          const extractor = j.subtitle.split(' · ')[0] || 'Universal';
          return {
            ...j,
            downloadQuality: nextQuality,
            downloadFormat: format,
            outputDir: nextDir,
            subtitle: formatDownloadSubtitle(extractor, nextQuality, format),
          };
        })
      );
    },
    [settings]
  );

  const handleStartSeparation = useCallback((req: SeparationRequest, fileName: string) => {
    enqueueJob({
      id: req.id,
      kind: 'separation',
      title: fileName,
      subtitle: `${req.model} · ${req.format.toUpperCase()}`,
      status: 'running',
      progress: 2,
      stage: 'Initializing',
      sourceInputPath: req.inputPath,
      outputDir: req.outputDir,
      logs: [],
      createdAt: Date.now(),
    });
    void requiemApi.jobs.startSeparation(req);
  }, [enqueueJob]);

  const handleStartSvfi = useCallback((req: SvfiRequest, clipTitle: string) => {
    const capTag = req.removeCaptions ? ' · Clean Text' : '';
    const enhTag = req.detailEnhance ? ' · Enhance' : '';
    enqueueJob({
      id: req.id,
      kind: 'svfi',
      title: clipTitle,
      subtitle: `Interpolation · ${req.factor}x · ${req.encoder.toUpperCase()}${capTag}${enhTag}`,
      status: 'queued',
      progress: 0,
      stage: 'Queued',
      sourceInputPath: req.inputPath,
      outputDir: req.outputDir,
      logs: [],
      createdAt: Date.now(),
    });
    void requiemApi.jobs.startSvfi(req);
  }, [enqueueJob]);

  const handleStartPatcher = useCallback((req: PatcherRequest, title: string) => {
    const modeLabel = req.mode === 'hdr' ? `HDR ${req.hdrStrength.toUpperCase()}` : 'NO COMPRESSION 4K120';
    enqueueJob({
      id: req.id,
      kind: 'patcher',
      title,
      subtitle: `Patcher · ${modeLabel}`,
      status: 'queued',
      progress: 0,
      stage: 'Queued',
      sourceInputPath: req.inputPath,
      outputDir: req.outputDir,
      logs: [],
      createdAt: Date.now(),
    });
    void requiemApi.jobs.startPatcher(req);
  }, [enqueueJob]);

  const handleStartEncoder = useCallback((req: EncoderRequest, title: string) => {
    const rateTxt = req.rateMode === 'bitrate' ? `${req.bitrateMbps} Mbps` : `RF ${req.crf}`;
    enqueueJob({
      id: req.id,
      kind: 'encoder',
      title,
      subtitle: `Encoder · ${req.resolution.toUpperCase()} · ${rateTxt}`,
      status: 'queued',
      progress: 0,
      stage: 'Queued',
      sourceInputPath: req.inputPath,
      outputDir: req.outputDir,
      logs: [],
      createdAt: Date.now(),
    });
    void requiemApi.jobs.startEncoder(req);
  }, [enqueueJob]);

  const handleCancelJob = useCallback((job: QueueJob) => {
    if (job.kind === 'download') void requiemApi.jobs.cancelDownload(job.id);
    else if (job.kind === 'svfi') void requiemApi.jobs.cancelSvfi(job.id);
    else if (job.kind === 'patcher') void requiemApi.jobs.cancelPatcher(job.id);
    else if (job.kind === 'encoder') void requiemApi.jobs.cancelEncoder(job.id);
    else if (job.kind === 'separation') void requiemApi.jobs.cancelSeparation(job.id);
    else if (job.kind === 'convert' || job.kind === 'clip') void requiemApi.jobs.cancelFfmpeg(job.id);
    else void requiemApi.jobs.cancelStudio(job.id);
  }, []);

  const activeJobs = useMemo(
    () => jobs.filter((j) => j.status === 'running' || j.status === 'queued'),
    [jobs]
  );

  const pickJobs = (kind: QueueJob['kind']) => ({
    active: jobs.find((j) => j.kind === kind && j.status === 'running'),
    latest: jobs.find((j) => j.kind === kind),
  });

  const dlJobs = useMemo(() => pickJobs('download'), [jobs]);
  const dlQueuedJobs = useMemo(
    () =>
      jobs
        .filter((j) => j.kind === 'download' && j.status === 'queued')
        .slice()
        .reverse(),
    [jobs]
  );
  const svfiJobs = useMemo(() => pickJobs('svfi'), [jobs]);
  const svfiQueuedCount = useMemo(
    () => jobs.filter((j) => j.kind === 'svfi' && j.status === 'queued').length,
    [jobs]
  );
  const patcherJobs = useMemo(() => pickJobs('patcher'), [jobs]);
  const patcherQueuedCount = useMemo(
    () => jobs.filter((j) => j.kind === 'patcher' && j.status === 'queued').length,
    [jobs]
  );
  const encoderJobs = useMemo(() => pickJobs('encoder'), [jobs]);
  const encoderQueuedCount = useMemo(
    () => jobs.filter((j) => j.kind === 'encoder' && j.status === 'queued').length,
    [jobs]
  );
  const sepJobs = useMemo(() => pickJobs('separation'), [jobs]);

  if (!settings) {
    return <div className="rq-app-shell" />;
  }

  return (
    <div className="rq-app-shell">
      <Titlebar activeJob={activeJobs[0]} onOpenQueue={() => handleSelectView('queue')} />

      <div className="rq-workspace-body">
        <NavRail
          currentView={view}
          onSelectView={handleSelectView}
          activeCount={activeJobs.length}
          engineStatus={engineStatus}
          gpuMode={settings.gpuMode}
        />

        <main className="rq-main">
          <div key={view} className="rq-view-enter">
            {view === 'downloader' && (
              <DownloaderView
                settings={settings}
                onUpdateSettings={updateSettings}
                activeJob={dlJobs.active}
                queuedJobs={dlQueuedJobs}
                latestCompleted={dlJobs.latest}
                onStartDownload={handleStartDownload}
                onUpdateDownloadMeta={handleUpdateDownloadMeta}
                onUpdateQueuedFormat={handleUpdateQueuedDownloadFormat}
                onCancelDownload={(id) => void requiemApi.jobs.cancelDownload(id)}
                onSendToVocalRemover={(p) => {
                  setIncomingVocalFile(p);
                  handleSelectView('vocal-remover');
                }}
                onSendToSvfi={(p) => {
                  setIncomingSvfiFile(p);
                  handleSelectView('svfi');
                }}
                onSendToPatcher={(p) => {
                  setIncomingPatcherFile(p);
                  handleSelectView('patcher');
                }}
                onSendToEncoder={(p) => {
                  setIncomingEncoderFile(p);
                  handleSelectView('encoder');
                }}
                onNotify={(msg) => pushToast(msg)}
              />
            )}

            {view === 'svfi' && (
              <SvfiView
                settings={settings}
                engineStatus={engineStatus}
                onUpdateSettings={updateSettings}
                incomingFilePath={incomingSvfiFile}
                onClearIncomingFile={() => setIncomingSvfiFile(null)}
                activeJob={svfiJobs.active}
                latestCompleted={svfiJobs.latest}
                queuedCount={svfiQueuedCount}
                onStartSvfi={handleStartSvfi}
                onCancelSvfi={(id) => void requiemApi.jobs.cancelSvfi(id)}
                onSendToEncoder={(p) => {
                  setIncomingEncoderFile(p);
                  handleSelectView('encoder');
                }}
                onSendToPatcher={(p) => {
                  setIncomingPatcherFile(p);
                  handleSelectView('patcher');
                }}
                onNotify={(msg) => pushToast(msg)}
              />
            )}

            {view === 'patcher' && (
              <PatcherView
                settings={settings}
                onUpdateSettings={updateSettings}
                incomingFilePath={incomingPatcherFile}
                onClearIncomingFile={() => setIncomingPatcherFile(null)}
                activeJob={patcherJobs.active}
                latestCompleted={patcherJobs.latest}
                queuedCount={patcherQueuedCount}
                onStartPatcher={handleStartPatcher}
                onCancelPatcher={(id) => void requiemApi.jobs.cancelPatcher(id)}
                onNotify={(msg) => pushToast(msg)}
              />
            )}

            {view === 'encoder' && (
              <EncoderView
                settings={settings}
                onUpdateSettings={updateSettings}
                incomingFilePath={incomingEncoderFile}
                onClearIncomingFile={() => setIncomingEncoderFile(null)}
                activeJob={encoderJobs.active}
                latestCompleted={encoderJobs.latest}
                queuedCount={encoderQueuedCount}
                onStartEncoder={handleStartEncoder}
                onCancelEncoder={(id) => void requiemApi.jobs.cancelEncoder(id)}
                onSendToPatcher={(p) => {
                  setIncomingPatcherFile(p);
                  handleSelectView('patcher');
                }}
                onNotify={(msg) => pushToast(msg)}
              />
            )}

            {view === 'vocal-remover' && (
              <VocalRemoverView
                settings={settings}
                engineStatus={engineStatus}
                onUpdateSettings={updateSettings}
                incomingFilePath={incomingVocalFile}
                onClearIncomingFile={() => setIncomingVocalFile(null)}
                loadedStems={loadedStems}
                onLoadStems={setLoadedStems}
                activeJob={sepJobs.active}
                latestCompleted={sepJobs.latest}
                onStartSeparation={handleStartSeparation}
                onCancelSeparation={(id) => void requiemApi.jobs.cancelSeparation(id)}
                onNotify={(msg) => pushToast(msg)}
              />
            )}

            {view === 'analyzer' && (
              <AnalyzerView
                settings={settings}
                onUpdateSettings={updateSettings}
                activeDownloadJob={dlJobs.active}
                onStartAnalyzerDownload={(params) => {
                  const reqUrl = params.url.trim();
                  const platform = params.platform
                    ? `${params.platform.charAt(0).toUpperCase()}${params.platform.slice(1)}`
                    : inferPlatformFromUrl(reqUrl);
                  const hasActiveDownload = jobsRef.current.some(
                    (j) => j.kind === 'download' && j.status === 'running'
                  );
                  enqueueJob({
                    id: params.id,
                    kind: 'download',
                    title: params.title || reqUrl,
                    subtitle: `${platform} · MAX · MP4`,
                    status: hasActiveDownload ? 'queued' : 'running',
                    progress: hasActiveDownload ? 0 : 1,
                    stage: hasActiveDownload ? 'Queued' : 'Connecting',
                    thumbnail: params.thumbnail ?? inferYoutubeThumbFromUrl(reqUrl),
                    outputDir: settings.videoDownloadDir,
                    sourceUrl: reqUrl,
                    downloadQuality: 'lossless',
                    downloadFormat: 'mp4',
                    logs: [],
                    createdAt: Date.now(),
                  });
                  void requiemApi.analyzer.downloadBest({
                    id: params.id,
                    url: reqUrl,
                    directUrl: params.directUrl,
                    title: params.title,
                    thumbnail: params.thumbnail,
                  });
                }}
                onCancelDownload={(id) => void requiemApi.jobs.cancelDownload(id)}
                onNotify={(msg) => pushToast(msg)}
              />
            )}

            {view === 'queue' && (
              <QueueView
                jobs={jobs}
                filter={settings.uiPreferences.queueFilter}
                onChangeFilter={(queueFilter) =>
                  void updateSettings({
                    ...settings,
                    uiPreferences: { ...settings.uiPreferences, queueFilter },
                  })
                }
                onCancelJob={handleCancelJob}
                onUpdateQueuedDownloadFormat={handleUpdateQueuedDownloadFormat}
                onRemoveJob={(id) => setJobs((prev) => prev.filter((j) => j.id !== id))}
                onClearCompleted={() => {
                  setJobs((prev) => prev.filter((j) => j.status === 'running' || j.status === 'queued'));
                  void requiemApi.history.save([]);
                }}
                onSendToVocalRemover={(p) => {
                  setIncomingVocalFile(p);
                  handleSelectView('vocal-remover');
                }}
                onSendToSvfi={(p) => {
                  setIncomingSvfiFile(p);
                  handleSelectView('svfi');
                }}
                onSendToPatcher={(p) => {
                  setIncomingPatcherFile(p);
                  handleSelectView('patcher');
                }}
                onSendToEncoder={(p) => {
                  setIncomingEncoderFile(p);
                  handleSelectView('encoder');
                }}
                onLoadStemsInPlayer={(job) => {
                  setLoadedStems({
                    vocalsPath: job.vocalsPath,
                    instrumentalPath: job.instrumentalPath,
                    outputDir: job.outputDir,
                  });
                  handleSelectView('vocal-remover');
                }}
              />
            )}

            {view === 'settings' && (
              <SettingsView
                settings={settings}
                onUpdateSettings={updateSettings}
                engineStatus={engineStatus}
                onRefreshEngine={refreshEngine}
              />
            )}
          </div>
        </main>
      </div>

      {toasts.length > 0 && (
        <div className="rq-toast-stack" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className="rq-toast">
              <span style={{ fontSize: '12.5px', fontWeight: 500, color: 'var(--ink-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t.title}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                {t.actionLabel && t.onAction && (
                  <button
                    type="button"
                    className="rq-btn-ghost"
                    style={{ height: '26px', padding: '0 10px', fontSize: '11.5px', backgroundColor: 'var(--bg-active)' }}
                    onClick={() => {
                      t.onAction?.();
                      setToasts((prev) => prev.filter((x) => x.id !== t.id));
                    }}
                  >
                    {t.actionLabel}
                  </button>
                )}
                <button
                  type="button"
                  style={{ color: 'var(--ink-muted)', display: 'flex', padding: '2px' }}
                  onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
                  aria-label="Dismiss"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
