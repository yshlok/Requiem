import React, { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  FileAudio,
  Film,
  FolderOpen,
  Scissors,
  Square,
  Upload,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { formatTimestamp, TrimTimeline } from '../components/TrimTimeline';
import type {
  AppSettings,
  ClipAudioMode,
  ClipMode,
  ClipperPreferences,
  ClipRequest,
  ClipSpeed,
  MediaProbeResult,
  QueueJob,
} from '../types/requiem';

interface ClipperViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartClip: (req: ClipRequest, fileName: string) => void;
  onCancelJob: (id: string) => void;
  onNotify: (msg: string) => void;
}

const MODES: Array<{ value: ClipMode; label: string }> = [
  { value: 'lossless', label: 'Lossless Cut' },
  { value: 'accurate', label: 'Frame-Accurate' },
];

const SPEEDS: Array<{ value: ClipSpeed; label: string }> = [
  { value: '0.5', label: '0.5x' },
  { value: '0.75', label: '0.75x' },
  { value: '1', label: '1.0x' },
  { value: '1.25', label: '1.25x' },
  { value: '1.5', label: '1.5x' },
  { value: '2', label: '2.0x' },
];

const AUDIO_MODES: Array<{ value: ClipAudioMode; label: string }> = [
  { value: 'keep', label: 'Keep Audio' },
  { value: 'mute', label: 'Mute' },
  { value: 'replace', label: 'Replace Track' },
];

export const ClipperView: React.FC<ClipperViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  onStartClip,
  onCancelJob,
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [trimStart, setTrimStart] = useState('00:00');
  const [trimEnd, setTrimEnd] = useState('00:15');
  const [replaceAudioPath, setReplaceAudioPath] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const prefs = settings.uiPreferences.clipper;

  const updatePrefs = (patch: Partial<ClipperPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        clipper: { ...prefs, ...patch },
      },
    });
  };

  const loadFile = async (p: string) => {
    try {
      const info = await requiemApi.media.probeFile(p);
      setProbe(info);
      if (info.duration > 0) {
        setTrimStart('00:00');
        setTrimEnd(formatTimestamp(info.duration));
      }
    } catch {
      onNotify('Could not read video file.');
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

  const handlePickFile = async () => {
    const picked = await requiemApi.fs.pickMediaFile();
    if (picked) void loadFile(picked);
  };

  const handlePickAudio = async () => {
    const picked = await requiemApi.fs.pickMediaFile();
    if (picked) setReplaceAudioPath(picked);
  };

  const handleClip = () => {
    if (!probe) return;
    if (prefs.audioMode === 'replace' && !replaceAudioPath) {
      onNotify('Pick a replacement audio track or switch back to Keep Audio.');
      return;
    }
    onStartClip(
      {
        id: `clip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        trimStart,
        trimEnd,
        mode: prefs.mode,
        speed: prefs.speed,
        audioMode: prefs.audioMode,
        replaceAudioPath,
        outputDir: settings.clipperDir,
      },
      probe.fileName
    );
  };

  const shownJob = activeJob || latestCompleted;

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Video Clipper & Speed</h1>
          <p className="rq-page-subtitle">
            Cut local clips losslessly, adjust edit speed, or swap stems onto any video
          </p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        {/* Left: Source + Interactive Timeline */}
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Source Clip</span>
            {probe && (
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ height: '26px', padding: '0 10px', fontSize: '11.5px' }}
                onClick={() => void handlePickFile()}
              >
                Replace
              </button>
            )}
          </div>

          {!probe ? (
            <div className={`rq-dropzone ${dragging ? 'dragging' : ''}`} style={{ flex: 1 }} onClick={() => void handlePickFile()}>
              <Upload size={22} style={{ color: 'var(--ink-secondary)' }} />
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop video file here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                MP4, MOV, MKV, WEBM · Trim, speed up/slow down, or swap audio
              </div>
              <button type="button" className="rq-btn-ghost" style={{ marginTop: '6px' }}>
                Browse Video
              </button>
            </div>
          ) : (
            <>
              <div
                className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                style={{ minHeight: '96px', alignItems: 'stretch', justifyContent: 'center', textAlign: 'left', padding: '14px 16px' }}
                onClick={() => void handlePickFile()}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <div style={{ width: '38px', height: '38px', borderRadius: '10px', backgroundColor: 'var(--bg-card)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <Film size={17} />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '13.5px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {probe.fileName}
                    </div>
                    <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                      {probe.width && probe.height ? `${probe.width}x${probe.height} · ` : ''}
                      {probe.codec} · {(probe.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                    </div>
                  </div>
                </div>
              </div>

              <TrimTimeline
                durationSec={probe.duration}
                trimStart={trimStart}
                trimEnd={trimEnd}
                onChange={(s, e) => {
                  setTrimStart(s);
                  setTrimEnd(e);
                }}
              />
            </>
          )}

          <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px', marginTop: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span className="mono" style={{ fontSize: '22px', fontWeight: 600 }}>
                {shownJob ? `${Math.round(shownJob.progress)}%` : '0%'}
              </span>
              <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                {shownJob ? shownJob.stage.toUpperCase() : 'STANDBY'}
              </span>
            </div>

            <div className={`rq-progress-track ${shownJob?.status === 'running' ? 'is-running' : ''}`}>
              <div className="rq-progress-fill" style={{ transform: `scaleX(${(shownJob?.progress ?? 0) / 100})` }} />
            </div>

            {shownJob?.error && (
              <div style={{ padding: '8px 10px', borderRadius: '8px', backgroundColor: 'var(--bg-active)', fontSize: '12px' }}>
                {shownJob.error}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <div style={{ display: 'flex', gap: '8px' }}>
                {activeJob && (
                  <button type="button" className="rq-btn-ghost" style={{ height: '30px', fontSize: '12px' }} onClick={() => onCancelJob(activeJob.id)}>
                    <Square size={12} />
                    <span>Cancel</span>
                  </button>
                )}
                {shownJob?.status === 'completed' && shownJob.outputPath && (
                  <button type="button" className="rq-btn-ghost" style={{ height: '30px', fontSize: '12px' }} onClick={() => void requiemApi.fs.revealFile(shownJob.outputPath!)}>
                    <FolderOpen size={13} />
                    <span>Reveal Clip</span>
                  </button>
                )}
              </div>

              <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px', color: 'var(--ink-secondary)' }} onClick={() => updatePrefs({ showLog: !prefs.showLog })}>
                <span>FFmpeg Log</span>
                {prefs.showLog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            </div>

            <div className={`rq-accordion ${prefs.showLog ? 'open' : ''}`}>
              <div className="rq-accordion-inner">
                <div className="mono" style={{ backgroundColor: 'var(--bg-void)', borderRadius: '8px', padding: '10px', maxHeight: '120px', overflowY: 'auto', fontSize: '11px', color: 'var(--ink-secondary)', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                  {shownJob && shownJob.logs.length > 0 ? shownJob.logs.slice(-25).map((l, i) => <div key={i}>{l}</div>) : <div style={{ color: 'var(--ink-muted)' }}>Waiting for clipper...</div>}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Right: Cut & Speed Controls + Dedicated Output Dock */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Clip Controls</span>
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                CUT MODE
              </div>
              <SegmentedControl options={MODES} value={prefs.mode} onChange={(mode) => updatePrefs({ mode })} variant="subtle" />
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                SPEED MULTIPLIER
              </div>
              <SegmentedControl options={SPEEDS} value={prefs.speed} onChange={(speed) => updatePrefs({ speed })} variant="subtle" />
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                AUDIO TRACK
              </div>
              <SegmentedControl options={AUDIO_MODES} value={prefs.audioMode} onChange={(audioMode) => updatePrefs({ audioMode })} variant="subtle" />

              {prefs.audioMode === 'replace' && (
                <div style={{ marginTop: '10px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <div className="mono" style={{ flex: 1, backgroundColor: 'var(--bg-control)', borderRadius: '8px', padding: '8px 12px', fontSize: '11.5px', color: replaceAudioPath ? 'var(--ink-primary)' : 'var(--ink-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {replaceAudioPath ? replaceAudioPath.split(/[\\/]/).pop() : 'No replacement audio chosen'}
                  </div>
                  <button type="button" className="rq-btn-ghost" onClick={() => void handlePickAudio()}>
                    <FileAudio size={14} />
                    <span>Pick Stem</span>
                  </button>
                </div>
              )}
            </div>

            <button type="button" className="rq-btn-cta" style={{ width: '100%' }} disabled={!probe || Boolean(activeJob)} onClick={handleClip}>
              <Scissors size={15} />
              <span>{activeJob ? 'Exporting Clip...' : 'Export Clip'}</span>
            </button>
          </section>

          <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div className="rq-card-title" style={{ marginBottom: 0 }}>
              <span>Clips Output Folder</span>
            </div>
            <div className="mono" style={{ backgroundColor: 'var(--bg-control)', borderRadius: '8px', padding: '9px 12px', fontSize: '12px', color: 'var(--ink-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={settings.clipperDir}>
              {settings.clipperDir}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ flex: 1 }}
                onClick={async () => {
                  const picked = await requiemApi.fs.pickDirectory(settings.clipperDir);
                  if (picked) onUpdateSettings({ ...settings, clipperDir: picked });
                }}
              >
                <span>Change</span>
              </button>
              <button type="button" className="rq-btn-ghost" style={{ flex: 1 }} onClick={() => void requiemApi.fs.openFolder(settings.clipperDir)}>
                <FolderOpen size={14} />
                <span>Open</span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
