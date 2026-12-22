import React, { useEffect, useState } from 'react';
import {
  AudioLines,
  Film,
  Mic,
  Scissors,
  Sparkles,
  Trash2,
  Upload,
  UserCheck,
  Volume2,
} from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { AudioPreviewCard, OutputFolderDock, WorkerTelemetryWell } from '../components/StudioComponents';
import type {
  AppSettings,
  MediaProbeResult,
  QueueJob,
  VoiceFormat,
  VoiceMode,
  VoiceMuxMode,
  VoiceProfile,
  VoiceStudioPreferences,
  VoiceStudioRequest,
} from '../types/requiem';

interface VoiceStudioViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  incomingFilePath: string | null;
  onClearIncomingFile: () => void;
  activeJob: QueueJob | undefined;
  latestCompleted: QueueJob | undefined;
  onStartVoice: (req: VoiceStudioRequest, title: string) => void;
  onCancelJob: (id: string) => void;
  onSendToClipper: (path: string) => void;
  onSendToVocalRemover: (path: string) => void;
  onNotify: (msg: string) => void;
}

const MODES: Array<{ value: VoiceMode; label: string }> = [
  { value: 'clone', label: 'Voice Clone' },
  { value: 'design', label: 'Voice Design' },
  { value: 'neural', label: 'Instant Neural' },
  { value: 'auto', label: 'Auto Voice' },
];

const FORMATS: Array<{ value: VoiceFormat; label: string }> = [
  { value: 'wav', label: 'WAV (48kHz PCM)' },
  { value: 'mp3', label: 'MP3 (320k)' },
];

const MUX_MODES: Array<{ value: VoiceMuxMode; label: string }> = [
  { value: 'replace', label: 'Replace Video Audio' },
  { value: 'mix', label: 'Duck & Mix Over Video' },
];

const NON_VERBAL_TAGS = ['[laughter]', '[sigh]', '[question-en]', '[surprise-oh]', '[surprise-ah]'];

const DESIGN_PRESETS = [
  { label: 'Deep Trailer Male', value: 'male, adult, very low pitch, dramatic, American accent' },
  { label: 'Soft Female Narrator', value: 'female, young adult, warm, gentle, American accent' },
  { label: 'British Storyteller', value: 'male, middle-aged, calm, British accent' },
  { label: 'Anime Whisper', value: 'female, young, soft whisper, expressive' },
  { label: 'High Energy Hype', value: 'male, young adult, energetic, bright pitch, American accent' },
];

const NEURAL_VOICES = [
  { id: 'en-US-AndrewMultilingualNeural', label: 'Andrew (EN · Deep Warm)' },
  { id: 'en-US-AvaMultilingualNeural', label: 'Ava (EN · Expressive)' },
  { id: 'en-GB-RyanNeural', label: 'Ryan (UK · Narrator)' },
  { id: 'en-GB-SoniaNeural', label: 'Sonia (UK · Clean)' },
  { id: 'ja-JP-KeitaNeural', label: 'Keita (JP · Male)' },
  { id: 'ja-JP-NanamiNeural', label: 'Nanami (JP · Female)' },
  { id: 'ko-KR-InJoonNeural', label: 'InJoon (KR · Male)' },
  { id: 'zh-CN-YunxiNeural', label: 'Yunxi (ZH · Male)' },
];

export const VoiceStudioView: React.FC<VoiceStudioViewProps> = ({
  settings,
  onUpdateSettings,
  incomingFilePath,
  onClearIncomingFile,
  activeJob,
  latestCompleted,
  onStartVoice,
  onCancelJob,
  onSendToClipper,
  onSendToVocalRemover,
  onNotify,
}) => {
  const [text, setText] = useState(
    'Every single frame in this edit was built to hit on the exact beat drop.'
  );
  const [refAudio, setRefAudio] = useState<string>('');
  const [refProbe, setRefProbe] = useState<MediaProbeResult | null>(null);
  const [refText, setRefText] = useState('');
  const [saveVoiceName, setSaveVoiceName] = useState('');
  const [instruct, setInstruct] = useState('male, young adult, low pitch, calm, American accent');
  const [outName, setOutName] = useState('');
  const [muxVideo, setMuxVideo] = useState('');
  const [profiles, setProfiles] = useState<VoiceProfile[]>([]);
  const [dragging, setDragging] = useState(false);

  const prefs = settings.uiPreferences.voiceStudio;

  const updatePrefs = (patch: Partial<VoiceStudioPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        voiceStudio: { ...prefs, ...patch },
      },
    });
  };

  const refreshProfiles = async () => {
    try {
      const list = await requiemApi.voices.list();
      setProfiles(list);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void refreshProfiles();
  }, []);

  const loadRefFile = async (p: string) => {
    try {
      const info = await requiemApi.media.probeFile(p);
      setRefAudio(info.path);
      setRefProbe(info);
    } catch {
      onNotify('Could not read reference media.');
    }
  };

  useEffect(() => {
    if (incomingFilePath) {
      void loadRefFile(incomingFilePath);
      updatePrefs({ mode: 'clone' });
      onClearIncomingFile();
    }
  }, [incomingFilePath]);

  useEffect(() => {
    return requiemApi.window.onFileDrop((ev) => {
      if (ev.type === 'enter' || ev.type === 'over') setDragging(true);
      else if (ev.type === 'leave') setDragging(false);
      else if (ev.type === 'drop') {
        setDragging(false);
        if (ev.paths[0]) {
          void loadRefFile(ev.paths[0]);
          updatePrefs({ mode: 'clone' });
        }
      }
    });
  }, [prefs]);

  useEffect(() => {
    if (latestCompleted?.status === 'completed') {
      void refreshProfiles();
    }
  }, [latestCompleted?.id, latestCompleted?.status]);

  const handleGenerate = () => {
    if (!text.trim()) {
      onNotify('Enter script text to synthesize.');
      return;
    }
    if (prefs.mode === 'clone' && !refAudio) {
      onNotify('Drop a 3–15s reference clip or pick a saved voice profile.');
      return;
    }
    const shortTitle = text.trim().slice(0, 36) + (text.trim().length > 36 ? '...' : '');
    onStartVoice(
      {
        id: `voice_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        text: text.trim(),
        mode: prefs.mode,
        refAudio: prefs.mode === 'clone' ? refAudio : null,
        refText: prefs.mode === 'clone' && refText.trim() ? refText.trim() : null,
        instruct: prefs.mode === 'design' ? instruct.trim() : null,
        neuralVoice: prefs.mode === 'neural' ? prefs.neuralVoice : null,
        speed: prefs.speed,
        steps: prefs.steps,
        format: prefs.format,
        outName: outName.trim() || null,
        saveVoiceName: prefs.mode === 'clone' && saveVoiceName.trim() ? saveVoiceName.trim() : null,
        muxVideo: muxVideo.trim() || null,
        muxMode: muxVideo.trim() ? prefs.muxMode : null,
        outputDir: settings.voiceStudioDir,
      },
      shortTitle
    );
  };

  const shownJob = activeJob || latestCompleted;
  let extraMuxedVideo: string | null = null;
  if (shownJob?.status === 'completed' && shownJob.extraJson) {
    try {
      const parsed = JSON.parse(shownJob.extraJson) as { muxed_video?: string };
      extraMuxedVideo = parsed.muxed_video ?? null;
    } catch {
      // ignore
    }
  }

  return (
    <div className="rq-main-inner">
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">AI Voice Studio</h1>
          <p className="rq-page-subtitle">
            Local ElevenLabs-style voice cloning, voice design & video dubbing · Powered by OmniVoice & Edge Neural
          </p>
        </div>
      </div>

      <div className="rq-vocal-grid">
        {/* Left: Script Composer + Telemetry */}
        <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="rq-card-title" style={{ marginBottom: 0 }}>
            <span>Voice Mode & Script</span>
            <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', textTransform: 'none' }}>
              {text.length} chars
            </span>
          </div>

          <SegmentedControl
            options={MODES}
            value={prefs.mode}
            onChange={(mode) => updatePrefs({ mode })}
            variant="subtle"
          />

          <textarea
            className="rq-batch-textarea"
            style={{ minHeight: '148px', maxHeight: '260px', fontFamily: 'var(--font-sans)', fontSize: '13.5px' }}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Write dialogue, narration, or hook lines..."
          />

          {prefs.mode !== 'neural' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
              <span style={{ fontSize: '11px', color: 'var(--ink-muted)', marginRight: '4px' }}>Tags:</span>
              {NON_VERBAL_TAGS.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="rq-trim-quick-btn"
                  onClick={() => setText((prev) => `${prev.trimEnd()} ${tag} `)}
                >
                  {tag}
                </button>
              ))}
            </div>
          )}

          {/* Optional Video Dubbing Target */}
          <div style={{ backgroundColor: 'var(--bg-rail)', borderRadius: '10px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--ink-secondary)' }}>
                VIDEO DUB / VOICEOVER (OPTIONAL)
              </span>
              {muxVideo && (
                <button
                  type="button"
                  className="rq-trim-quick-btn"
                  onClick={() => setMuxVideo('')}
                >
                  Clear
                </button>
              )}
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <div
                className="mono"
                style={{
                  flex: 1,
                  backgroundColor: 'var(--bg-control)',
                  borderRadius: '8px',
                  padding: '8px 10px',
                  fontSize: '11.5px',
                  color: muxVideo ? 'var(--ink-primary)' : 'var(--ink-muted)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {muxVideo ? muxVideo.split(/[\\/]/).pop() : 'None — export audio file only'}
              </div>
              <button
                type="button"
                className="rq-btn-ghost"
                style={{ height: '34px' }}
                onClick={async () => {
                  const p = await requiemApi.fs.pickMediaFile();
                  if (p) setMuxVideo(p);
                }}
              >
                <Film size={13} />
                <span>Attach Video</span>
              </button>
            </div>
            {muxVideo && (
              <SegmentedControl
                options={MUX_MODES}
                value={prefs.muxMode}
                onChange={(muxMode) => updatePrefs({ muxMode })}
                variant="subtle"
              />
            )}
          </div>

          <WorkerTelemetryWell
            shownJob={shownJob}
            activeJob={activeJob}
            showLog={prefs.showLog}
            onToggleLog={() => updatePrefs({ showLog: !prefs.showLog })}
            onCancel={onCancelJob}
            revealLabel="Reveal Audio"
            idleLogText="Voice engine idle (0 MB VRAM)."
          />
        </section>

        {/* Right: Mode Controls + Saved Voices + Output Folder */}
        <div className="rq-col-stack">
          <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="rq-card-title" style={{ marginBottom: '-2px' }}>
              <span>
                {prefs.mode === 'clone'
                  ? 'Reference Voice & Library'
                  : prefs.mode === 'design'
                    ? 'Voice Attribute Prompt'
                    : prefs.mode === 'neural'
                      ? 'Neural Voice Roster'
                      : 'Synthesis Settings'}
              </span>
            </div>

            {prefs.mode === 'clone' && (
              <>
                <div
                  className={`rq-dropzone ${dragging ? 'dragging' : ''}`}
                  style={{ minHeight: '92px', padding: '14px', gap: '6px' }}
                  onClick={async () => {
                    const p = await requiemApi.fs.pickMediaFile();
                    if (p) void loadRefFile(p);
                  }}
                >
                  <Upload size={18} style={{ color: 'var(--ink-secondary)' }} />
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>
                    {refProbe ? refProbe.fileName : 'Drop 3–15s reference audio or video'}
                  </div>
                  <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                    {refProbe
                      ? `${refProbe.codec} · ${refProbe.duration.toFixed(1)}s`
                      : 'WAV, MP3, M4A, MP4 — clean dry speech works best'}
                  </div>
                </div>

                {profiles.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--ink-secondary)' }}>
                      SAVED VOICE LIBRARY
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {profiles.map((vp) => {
                        const selected = refAudio === vp.audioPath;
                        return (
                          <div
                            key={vp.id}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              backgroundColor: selected ? 'var(--bg-cta)' : 'var(--bg-control)',
                              color: selected ? 'var(--ink-inverse)' : 'var(--ink-primary)',
                              borderRadius: '8px',
                              padding: '4px 8px',
                              fontSize: '12px',
                            }}
                          >
                            <button
                              type="button"
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 500 }}
                              onClick={() => {
                                setRefAudio(vp.audioPath);
                                setRefText(vp.refText || '');
                                setRefProbe({
                                  path: vp.audioPath,
                                  fileName: `${vp.name}.wav`,
                                  isVideo: false,
                                  duration: 0,
                                  sampleRate: 24000,
                                  channels: 1,
                                  width: null,
                                  height: null,
                                  fps: null,
                                  codec: 'WAV',
                                  sizeBytes: 0,
                                });
                              }}
                            >
                              <UserCheck size={12} />
                              <span>{vp.name}</span>
                            </button>
                            <button
                              type="button"
                              style={{ opacity: 0.6, display: 'flex', padding: '2px' }}
                              title="Delete saved voice"
                              onClick={async () => {
                                await requiemApi.voices.delete(vp.id);
                                void refreshProfiles();
                              }}
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                  <input
                    type="text"
                    className="rq-input"
                    style={{ height: '36px', fontSize: '12px' }}
                    value={refText}
                    onChange={(e) => setRefText(e.target.value)}
                    placeholder="Ref transcript (optional, auto-detected)"
                  />
                  <input
                    type="text"
                    className="rq-input"
                    style={{ height: '36px', fontSize: '12px' }}
                    value={saveVoiceName}
                    onChange={(e) => setSaveVoiceName(e.target.value)}
                    placeholder="Save to library as (optional)"
                  />
                </div>
              </>
            )}

            {prefs.mode === 'design' && (
              <>
                <input
                  type="text"
                  className="rq-input"
                  style={{ height: '40px', fontSize: '12.5px' }}
                  value={instruct}
                  onChange={(e) => setInstruct(e.target.value)}
                  placeholder="e.g. female, young adult, low pitch, whisper, british accent"
                />
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {DESIGN_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      className={`rq-chip ${instruct === p.value ? 'active' : ''}`}
                      style={{ padding: '0 10px', height: '28px', fontSize: '11.5px' }}
                      onClick={() => setInstruct(p.value)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </>
            )}

            {prefs.mode === 'neural' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '210px', overflowY: 'auto' }}>
                {NEURAL_VOICES.map((v) => {
                  const active = prefs.neuralVoice === v.id;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      className={`rq-model-item ${active ? 'active' : ''}`}
                      style={{ padding: '8px 12px' }}
                      onClick={() => updatePrefs({ neuralVoice: v.id })}
                    >
                      <span style={{ fontSize: '12.5px', fontWeight: 600 }}>{v.label}</span>
                      <span className="mono" style={{ fontSize: '10px', opacity: 0.7 }}>
                        INSTANT
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {prefs.mode === 'auto' && (
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', backgroundColor: 'var(--bg-rail)', padding: '12px', borderRadius: '8px' }}>
                OmniVoice will automatically synthesize a clean studio voice matching your text and inline tags.
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  <span>SPEED</span>
                  <span className="mono">{prefs.speed.toFixed(2)}x</span>
                </div>
                <input
                  type="range"
                  className="rq-slider"
                  min={0.6}
                  max={1.6}
                  step={0.05}
                  value={prefs.speed}
                  onChange={(e) => updatePrefs({ speed: Number(e.target.value) })}
                />
              </div>

              {prefs.mode !== 'neural' && (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                    <span>QUALITY STEPS</span>
                    <span className="mono">{prefs.steps}</span>
                  </div>
                  <input
                    type="range"
                    className="rq-slider"
                    min={12}
                    max={36}
                    step={4}
                    value={prefs.steps}
                    onChange={(e) => updatePrefs({ steps: Number(e.target.value) })}
                  />
                </div>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', alignItems: 'end' }}>
              <div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  FORMAT
                </div>
                <SegmentedControl
                  options={FORMATS}
                  value={prefs.format}
                  onChange={(format) => updatePrefs({ format })}
                  variant="subtle"
                />
              </div>
              <div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                  FILE NAME
                </div>
                <input
                  type="text"
                  className="rq-input"
                  style={{ height: '38px', fontSize: '12px' }}
                  value={outName}
                  onChange={(e) => setOutName(e.target.value)}
                  placeholder="Optional filename"
                />
              </div>
            </div>

            <button
              type="button"
              className="rq-btn-cta"
              style={{ width: '100%' }}
              disabled={!text.trim() || Boolean(activeJob)}
              onClick={handleGenerate}
            >
              {prefs.mode === 'neural' ? <Volume2 size={15} /> : <Mic size={15} />}
              <span>{activeJob ? 'Synthesizing...' : 'Generate Voice'}</span>
            </button>
          </section>

          <OutputFolderDock
            title="Voice Studio Output Folder"
            dirPath={settings.voiceStudioDir}
            onChangeDir={(voiceStudioDir) => onUpdateSettings({ ...settings, voiceStudioDir })}
          />
        </div>
      </div>

      {shownJob?.status === 'completed' && shownJob.outputPath && (
        <>
          <AudioPreviewCard filePath={shownJob.outputPath} title="Synthesized Voice Preview" />
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="rq-btn-ghost"
              onClick={() => onSendToVocalRemover(shownJob.outputPath!)}
            >
              <AudioLines size={14} />
              <span>Send to Vocal Remover</span>
            </button>
            <button
              type="button"
              className="rq-btn-ghost"
              onClick={() => onSendToClipper(extraMuxedVideo || shownJob.outputPath!)}
            >
              <Scissors size={14} />
              <span>Send to Clipper</span>
            </button>
            {extraMuxedVideo && (
              <button
                type="button"
                className="rq-btn-ghost"
                onClick={() => void requiemApi.fs.revealFile(extraMuxedVideo!)}
              >
                <Sparkles size={14} />
                <span>Reveal Dubbed Video</span>
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
};
