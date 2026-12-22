import React, { useEffect, useState } from 'react';
import { FileAudio, Film, Scissors, Upload } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { OutputFolderDock, WorkerTelemetryWell } from '../components/StudioComponents';
import type {
  AppSettings,
  AutoCutExport,
  AutoCutPreferences,
  AutoCutRequest,
  MediaProbeResult,
  QueueJob,
} from '../types/requiem';

interface AutoCutViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartAutoCut: (req: AutoCutRequest, fileName: string) => void;
  onCancelJob: (id: string) => void;
  onNotify: (msg: string) => void;
}

const THRESHOLDS = [
  { value: '2%', label: '2% (Quiet)' },
  { value: '4%', label: '4% (Balanced)' },
  { value: '8%', label: '8% (Tight)' },
  { value: '12%', label: '12% (Aggressive)' },
];

const MARGINS = [
  { value: '0.1s', label: '0.1s' },
  { value: '0.2s', label: '0.2s' },
  { value: '0.35s', label: '0.35s' },
  { value: '0.5s', label: '0.5s' },
];

const SILENCE_MODES = [
  { value: '99999', label: 'Hard Cut' },
  { value: '4', label: '4x Speed' },
  { value: '8', label: '8x Speed' },
];

const EXPORTS: Array<{ value: AutoCutExport; label: string }> = [
  { value: 'mp4', label: 'MP4 Video' },
  { value: 'wav', label: 'WAV Audio' },
  { value: 'premiere', label: 'Premiere XML' },
  { value: 'resolve', label: 'Resolve XML' },
  { value: 'fcpx', label: 'FCPXML' },
];

export const AutoCutView: React.FC<AutoCutViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  onStartAutoCut,
  onCancelJob,
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [dragging, setDragging] = useState(false);

  const prefs = settings.uiPreferences.autoCut;

  const updatePrefs = (patch: Partial<AutoCutPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        autoCut: { ...prefs, ...patch },
      },
    });
  };

  const loadFile = async (p: string) => {
    try {
      const info = await requiemApi.media.probeFile(p);
      setProbe(info);
    } catch {
      onNotify('Could not read selected file.');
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

  const handleRun = () => {
    if (!probe) return;
    onStartAutoCut(
      {
        id: `ac_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        threshold: prefs.threshold,
        margin: prefs.margin,
        silentSpeed: prefs.silentSpeed,
        exportFormat: prefs.exportFormat,
        outputDir: settings.autoCutDir,
      },
      probe.fileName
    );
  };

  const shownJob = activeJob || latestCompleted;

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Auto-Cut & Dead-Air Remover</h1>
          <p className="rq-page-subtitle">
            Powered by Auto-Editor · Strip silence from commentary/VO or export non-destructive NLE XML timelines
          </p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Raw Recording</span>
            {probe && (
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ height: '26px', padding: '0 10px', fontSize: '11.5px' }}
                onClick={async () => {
                  const p = await requiemApi.fs.pickMediaFile();
                  if (p) void loadFile(p);
                }}
              >
                Replace
              </button>
            )}
          </div>

          {!probe ? (
            <div
              className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
              style={{ flex: 1 }}
              onClick={async () => {
                const p = await requiemApi.fs.pickMediaFile();
                if (p) void loadFile(p);
              }}
            >
              <Upload size={22} style={{ color: 'var(--ink-secondary)' }} />
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop commentary, voiceover, or raw video here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                Automatically removes dead air or exports Premiere / Resolve / FCP XML cuts
              </div>
              <button type="button" className="rq-btn-ghost" style={{ marginTop: '6px' }}>
                Browse Media
              </button>
            </div>
          ) : (
            <div
              className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
              style={{ minHeight: '110px', alignItems: 'stretch', justifyContent: 'center', textAlign: 'left', padding: '16px' }}
              onClick={async () => {
                const p = await requiemApi.fs.pickMediaFile();
                if (p) void loadFile(p);
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div style={{ width: '40px', height: '40px', borderRadius: '10px', backgroundColor: 'var(--bg-card)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  {probe.isVideo ? <Film size={18} /> : <FileAudio size={18} />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '14px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {probe.fileName}
                  </div>
                  <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                    {probe.codec} · {probe.duration.toFixed(1)}s · {(probe.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                  </div>
                </div>
              </div>
            </div>
          )}

          <WorkerTelemetryWell
            shownJob={shownJob}
            activeJob={activeJob}
            showLog={prefs.showLog}
            onToggleLog={() => updatePrefs({ showLog: !prefs.showLog })}
            onCancel={onCancelJob}
            revealLabel="Reveal Output"
            idleLogText="Waiting for Auto-Editor..."
          />
        </section>

        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Jump-Cut Rules</span>
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                SILENCE THRESHOLD
              </div>
              <SegmentedControl options={THRESHOLDS} value={prefs.threshold} onChange={(threshold) => updatePrefs({ threshold })} variant="subtle" />
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                BREATHING MARGIN
              </div>
              <SegmentedControl options={MARGINS} value={prefs.margin} onChange={(margin) => updatePrefs({ margin })} variant="subtle" />
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                SILENT SEGMENTS
              </div>
              <SegmentedControl options={SILENCE_MODES} value={prefs.silentSpeed} onChange={(silentSpeed) => updatePrefs({ silentSpeed })} variant="subtle" />
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                EXPORT TARGET
              </div>
              <SegmentedControl options={EXPORTS} value={prefs.exportFormat} onChange={(exportFormat) => updatePrefs({ exportFormat })} variant="subtle" />
            </div>

            <button
              type="button"
              className="rq-btn-cta"
              style={{ width: '100%' }}
              disabled={!probe || Boolean(activeJob)}
              onClick={handleRun}
            >
              <Scissors size={15} />
              <span>{activeJob ? 'Auto-Cutting...' : 'Remove Dead Air'}</span>
            </button>
          </section>

          <OutputFolderDock
            title="Auto-Cut Output Folder"
            dirPath={settings.autoCutDir}
            onChangeDir={(autoCutDir) => onUpdateSettings({ ...settings, autoCutDir })}
          />
        </div>
      </div>
    </div>
  );
};
