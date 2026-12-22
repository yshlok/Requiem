import React, { useEffect, useState } from 'react';
import { Captions, Copy, FileText, Film, FolderOpen, Upload } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { OutputFolderDock, WorkerTelemetryWell } from '../components/StudioComponents';
import { ToggleSwitch } from '../components/ToggleSwitch';
import type {
  AppSettings,
  CaptionFormat,
  CaptionsPreferences,
  CaptionsRequest,
  CaptionStyle,
  MediaProbeResult,
  QueueJob,
  WhisperModelId,
} from '../types/requiem';

interface CaptionsViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartCaptions: (req: CaptionsRequest, fileName: string) => void;
  onCancelJob: (id: string) => void;
  onNotify: (msg: string) => void;
}

interface CueItem {
  index: number;
  start: number;
  end: number;
  text: string;
}

const MODELS: Array<{ id: WhisperModelId; name: string; desc: string; tag: string }> = [
  { id: 'small', name: 'Whisper Small', desc: 'Fast & accurate English/multilingual timing', tag: 'FAST' },
  { id: 'medium', name: 'Whisper Medium', desc: 'Higher precision for anime/JP/complex speech', tag: 'BALANCED' },
  { id: 'large-v3-turbo', name: 'Whisper Large v3 Turbo', desc: 'Top-tier accuracy on dialogue & accents', tag: 'BEST' },
];

const FORMATS: Array<{ value: CaptionFormat; label: string }> = [
  { value: 'ass', label: 'ASS (Styled)' },
  { value: 'srt', label: 'SRT' },
  { value: 'vtt', label: 'VTT' },
  { value: 'txt', label: 'TXT' },
];

const STYLES: Array<{ value: CaptionStyle; label: string }> = [
  { value: 'tiktok_pop', label: 'TikTok Pop' },
  { value: 'karaoke_wipe', label: 'Karaoke' },
  { value: 'minimal_mono', label: 'Mono' },
  { value: 'cinema_sub', label: 'Cinema' },
];

const LANGUAGES = [
  { value: 'auto', label: 'Auto' },
  { value: 'en', label: 'EN' },
  { value: 'ja', label: 'JA' },
  { value: 'ko', label: 'KO' },
  { value: 'zh', label: 'ZH' },
];

const ACCENTS = ['#FFFFFF', '#FFE600', '#00E5FF', '#FF4D6D'];

export const CaptionsView: React.FC<CaptionsViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  onStartCaptions,
  onCancelJob,
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [dragging, setDragging] = useState(false);
  const [cues, setCues] = useState<CueItem[]>([]);
  const [extraPaths, setExtraPaths] = useState<{ srt?: string; ass?: string; burned?: string }>({});

  const prefs = settings.uiPreferences.captions;

  const updatePrefs = (patch: Partial<CaptionsPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        captions: { ...prefs, ...patch },
      },
    });
  };

  const loadFile = async (p: string) => {
    try {
      const info = await requiemApi.media.probeFile(p);
      setProbe(info);
    } catch {
      onNotify('Could not read selected media.');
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

  useEffect(() => {
    if (latestCompleted?.status === 'completed' && latestCompleted.extraJson) {
      try {
        const parsed = JSON.parse(latestCompleted.extraJson) as {
          cues_path?: string;
          srt_path?: string;
          ass_path?: string;
          burned_video?: string;
        };
        setExtraPaths({
          srt: parsed.srt_path,
          ass: parsed.ass_path,
          burned: parsed.burned_video ?? undefined,
        });
        if (parsed.cues_path) {
          void requiemApi.fs.readTextFile(parsed.cues_path).then((raw) => {
            const list = JSON.parse(raw) as CueItem[];
            setCues(list);
          });
        }
      } catch {
        // ignore
      }
    }
  }, [latestCompleted?.id, latestCompleted?.status, latestCompleted?.extraJson]);

  const handleGenerate = () => {
    if (!probe) return;
    onStartCaptions(
      {
        id: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        model: prefs.model,
        language: prefs.language,
        format: prefs.format,
        style: prefs.style,
        wordsPerLine: prefs.wordsPerLine,
        fontSize: prefs.fontSize,
        accentColor: prefs.accentColor,
        burnVideo: prefs.burnVideo && probe.isVideo,
        outputDir: settings.captionsDir,
      },
      probe.fileName
    );
  };

  const shownJob = activeJob || latestCompleted;

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Auto Captions & Subtitles</h1>
          <p className="rq-page-subtitle">
            Word-level Whisper transcription · Export SRT, kinetic ASS karaoke, or burn captions onto video
          </p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Source Media</span>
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
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop video or voice track here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                Generates word-synced .ass / .srt / .vtt subtitles + optional burned-in video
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
                  {probe.isVideo ? <Film size={18} /> : <FileText size={18} />}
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
            idleLogText="Whisper worker unloaded (0 MB idle)."
          />
        </section>

        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Transcription & Style</span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {MODELS.map((m) => {
                const active = prefs.model === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`rq-model-item ${active ? 'active' : ''}`}
                    onClick={() => updatePrefs({ model: m.id })}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '13px', fontWeight: 600 }}>{m.name}</div>
                      <div className="rq-model-sub" style={{ fontSize: '11.5px', color: active ? '#404040' : 'var(--ink-secondary)' }}>
                        {m.desc}
                      </div>
                    </div>
                    <span className="mono" style={{ fontSize: '10.5px', fontWeight: 600, padding: '3px 7px', borderRadius: '6px', backgroundColor: active ? 'rgba(0,0,0,0.12)' : 'var(--bg-card)', color: active ? '#050505' : 'var(--ink-secondary)', flexShrink: 0 }}>
                      {m.tag}
                    </span>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  LANGUAGE
                </div>
                <SegmentedControl options={LANGUAGES} value={prefs.language} onChange={(language) => updatePrefs({ language })} variant="subtle" />
              </div>
              <div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  PRIMARY FORMAT
                </div>
                <SegmentedControl options={FORMATS} value={prefs.format} onChange={(format) => updatePrefs({ format })} variant="subtle" />
              </div>
            </div>

            <div>
              <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                KINETIC ASS STYLE
              </div>
              <SegmentedControl options={STYLES} value={prefs.style} onChange={(style) => updatePrefs({ style })} variant="subtle" />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', alignItems: 'center' }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  <span>WORDS / LINE</span>
                  <span className="mono">{prefs.wordsPerLine}</span>
                </div>
                <input
                  type="range"
                  className="rq-slider"
                  min={1}
                  max={8}
                  step={1}
                  value={prefs.wordsPerLine}
                  onChange={(e) => updatePrefs({ wordsPerLine: Number(e.target.value) })}
                />
              </div>

              <div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  HIGHLIGHT COLOR
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  {ACCENTS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => updatePrefs({ accentColor: hex })}
                      style={{
                        width: '26px',
                        height: '26px',
                        borderRadius: '50%',
                        backgroundColor: hex,
                        boxShadow:
                          prefs.accentColor === hex
                            ? '0 0 0 2px var(--bg-card), 0 0 0 4px var(--ink-primary)'
                            : 'none',
                      }}
                      title={hex}
                    />
                  ))}
                </div>
              </div>
            </div>

            {(!probe || probe.isVideo) && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0' }}>
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 500 }}>Burn captions onto video (.mp4)</div>
                  <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                    Hardcode styled ASS captions with NVENC / H.264
                  </div>
                </div>
                <ToggleSwitch
                  checked={prefs.burnVideo}
                  onChange={(burnVideo) => updatePrefs({ burnVideo })}
                  label="Burn captions onto video"
                />
              </div>
            )}

            <button
              type="button"
              className="rq-btn-cta"
              style={{ width: '100%' }}
              disabled={!probe || Boolean(activeJob)}
              onClick={handleGenerate}
            >
              <Captions size={15} />
              <span>{activeJob ? 'Transcribing...' : 'Generate Captions'}</span>
            </button>
          </section>

          <OutputFolderDock
            title="Captions Output Folder"
            dirPath={settings.captionsDir}
            onChangeDir={(captionsDir) => onUpdateSettings({ ...settings, captionsDir })}
          />
        </div>
      </div>

      {cues.length > 0 && (
        <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Transcript & Timing Cues ({cues.length})</span>
            <div style={{ display: 'flex', gap: '8px', textTransform: 'none', letterSpacing: 0 }}>
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ height: '28px', fontSize: '11.5px' }}
                onClick={() => {
                  const full = cues.map((c) => c.text).join(' ');
                  void navigator.clipboard.writeText(full);
                  onNotify('Transcript copied to clipboard');
                }}
              >
                <Copy size={12} />
                <span>Copy Text</span>
              </button>
              {extraPaths.ass && (
                <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.revealFile(extraPaths.ass!)}>
                  <FolderOpen size={12} />
                  <span>ASS</span>
                </button>
              )}
              {extraPaths.srt && (
                <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.revealFile(extraPaths.srt!)}>
                  <FolderOpen size={12} />
                  <span>SRT</span>
                </button>
              )}
              {extraPaths.burned && (
                <button type="button" className="rq-btn-ghost" style={{ height: '28px', fontSize: '11.5px' }} onClick={() => void requiemApi.fs.revealFile(extraPaths.burned!)}>
                  <Film size={12} />
                  <span>Video</span>
                </button>
              )}
            </div>
          </div>

          <div style={{ maxHeight: '240px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {cues.map((c) => (
              <div
                key={c.index}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                  backgroundColor: 'var(--bg-rail)',
                  borderRadius: '8px',
                  padding: '8px 12px',
                }}
              >
                <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', flexShrink: 0 }}>
                  {c.start.toFixed(2)}s → {c.end.toFixed(2)}s
                </span>
                <span style={{ fontSize: '13px', fontWeight: 500 }}>{c.text}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
