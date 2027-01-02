import React, { useEffect, useState } from 'react';
import { FolderOpen, RefreshCw, RotateCcw } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { ToggleSwitch } from '../components/ToggleSwitch';
import type {
  AppSettings,
  CookieBrowser,
  DownloaderPreferences,
  DownloadFormat,
  EncoderPreferences,
  EncoderRateMode,
  EncoderResolution,
  EngineStatus,
  GpuMode,
  PatcherHdrStrength,
  PatcherMode,
  PatcherPreferences,
  QualityPreset,
  SeparationFormat,
  SeparationModelId,
  SeparationOutputMode,
  SvfiEncoder,
  SvfiFactor,
  SvfiModelId,
  SvfiPreferences,
  VocalRemoverPreferences,
} from '../types/requiem';

interface SettingsViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  engineStatus: EngineStatus | null;
  onRefreshEngine: () => Promise<void>;
  onNotify?: (message: string) => void;
}

const GPU_OPTIONS: Array<{ value: GpuMode; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'cuda', label: 'CUDA' },
  { value: 'directml', label: 'DirectML' },
  { value: 'cpu', label: 'CPU' },
];

const COOKIE_OPTIONS: Array<{ value: CookieBrowser; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'chrome', label: 'Chrome' },
  { value: 'edge', label: 'Edge' },
  { value: 'firefox', label: 'Firefox' },
  { value: 'brave', label: 'Brave' },
];

const RATE_MODE_OPTIONS: Array<{ value: EncoderRateMode; label: string }> = [
  { value: 'crf', label: 'RF' },
  { value: 'bitrate', label: 'Bitrate (kbps)' },
];

const DL_QUALITY_OPTIONS: Array<{ value: QualityPreset; label: string }> = [
  { value: 'lossless', label: 'Max' },
  { value: '2160', label: '4K' },
  { value: '1440', label: '1440p' },
  { value: '1080', label: '1080p' },
  { value: '720', label: '720p' },
  { value: 'audio', label: 'Audio' },
];

const DL_VIDEO_FORMATS: Array<{ value: DownloadFormat; label: string }> = [
  { value: 'mp4', label: 'MP4' },
  { value: 'mov', label: 'MOV' },
  { value: 'mkv', label: 'MKV' },
  { value: 'webm', label: 'WEBM' },
];

const DL_AUDIO_FORMATS: Array<{ value: DownloadFormat; label: string }> = [
  { value: 'wav', label: 'WAV' },
  { value: 'flac', label: 'FLAC' },
  { value: 'm4a', label: 'M4A' },
  { value: 'mp3', label: 'MP3' },
];

const SVFI_MODELS: Array<{ value: SvfiModelId; label: string }> = [
  { value: 'rife-v4.26', label: 'RIFE v4.26' },
  { value: 'rife-v4.26-heavy', label: 'v4.26 Heavy' },
  { value: 'rife-v4.22', label: 'RIFE v4.22' },
  { value: 'rife-v4.13', label: 'RIFE v4.13' },
];

const SVFI_FACTORS: SvfiFactor[] = [2, 4, 8, 10, 12];

const SVFI_ENCODERS: Array<{ value: SvfiEncoder; label: string }> = [
  { value: 'h264_hw', label: 'H.264' },
  { value: 'hevc_hw', label: 'HEVC' },
  { value: 'avi_lossless', label: 'AVI' },
  { value: 'prores_422_hq', label: 'ProRes' },
  { value: 'mov', label: 'MOV' },
  { value: 'png_seq', label: 'PNG Seq' },
];

const PATCHER_MODES: Array<{ value: PatcherMode; label: string }> = [
  { value: 'no_compression', label: 'No Compression 4K120' },
  { value: 'hdr', label: 'HDR' },
];

const PATCHER_TONES: Array<{ value: PatcherHdrStrength; label: string }> = [
  { value: 'natural', label: 'Natural' },
  { value: 'vivid', label: 'Vivid' },
];

const VOCAL_MODELS: Array<{ value: SeparationModelId; label: string }> = [
  { value: 'mel_band_roformer', label: 'Mel-Band RoFormer' },
  { value: 'mdx_inst_hq', label: 'MDX-Net Inst HQ 3' },
  { value: 'htdemucs_ft', label: 'HTDemucs v4 FT' },
];

const VOCAL_FORMATS: Array<{ value: SeparationFormat; label: string }> = [
  { value: 'wav', label: 'WAV' },
  { value: 'mp3', label: 'MP3' },
];

const VOCAL_STEMS: Array<{ value: SeparationOutputMode; label: string }> = [
  { value: 'both', label: 'Both' },
  { value: 'vocals', label: 'Vocals' },
  { value: 'instrumental', label: 'Inst' },
];

const AUDIO_FORMAT_SET = new Set<DownloadFormat>(['wav', 'flac', 'm4a', 'mp3']);

type PathKey =
  | 'videoDownloadDir'
  | 'audioDownloadDir'
  | 'svfiDir'
  | 'patcherDir'
  | 'encoderDir'
  | 'separationDir';

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  onUpdateSettings,
  engineStatus,
  onRefreshEngine,
  onNotify,
}) => {
  const [updatingYt, setUpdatingYt] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);

  const encPrefs = settings.uiPreferences.encoder;
  const encRes: EncoderResolution = encPrefs.resolution === '4k' ? '4k' : '1080p';
  const encRateMode: EncoderRateMode = encPrefs.rateMode === 'bitrate' ? 'bitrate' : 'crf';
  const encCrf = Math.max(0, Math.min(40, Math.round((encPrefs.crf ?? 15) * 4) / 4));
  const encKbps =
    encPrefs.bitrateKbps && encPrefs.bitrateKbps > 0
      ? encPrefs.bitrateKbps
      : Math.round((encPrefs.bitrateMbps || 15) * 1000);
  const encMultiPass = encPrefs.multiPass ?? true;
  const encTurboPass = encPrefs.turboPass ?? true;

  const [rfDraft, setRfDraft] = useState<string>(String(encCrf));
  const [kbpsDraft, setKbpsDraft] = useState<string>(String(encKbps));

  useEffect(() => {
    setRfDraft(String(encCrf));
  }, [encCrf]);

  useEffect(() => {
    setKbpsDraft(String(encKbps));
  }, [encKbps]);

  const dlPrefs = settings.uiPreferences.downloader;
  const svfiPrefs = settings.uiPreferences.svfi;
  const patcherPrefs = settings.uiPreferences.patcher;
  const vocalPrefs = settings.uiPreferences.vocalRemover;

  const defVideoFmt: DownloadFormat =
    dlPrefs.defaultVideoFormat && !AUDIO_FORMAT_SET.has(dlPrefs.defaultVideoFormat)
      ? dlPrefs.defaultVideoFormat
      : 'mp4';
  const defAudioFmt: DownloadFormat =
    dlPrefs.defaultAudioFormat && AUDIO_FORMAT_SET.has(dlPrefs.defaultAudioFormat)
      ? dlPrefs.defaultAudioFormat
      : 'wav';

  const pickDir = async (key: PathKey) => {
    const picked = await requiemApi.fs.pickDirectory(settings[key]);
    if (picked) {
      onUpdateSettings({ ...settings, [key]: picked });
    }
  };

  const patchEncoder = (patch: Partial<EncoderPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        encoder: {
          ...encPrefs,
          ...patch,
        },
      },
    });
  };

  const patchDownloader = (patch: Partial<DownloaderPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        downloader: {
          ...dlPrefs,
          defaultVideoFormat: defVideoFmt,
          defaultAudioFormat: defAudioFmt,
          ...patch,
        },
      },
    });
  };

  const patchSvfi = (patch: Partial<SvfiPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        svfi: {
          ...svfiPrefs,
          ...patch,
        },
      },
    });
  };

  const patchPatcher = (patch: Partial<PatcherPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        patcher: {
          ...patcherPrefs,
          ...patch,
        },
      },
    });
  };

  const patchVocal = (patch: Partial<VocalRemoverPreferences>) => {
    onUpdateSettings({
      ...settings,
      uiPreferences: {
        ...settings.uiPreferences,
        vocalRemover: {
          ...vocalPrefs,
          ...patch,
        },
      },
    });
  };

  const handleResetPresets = async () => {
    setResetting(true);
    try {
      const next = await requiemApi.settings.resetPreferences();
      onUpdateSettings(next);
      onNotify?.('Presets reset to recommended defaults.');
    } finally {
      setResetting(false);
    }
  };

  const handleUpdateYtDlp = async () => {
    setUpdatingYt(true);
    setUpdateMsg(null);
    const res = await requiemApi.engine.updateYtDlp();
    setUpdateMsg(res.output);
    await onRefreshEngine();
    setUpdatingYt(false);
  };

  const pathRows: Array<{ key: PathKey; label: string }> = [
    { key: 'videoDownloadDir', label: 'Video Downloads Folder' },
    { key: 'audioDownloadDir', label: 'Audio Downloads Folder' },
    { key: 'svfiDir', label: 'Interpolation Output Folder' },
    { key: 'patcherDir', label: 'Patcher Output Folder' },
    { key: 'encoderDir', label: 'Encoder Output Folder' },
    { key: 'separationDir', label: 'Vocal Remover Output Folder' },
  ];

  const safeKbpsFromDraft = () => {
    const val = parseInt(kbpsDraft.replace(/[^\d]/g, ''), 10);
    return Number.isFinite(val) && val >= 250 ? Math.min(300000, val) : Math.max(250, Math.min(300000, encKbps));
  };

  return (
    <div className="rq-main-inner" style={{ maxWidth: '860px', marginInline: '0' }}>
      <div className="rq-page-header" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1 className="rq-page-title">Settings</h1>
          <p className="rq-page-subtitle">Output folders, saved tool presets & runtime</p>
        </div>

        <button
          type="button"
          className="rq-btn-ghost"
          disabled={resetting}
          onClick={() => void handleResetPresets()}
          title="Reset all presets and toggles back to recommended defaults without changing folders"
        >
          <RotateCcw size={13} />
          <span>{resetting ? 'Resetting...' : 'Reset Presets'}</span>
        </button>
      </div>

      {/* Section 1: Unified Encoder Defaults */}
      <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Encoder Defaults</span>
          <span style={{ fontSize: '11px', color: 'var(--ink-muted)', textTransform: 'none', letterSpacing: 0 }}>
            Shared across 1080p & 4K outputs
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Output Dimensions
            </div>
            <SegmentedControl
              options={[
                { value: '1080p' as EncoderResolution, label: '1080p' },
                { value: '4k' as EncoderResolution, label: '4K' },
              ]}
              value={encRes}
              onChange={(resolution) => patchEncoder({ resolution })}
              variant="subtle"
            />
          </div>

          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Rate Control
            </div>
            <SegmentedControl
              options={RATE_MODE_OPTIONS}
              value={encRateMode}
              onChange={(rateMode) => patchEncoder({ rateMode })}
              variant="subtle"
            />
          </div>
        </div>

        {encRateMode === 'bitrate' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="text"
                inputMode="numeric"
                value={kbpsDraft}
                onChange={(e) => {
                  const cleaned = e.target.value.replace(/[^\d]/g, '');
                  setKbpsDraft(cleaned);
                  const val = parseInt(cleaned, 10);
                  if (Number.isFinite(val) && val >= 250) {
                    const clamped = Math.min(300000, val);
                    patchEncoder({ bitrateKbps: clamped, bitrateMbps: clamped / 1000 });
                  }
                }}
                onBlur={() => {
                  const safe = safeKbpsFromDraft();
                  setKbpsDraft(String(safe));
                  patchEncoder({ bitrateKbps: safe, bitrateMbps: safe / 1000 });
                }}
                placeholder="15000"
                className="rq-input mono"
                style={{ flex: 1, height: '34px' }}
              />
              <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', flexShrink: 0 }}>
                kbps
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '8px' }}>
              <button
                type="button"
                className={`rq-option-pill ${encMultiPass ? 'on' : ''}`}
                onClick={() => patchEncoder({ multiPass: !encMultiPass })}
              >
                <span>Multi-Pass (2-Pass)</span>
                <span className={`rq-status-dot ${encMultiPass ? 'ready' : 'idle'}`} />
              </button>
              <button
                type="button"
                className={`rq-option-pill ${encMultiPass && encTurboPass ? 'on' : ''}`}
                disabled={!encMultiPass}
                style={{ opacity: encMultiPass ? 1 : 0.45 }}
                onClick={() => patchEncoder({ turboPass: !encTurboPass })}
              >
                <span>Turbo First Pass</span>
                <span className={`rq-status-dot ${encMultiPass && encTurboPass ? 'ready' : 'idle'}`} />
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <input
              type="range"
              min={0}
              max={40}
              step={0.5}
              value={40 - encCrf}
              onChange={(e) => {
                const nextCrf = Math.round((40 - Number(e.target.value)) * 4) / 4;
                setRfDraft(String(nextCrf));
                patchEncoder({ crf: nextCrf });
              }}
              aria-label="Default Constant Quality RF"
              className="rq-slider"
              style={{ flex: 1 }}
            />
            <input
              type="number"
              min={0}
              max={40}
              step={0.5}
              value={rfDraft}
              onChange={(e) => {
                setRfDraft(e.target.value);
                const val = Number(e.target.value);
                if (e.target.value.trim() !== '' && Number.isFinite(val) && val >= 0 && val <= 40) {
                  patchEncoder({ crf: Math.round(val * 4) / 4 });
                }
              }}
              onBlur={() => {
                const val = Number(rfDraft);
                const clamped = Number.isFinite(val) ? Math.max(0, Math.min(40, Math.round(val * 4) / 4)) : encCrf;
                setRfDraft(String(clamped));
                patchEncoder({ crf: clamped });
              }}
              className="rq-input mono"
              style={{ width: '72px', height: '34px', textAlign: 'right' }}
            />
          </div>
        )}
      </section>

      {/* Section 2: Downloader Defaults */}
      <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Downloader Defaults</span>
        </div>

        <div>
          <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
            Default Quality
          </div>
          <SegmentedControl
            options={DL_QUALITY_OPTIONS}
            value={dlPrefs.quality}
            onChange={(quality) => {
              const nextFormat =
                quality === 'audio' ? defAudioFmt : defVideoFmt;
              patchDownloader({ quality, format: nextFormat });
            }}
            variant="subtle"
          />
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
            gap: '12px',
          }}
        >
          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Default Video Format
            </div>
            <SegmentedControl
              options={DL_VIDEO_FORMATS}
              value={defVideoFmt}
              onChange={(fmt) =>
                patchDownloader({
                  defaultVideoFormat: fmt,
                  ...(dlPrefs.quality !== 'audio' ? { format: fmt } : {}),
                })
              }
              variant="subtle"
            />
          </div>

          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Default Audio Format
            </div>
            <SegmentedControl
              options={DL_AUDIO_FORMATS}
              value={defAudioFmt}
              onChange={(fmt) =>
                patchDownloader({
                  defaultAudioFormat: fmt,
                  ...(dlPrefs.quality === 'audio' ? { format: fmt } : {}),
                })
              }
              variant="subtle"
            />
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '8px',
          }}
        >
          <button
            type="button"
            className={`rq-option-pill ${dlPrefs.clipboardWatch ? 'on' : ''}`}
            onClick={() => patchDownloader({ clipboardWatch: !dlPrefs.clipboardWatch })}
          >
            <span>Auto-Clipboard Watch</span>
            <span className={`rq-status-dot ${dlPrefs.clipboardWatch ? 'ready' : 'idle'}`} />
          </button>
          <button
            type="button"
            className={`rq-option-pill ${dlPrefs.noWatermark ? 'on' : ''}`}
            onClick={() => patchDownloader({ noWatermark: !dlPrefs.noWatermark })}
          >
            <span>No Watermark (TikTok)</span>
            <span className={`rq-status-dot ${dlPrefs.noWatermark ? 'ready' : 'idle'}`} />
          </button>
        </div>
      </section>

      {/* Section 3: Interpolation Defaults */}
      <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Interpolation Defaults</span>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Default Engine
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '6px' }}>
              {SVFI_MODELS.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  className={`rq-chip ${svfiPrefs.model === m.value ? 'active' : ''}`}
                  onClick={() => patchSvfi({ model: m.value })}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Default Multiplier
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: '6px' }}>
              {SVFI_FACTORS.map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`rq-chip ${svfiPrefs.factor === f ? 'active' : ''}`}
                  onClick={() => patchSvfi({ factor: f })}
                >
                  {f}x
                </button>
              ))}
            </div>
          </div>
        </div>

        <div>
          <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
            Default Output Encoder
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(96px, 1fr))', gap: '6px' }}>
            {SVFI_ENCODERS.map((enc) => (
              <button
                key={enc.value}
                type="button"
                className={`rq-chip ${svfiPrefs.encoder === enc.value ? 'active' : ''}`}
                onClick={() => patchSvfi({ encoder: enc.value })}
              >
                {enc.label}
              </button>
            ))}
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
            gap: '8px',
          }}
        >
          <button
            type="button"
            className={`rq-option-pill ${svfiPrefs.sceneGuard ? 'on' : ''}`}
            onClick={() => patchSvfi({ sceneGuard: !svfiPrefs.sceneGuard })}
          >
            <span>Scene-Cut Guard</span>
            <span className={`rq-status-dot ${svfiPrefs.sceneGuard ? 'ready' : 'idle'}`} />
          </button>
          <button
            type="button"
            className={`rq-option-pill ${svfiPrefs.temporalTta ? 'on' : ''}`}
            onClick={() => patchSvfi({ temporalTta: !svfiPrefs.temporalTta })}
          >
            <span>Temporal TTA (-z)</span>
            <span className={`rq-status-dot ${svfiPrefs.temporalTta ? 'ready' : 'idle'}`} />
          </button>
          <button
            type="button"
            className={`rq-option-pill ${svfiPrefs.detailEnhance ? 'on' : ''}`}
            onClick={() =>
              patchSvfi({
                detailEnhance: !svfiPrefs.detailEnhance,
                deblock: !svfiPrefs.detailEnhance,
                casSharpen: !svfiPrefs.detailEnhance,
              })
            }
          >
            <span>Enhance Details</span>
            <span className={`rq-status-dot ${svfiPrefs.detailEnhance ? 'ready' : 'idle'}`} />
          </button>
          <button
            type="button"
            className={`rq-option-pill ${svfiPrefs.removeCaptions ? 'on' : ''}`}
            onClick={() => patchSvfi({ removeCaptions: !svfiPrefs.removeCaptions })}
          >
            <span>Remove Captions</span>
            <span className={`rq-status-dot ${svfiPrefs.removeCaptions ? 'ready' : 'idle'}`} />
          </button>
          <button
            type="button"
            className={`rq-option-pill ${svfiPrefs.keepAudio ? 'on' : ''}`}
            onClick={() => patchSvfi({ keepAudio: !svfiPrefs.keepAudio })}
          >
            <span>Keep Audio</span>
            <span className={`rq-status-dot ${svfiPrefs.keepAudio ? 'ready' : 'idle'}`} />
          </button>
          <button
            type="button"
            className={`rq-option-pill ${svfiPrefs.safeFpsCap ? 'on' : ''}`}
            onClick={() => patchSvfi({ safeFpsCap: !svfiPrefs.safeFpsCap })}
          >
            <span>Safe 480fps Cap</span>
            <span className={`rq-status-dot ${svfiPrefs.safeFpsCap ? 'ready' : 'idle'}`} />
          </button>
        </div>
      </section>

      {/* Section 4: Patcher & Vocal Remover Defaults */}
      <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Patcher & Vocal Remover Defaults</span>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
            gap: '12px',
          }}
        >
          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Patcher Mode
            </div>
            <SegmentedControl
              options={PATCHER_MODES}
              value={patcherPrefs.mode === 'hdr' ? 'hdr' : 'no_compression'}
              onChange={(mode) => patchPatcher({ mode })}
              variant="subtle"
            />
          </div>

          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              HDR Tone
            </div>
            <SegmentedControl
              options={PATCHER_TONES}
              value={patcherPrefs.hdrStrength === 'vivid' ? 'vivid' : 'natural'}
              onChange={(hdrStrength) => patchPatcher({ hdrStrength })}
              variant="subtle"
            />
          </div>
        </div>

        <div>
          <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
            Vocal Separation Model
          </div>
          <SegmentedControl
            options={VOCAL_MODELS}
            value={vocalPrefs.model}
            onChange={(model) => patchVocal({ model })}
            variant="subtle"
          />
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
            gap: '12px',
          }}
        >
          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Vocal Export Format
            </div>
            <SegmentedControl
              options={VOCAL_FORMATS}
              value={vocalPrefs.format === 'mp3' ? 'mp3' : 'wav'}
              onChange={(format) => patchVocal({ format })}
              variant="subtle"
            />
          </div>

          <div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '6px' }}>
              Default Stems
            </div>
            <SegmentedControl
              options={VOCAL_STEMS}
              value={vocalPrefs.outputMode}
              onChange={(outputMode) => patchVocal({ outputMode })}
              variant="subtle"
            />
          </div>
        </div>
      </section>

      {/* Section 5: Output Paths */}
      <section className="rq-card rq-stagger-4" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Output Paths</span>
        </div>

        {pathRows.map((row) => (
          <div key={row.key} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>{row.label}</span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <div
                className="mono"
                style={{
                  flex: 1,
                  backgroundColor: 'var(--bg-control)',
                  borderRadius: '10px',
                  padding: '9px 12px',
                  fontSize: '12px',
                  color: 'var(--ink-primary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {settings[row.key]}
              </div>
              <button type="button" className="rq-btn-ghost" onClick={() => void pickDir(row.key)}>
                Browse
              </button>
              <button
                type="button"
                className="rq-btn-ghost"
                onClick={() => void requiemApi.fs.openFolder(settings[row.key])}
              >
                <FolderOpen size={14} />
              </button>
            </div>
          </div>
        ))}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '4px' }}>
          <div>
            <div style={{ fontSize: '13.5px', fontWeight: 500 }}>Open folder on completion</div>
          </div>
          <ToggleSwitch
            checked={settings.openFolderOnFinish}
            onChange={(next) => onUpdateSettings({ ...settings, openFolderOnFinish: next })}
            label="Open folder on completion"
          />
        </div>
      </section>

      {/* Section 6: Compute */}
      <section className="rq-card rq-stagger-4" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Compute</span>
          {engineStatus?.gpuName && (
            <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', textTransform: 'none' }}>
              {engineStatus.gpuName}
            </span>
          )}
        </div>

        <div>
          <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginBottom: '8px' }}>
            GPU Acceleration
          </div>
          <SegmentedControl
            options={GPU_OPTIONS}
            value={settings.gpuMode}
            onChange={(gpuMode) => onUpdateSettings({ ...settings, gpuMode })}
            variant="subtle"
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontSize: '13.5px', fontWeight: 500 }}>Unload AI worker after job</div>
          </div>
          <ToggleSwitch
            checked={settings.autoUnloadWorker}
            onChange={(next) => onUpdateSettings({ ...settings, autoUnloadWorker: next })}
            label="Unload AI worker after job"
          />
        </div>
      </section>

      {/* Section 7: Browser Cookies */}
      <section className="rq-card rq-stagger-4" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Browser Cookies</span>
        </div>
        <SegmentedControl
          options={COOKIE_OPTIONS}
          value={settings.cookieBrowser}
          onChange={(cookieBrowser) => onUpdateSettings({ ...settings, cookieBrowser })}
          variant="subtle"
        />
      </section>

      {/* Section 8: Engine Diagnostics */}
      <section className="rq-card rq-stagger-4" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Engine Diagnostics</span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              className="rq-btn-ghost"
              style={{ height: '28px', fontSize: '11.5px', textTransform: 'none', letterSpacing: 0 }}
              disabled={updatingYt}
              onClick={handleUpdateYtDlp}
            >
              <RefreshCw size={12} />
              <span>{updatingYt ? 'Updating yt-dlp...' : 'Update yt-dlp'}</span>
            </button>
            <button
              type="button"
              className="rq-btn-ghost"
              style={{ height: '28px', fontSize: '11.5px', textTransform: 'none', letterSpacing: 0 }}
              onClick={() => void onRefreshEngine()}
            >
              Re-check
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '10px' }}>
          {[
            {
              name: 'yt-dlp',
              ready: engineStatus?.ytDlp.ready ?? false,
              detail: engineStatus?.ytDlp.version ?? 'Checking...',
            },
            {
              name: 'FFmpeg',
              ready: engineStatus?.ffmpeg.ready ?? false,
              detail: engineStatus?.ffmpeg.ready
                ? `${engineStatus.ffmpeg.version}${engineStatus.nvencReady ? ' · NVENC' : ''}`
                : 'Checking...',
            },
            {
              name: 'RIFE Interpolation',
              ready: engineStatus?.rifeReady ?? false,
              detail: engineStatus?.rifeReady
                ? `${engineStatus.rifeModels.length} Vulkan + CUDA models`
                : 'RIFE engine missing',
            },
            {
              name: 'AI Engine',
              ready: engineStatus?.aiEngine.ready ?? false,
              detail: engineStatus?.aiEngine.ready
                ? `v${engineStatus.aiEngine.version} · ${engineStatus.aiEngine.backend}`
                : 'Unavailable',
            },
          ].map((item) => (
            <div
              key={item.name}
              style={{
                backgroundColor: 'var(--bg-control)',
                borderRadius: '10px',
                padding: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: '13px', fontWeight: 600 }}>{item.name}</span>
                <span className={`rq-status-dot ${item.ready ? 'ready' : 'idle'}`} />
              </div>
              <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                {item.detail}
              </div>
            </div>
          ))}
        </div>

        {updateMsg && (
          <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', backgroundColor: 'var(--bg-rail)', padding: '10px', borderRadius: '8px' }}>
            {updateMsg}
          </div>
        )}
      </section>
    </div>
  );
};
