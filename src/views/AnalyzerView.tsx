import React, { useEffect, useState } from 'react';
import { Activity, Film, FolderOpen, Scissors, Upload } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { OutputFolderDock, WorkerTelemetryWell } from '../components/StudioComponents';
import { ToggleSwitch } from '../components/ToggleSwitch';
import type {
  AnalyzerMode,
  AnalyzerPreferences,
  AnalyzerRequest,
  AppSettings,
  ClipMode,
  MediaProbeResult,
  QueueJob,
  SceneDetector,
} from '../types/requiem';

interface AnalyzerViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartAnalyze: (req: AnalyzerRequest, fileName: string) => void;
  onCancelJob: (id: string) => void;
  onNotify: (msg: string) => void;
}

interface AnalysisResult {
  sceneData?: {
    fps: number;
    scenes: Array<{ index: number; start: number; end: number; duration: number; startTc: string; endTc: string }>;
    edlPath: string;
    csvPath: string;
    clipsDir?: string | null;
  };
  beatData?: {
    bpm: number;
    duration: number;
    beats: number[];
    onsets: number[];
    envelope: number[];
    labelsPath: string;
    jsxPath: string;
  };
}

const MODES: Array<{ value: AnalyzerMode; label: string }> = [
  { value: 'scenes', label: 'Scene Cuts' },
  { value: 'beats', label: 'Beat & BPM' },
  { value: 'both', label: 'Scenes + Beats' },
];

const DETECTORS: Array<{ value: SceneDetector; label: string }> = [
  { value: 'adaptive', label: 'Adaptive' },
  { value: 'content', label: 'Content' },
  { value: 'threshold', label: 'Fade / Dark' },
];

const CLIP_MODES: Array<{ value: ClipMode; label: string }> = [
  { value: 'lossless', label: 'Lossless Split' },
  { value: 'accurate', label: 'Frame-Accurate' },
];

export const AnalyzerView: React.FC<AnalyzerViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  onStartAnalyze,
  onCancelJob,
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [dragging, setDragging] = useState(false);
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);

  const prefs = settings.uiPreferences.analyzer;

  const updatePrefs = (patch: Partial<AnalyzerPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        analyzer: { ...prefs, ...patch },
      },
    });
  };

  const loadFile = async (p: string) => {
    try {
      const info = await requiemApi.media.probeFile(p);
      setProbe(info);
      if (!info.isVideo && prefs.mode !== 'beats') {
        updatePrefs({ mode: 'beats' });
      }
    } catch {
      onNotify('Could not inspect selected media.');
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
  }, [prefs]);

  useEffect(() => {
    if (latestCompleted?.status === 'completed' && latestCompleted.extraJson) {
      try {
        const parsed = JSON.parse(latestCompleted.extraJson) as { analysis_json?: string };
        if (parsed.analysis_json) {
          void requiemApi.fs.readTextFile(parsed.analysis_json).then((raw) => {
            setAnalysis(JSON.parse(raw) as AnalysisResult);
          });
        }
      } catch {
        // ignore
      }
    }
  }, [latestCompleted?.id, latestCompleted?.status, latestCompleted?.extraJson]);

  const handleAnalyze = () => {
    if (!probe) return;
    onStartAnalyze(
      {
        id: `ana_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        mode: prefs.mode,
        detector: prefs.detector,
        threshold: prefs.threshold,
        minSceneLen: prefs.minSceneLen,
        splitClips: prefs.splitClips,
        clipMode: prefs.clipMode,
        sensitivity: prefs.sensitivity,
        outputDir: settings.analyzerDir,
      },
      probe.fileName
    );
  };

  const shownJob = activeJob || latestCompleted;
  const showSceneOpts = prefs.mode === 'scenes' || prefs.mode === 'both';
  const showBeatOpts = prefs.mode === 'beats' || prefs.mode === 'both';

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Scene & Beat Analyzer</h1>
          <p className="rq-page-subtitle">
            Detect anime/PV shot cuts (EDL + auto-split clips) & extract BPM / beat markers for After Effects
          </p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Target Video or Audio</span>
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
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop PV, episode, or edit song here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                PySceneDetect shot boundary cutter · Librosa BPM & AE marker script generator
              </div>
              <button type="button" className="rq-btn-ghost" style={{ marginTop: '6px' }}>
                Browse File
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
                  {probe.isVideo ? <Film size={18} /> : <Activity size={18} />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '14px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {probe.fileName}
                  </div>
                  <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                    {probe.codec} · {probe.duration.toFixed(1)}s{probe.fps ? ` · ${Math.round(probe.fps)} fps` : ''}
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
            revealLabel="Reveal Export"
            idleLogText="Ready to scan shots or beats."
          />
        </section>

        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Analyzer Mode & Parameters</span>
            </div>

            <SegmentedControl
              options={MODES}
              value={prefs.mode}
              onChange={(mode) => updatePrefs({ mode })}
              variant="subtle"
            />

            {showSceneOpts && (
              <>
                <div>
                  <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                    SHOT DETECTOR
                  </div>
                  <SegmentedControl options={DETECTORS} value={prefs.detector} onChange={(detector) => updatePrefs({ detector })} variant="subtle" />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                      <span>THRESHOLD</span>
                      <span className="mono">{prefs.threshold.toFixed(0)}</span>
                    </div>
                    <input
                      type="range"
                      className="rq-slider"
                      min={10}
                      max={60}
                      step={1}
                      value={prefs.threshold}
                      onChange={(e) => updatePrefs({ threshold: Number(e.target.value) })}
                    />
                  </div>
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                      <span>MIN SCENE</span>
                      <span className="mono">{prefs.minSceneLen.toFixed(1)}s</span>
                    </div>
                    <input
                      type="range"
                      className="rq-slider"
                      min={0.2}
                      max={2.0}
                      step={0.1}
                      value={prefs.minSceneLen}
                      onChange={(e) => updatePrefs({ minSceneLen: Number(e.target.value) })}
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 500 }}>Auto-split into individual scene clips</div>
                    <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                      Slice every detected cut into its own .mp4 clip
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={prefs.splitClips}
                    onChange={(splitClips) => updatePrefs({ splitClips })}
                    label="Auto-split scenes"
                  />
                </div>

                {prefs.splitClips && (
                  <SegmentedControl options={CLIP_MODES} value={prefs.clipMode} onChange={(clipMode) => updatePrefs({ clipMode })} variant="subtle" />
                )}
              </>
            )}

            {showBeatOpts && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  <span>ONSET / DROP SENSITIVITY</span>
                  <span className="mono">{Math.round(prefs.sensitivity * 100)}%</span>
                </div>
                <input
                  type="range"
                  className="rq-slider"
                  min={0.15}
                  max={1.0}
                  step={0.05}
                  value={prefs.sensitivity}
                  onChange={(e) => updatePrefs({ sensitivity: Number(e.target.value) })}
                />
              </div>
            )}

            <button
              type="button"
              className="rq-btn-cta"
              style={{ width: '100%' }}
              disabled={!probe || Boolean(activeJob)}
              onClick={handleAnalyze}
            >
              <Activity size={15} />
              <span>{activeJob ? 'Analyzing...' : 'Run Analysis'}</span>
            </button>
          </section>

          <OutputFolderDock
            title="Analysis & Clips Output Folder"
            dirPath={settings.analyzerDir}
            onChangeDir={(analyzerDir) => onUpdateSettings({ ...settings, analyzerDir })}
          />
        </div>
      </div>

      {analysis?.beatData && (
        <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Beat & Impact Map</span>
            <div style={{ display: 'flex', gap: '8px', textTransform: 'none', letterSpacing: 0 }}>
              <span className="rq-meta-badge">{analysis.beatData.bpm} BPM</span>
              <span className="rq-meta-badge">{analysis.beatData.beats.length} Beats</span>
              <span className="rq-meta-badge">{analysis.beatData.onsets.length} Peaks</span>
              <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.revealFile(analysis.beatData!.jsxPath)}>
                <FolderOpen size={12} />
                <span>AE Script (.jsx)</span>
              </button>
              <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.revealFile(analysis.beatData!.labelsPath)}>
                <FolderOpen size={12} />
                <span>Labels (.txt)</span>
              </button>
            </div>
          </div>

          <div
            style={{
              height: '72px',
              backgroundColor: 'var(--bg-void)',
              borderRadius: '8px',
              padding: '8px',
              display: 'flex',
              alignItems: 'flex-end',
              gap: '2px',
            }}
          >
            {analysis.beatData.envelope.map((v, idx) => (
              <div
                key={idx}
                style={{
                  flex: 1,
                  height: `${Math.max(8, Math.round(v * 100))}%`,
                  backgroundColor: v > 0.72 ? 'var(--ink-primary)' : 'var(--ink-muted)',
                  borderRadius: '2px',
                }}
              />
            ))}
          </div>
        </section>
      )}

      {analysis?.sceneData && (
        <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Detected Scene Cuts ({analysis.sceneData.scenes.length})</span>
            <div style={{ display: 'flex', gap: '8px', textTransform: 'none', letterSpacing: 0 }}>
              <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.revealFile(analysis.sceneData!.edlPath)}>
                <FolderOpen size={12} />
                <span>EDL</span>
              </button>
              <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.revealFile(analysis.sceneData!.csvPath)}>
                <FolderOpen size={12} />
                <span>CSV</span>
              </button>
              {analysis.sceneData.clipsDir && (
                <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.openFolder(analysis.sceneData!.clipsDir!)}>
                  <Scissors size={12} />
                  <span>Open Split Clips</span>
                </button>
              )}
            </div>
          </div>

          <div style={{ maxHeight: '220px', overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '6px' }}>
            {analysis.sceneData.scenes.map((sc) => (
              <div key={sc.index} style={{ backgroundColor: 'var(--bg-rail)', borderRadius: '8px', padding: '8px 10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: '11.5px', fontWeight: 600 }}>
                  #{String(sc.index).padStart(2, '0')}
                </span>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
                  {sc.startTc} → {sc.endTc}
                </span>
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                  {sc.duration.toFixed(2)}s
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
