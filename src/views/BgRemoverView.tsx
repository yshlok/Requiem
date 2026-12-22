import React, { useEffect, useState } from 'react';
import { Film, Image as ImageIcon, Layers, Upload } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { OutputFolderDock, WorkerTelemetryWell } from '../components/StudioComponents';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { formatTimestamp, TrimTimeline } from '../components/TrimTimeline';
import type {
  AppSettings,
  BgOutputFormat,
  BgRemoverModel,
  BgRemoverPreferences,
  BgRemoverRequest,
  MediaProbeResult,
  QueueJob,
} from '../types/requiem';

interface BgRemoverViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartBgRemove: (req: BgRemoverRequest, fileName: string) => void;
  onCancelJob: (id: string) => void;
  onNotify: (msg: string) => void;
}

const MODELS: Array<{ id: BgRemoverModel; name: string; desc: string; tag: string }> = [
  { id: 'isnet-anime', name: 'ISNet Anime', desc: 'Tuned for anime characters, cel-shaded renders & game cuts', tag: 'ANIME' },
  { id: 'birefnet-general', name: 'BiRefNet General', desc: 'High-resolution edge & hair precision matting', tag: 'BEST' },
  { id: 'u2net_human_seg', name: 'U2Net Human', desc: 'Fast isolation for live-action subjects & portraits', tag: 'HUMAN' },
];

const FORMATS: Array<{ value: BgOutputFormat; label: string }> = [
  { value: 'prores_4444', label: 'ProRes 4444' },
  { value: 'webm_alpha', label: 'WebM Alpha' },
  { value: 'green_screen', label: 'Green Screen' },
  { value: 'alpha_matte', label: 'Alpha Matte' },
  { value: 'png_seq', label: 'PNG Seq' },
];

export const BgRemoverView: React.FC<BgRemoverViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  onStartBgRemove,
  onCancelJob,
  onNotify,
}) => {
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [useTrim, setUseTrim] = useState(false);
  const [trimStart, setTrimStart] = useState('00:00');
  const [trimEnd, setTrimEnd] = useState('00:05');
  const [dragging, setDragging] = useState(false);

  const prefs = settings.uiPreferences.bgRemover;

  const updatePrefs = (patch: Partial<BgRemoverPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        bgRemover: { ...prefs, ...patch },
      },
    });
  };

  const loadFile = async (p: string) => {
    try {
      const info = await requiemApi.media.probeFile(p);
      setProbe(info);
      if (info.isVideo && info.duration > 0) {
        setTrimStart('00:00');
        setTrimEnd(formatTimestamp(Math.min(6, info.duration)));
      }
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
    onStartBgRemove(
      {
        id: `bg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        inputPath: probe.path,
        model: prefs.model,
        outputFormat: prefs.outputFormat,
        trimStart: probe.isVideo && useTrim ? trimStart : null,
        trimEnd: probe.isVideo && useTrim ? trimEnd : null,
        outputDir: settings.bgRemoverDir,
      },
      probe.fileName
    );
  };

  const shownJob = activeJob || latestCompleted;
  const isImage = probe ? !probe.isVideo && /\.(png|jpe?g|webp|bmp)$/i.test(probe.fileName) : false;

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">AI Background Remover</h1>
          <p className="rq-page-subtitle">
            Local video rotoscoping & character matting (DirectML ONNX) · Export ProRes 4444 Alpha or AE Track Mattes
          </p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Source Video or Image</span>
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
              <div style={{ fontSize: '14px', fontWeight: 600 }}>Drop character clip or PNG/JPG here</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                ISNet Anime, BiRefNet & U2Net · Exports transparent ProRes 4444, WebM Alpha, or Track Matte
              </div>
              <button type="button" className="rq-btn-ghost" style={{ marginTop: '6px' }}>
                Browse Media
              </button>
            </div>
          ) : (
            <>
              <div
                className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                style={{ minHeight: '96px', alignItems: 'stretch', justifyContent: 'center', textAlign: 'left', padding: '14px 16px' }}
                onClick={async () => {
                  const p = await requiemApi.fs.pickMediaFile();
                  if (p) void loadFile(p);
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <div style={{ width: '38px', height: '38px', borderRadius: '10px', backgroundColor: 'var(--bg-card)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    {isImage ? <ImageIcon size={17} /> : <Film size={17} />}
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

              {probe.isVideo && (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ fontSize: '13px', fontWeight: 500 }}>Matte trimmed clip range only</div>
                      <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                        Speed up rotoscoping by selecting only the exact 2–8s cut you need
                      </div>
                    </div>
                    <ToggleSwitch checked={useTrim} onChange={setUseTrim} label="Matte trimmed range" />
                  </div>
                  {useTrim && (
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
                </>
              )}
            </>
          )}

          <WorkerTelemetryWell
            shownJob={shownJob}
            activeJob={activeJob}
            showLog={prefs.showLog}
            onToggleLog={() => updatePrefs({ showLog: !prefs.showLog })}
            onCancel={onCancelJob}
            revealLabel="Reveal Cutout"
            idleLogText="Matting engine idle (0 MB VRAM)."
          />
        </section>

        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-4px' }}>
              <span>Matting Model & Export</span>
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

            {!isImage && (
              <div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  ALPHA / COMPOSITE FORMAT
                </div>
                <SegmentedControl
                  options={FORMATS}
                  value={prefs.outputFormat}
                  onChange={(outputFormat) => updatePrefs({ outputFormat })}
                  variant="subtle"
                />
              </div>
            )}

            <button
              type="button"
              className="rq-btn-cta"
              style={{ width: '100%' }}
              disabled={!probe || Boolean(activeJob)}
              onClick={handleRun}
            >
              <Layers size={15} />
              <span>{activeJob ? 'Matting Subject...' : 'Remove Background'}</span>
            </button>
          </section>

          <OutputFolderDock
            title="Matting Output Folder"
            dirPath={settings.bgRemoverDir}
            onChangeDir={(bgRemoverDir) => onUpdateSettings({ ...settings, bgRemoverDir })}
          />
        </div>
      </div>
    </div>
  );
};
