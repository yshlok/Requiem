import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { requiemApi } from './api/tauri';
import { NavRail } from './components/NavRail';
import { Titlebar } from './components/Titlebar';
import type {
  AppSettings,
  AppView,
  DownloadRequest,
  EngineStatus,
  JobEvent,
  MediaInspectResult,
  QueueJob,
  SeparationRequest,
  SvfiRequest,
} from './types/requiem';
import { DownloaderView } from './views/DownloaderView';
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
  'vocal-remover',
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

  const [loadedStems, setLoadedStems] = useState<{
    vocalsPath?: string;
    instrumentalPath?: string;
    outputDir?: string;
  }>({});

  const jobsRef = useRef<QueueJob[]>([]);
  jobsRef.current = jobs;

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
      if (hist.length > 0) setJobs(hist);
    });
    void refreshEngine();
  }, [refreshEngine]);

  useEffect(() => {
    if (jobs.length > 0) {
      void requiemApi.history.save(jobs);
    }
  }, [jobs]);

  useEffect(() => {
    return requiemApi.jobs.onEvent((ev: JobEvent) => {
      const targetJob = jobsRef.current.find((j) => j.id === ev.id);
      const wasRunning = targetJob?.status === 'running';

      setJobs((prev) =>
        prev.map((j) => {
          if (j.id !== ev.id) return j;
          const nextLogs = ev.logLine ? [...j.logs.slice(-120), ev.logLine] : j.logs;
          return {
            ...j,
            status: ev.status,
            progress: ev.progress !== undefined ? ev.progress : j.progress,
            stage: ev.stage ?? j.stage,
            speed: ev.speed !== undefined ? ev.speed : j.speed,
            eta: ev.eta !== undefined ? ev.eta : j.eta,
            sizeText: ev.sizeText !== undefined ? ev.sizeText : j.sizeText,
            outputPath: ev.outputPath ?? j.outputPath,
            outputDir: ev.outputDir ?? j.outputDir,
            vocalsPath: ev.vocalsPath ?? j.vocalsPath,
            instrumentalPath: ev.instrumentalPath ?? j.instrumentalPath,
            extraJson: ev.extraJson ?? j.extraJson,
            error: ev.error ?? j.error,
            logs: nextLogs,
          };
        })
      );

      if (wasRunning && ev.status === 'completed') {
        if (ev.kind === 'separation') {
          void refreshEngine();
          pushToast(
            `Vocals separated: ${targetJob?.title || 'Track'}`,
            'Open',
            ev.outputDir ? () => void requiemApi.fs.openFolder(ev.outputDir!) : undefined
          );
        } else {
          pushToast(
            `Finished: ${targetJob?.title || 'Media'}`,
            ev.outputPath ? 'Reveal' : undefined,
            ev.outputPath ? () => void requiemApi.fs.revealFile(ev.outputPath!) : undefined
          );
        }
      } else if (wasRunning && ev.status === 'failed') {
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
    enqueueJob({
      id: req.id,
      kind: 'download',
      title: meta?.title || req.url,
      subtitle: `${meta?.extractor || 'Universal'} · ${req.quality.toUpperCase()} · ${req.format.toUpperCase()}`,
      status: 'running',
      progress: 1,
      stage: 'Connecting',
      thumbnail: meta?.thumbnail ?? null,
      outputDir: req.outputDir,
      logs: [],
      createdAt: Date.now(),
    });
    void requiemApi.jobs.startDownload(req);
  }, [enqueueJob]);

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
      subtitle: `SVFI · ${req.factor}x · ${req.encoder.toUpperCase()}${capTag}${enhTag}`,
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

  const handleCancelJob = useCallback((job: QueueJob) => {
    if (job.kind === 'download') void requiemApi.jobs.cancelDownload(job.id);
    else if (job.kind === 'svfi') void requiemApi.jobs.cancelSvfi(job.id);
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
  const svfiJobs = useMemo(() => pickJobs('svfi'), [jobs]);
  const svfiQueuedCount = useMemo(
    () => jobs.filter((j) => j.kind === 'svfi' && j.status === 'queued').length,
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
                latestCompleted={dlJobs.latest}
                onStartDownload={handleStartDownload}
                onCancelDownload={(id) => void requiemApi.jobs.cancelDownload(id)}
                onSendToVocalRemover={(p) => {
                  setIncomingVocalFile(p);
                  handleSelectView('vocal-remover');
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
                queuedCount={svfiQueuedCount}
                latestCompleted={svfiJobs.latest}
                onStartSvfi={handleStartSvfi}
                onCancelSvfi={(id) => void requiemApi.jobs.cancelSvfi(id)}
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
